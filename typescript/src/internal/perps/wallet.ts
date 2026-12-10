import { associatedTokenAddress, ensureAssociatedTokenAccountInstruction, missingAtaInstructions } from "../chain/ata.js";
import { bytesEqual, bytesToHex, hexToBytes } from "../chain/bytes.js";
import { prepareDurableTransaction, prepareTransaction, type Instruction } from "../chain/compile.js";
import { BASE_FEE_LAMPORTS_PER_SIGNATURE, NATIVE_ASSET } from "../chain/constants.js";
import { runTransaction, type TransactionPhase } from "../chain/runner.js";
import type { TransactionSigner } from "../chain/signing.js";
import type { TelemetryAttributes } from "../chain/telemetry.js";
import { TransactionError } from "../chain/transaction-error.js";
import { parseAmount } from "../domain/amount.js";
import type { Asset } from "../domain/asset.js";
import { formatScaled } from "../domain/decimal.js";
import { parseTimestamp } from "../domain/timestamp.js";
import type { ReadOptions } from "../transport/http.js";
import { AGENT_RENEW_WITHIN_SECONDS, AGENT_TTL_SECONDS } from "./constants.js";
import type { PerpsAccountRequest, PerpsAmountRequest, PerpsEnableTradingRequest, PerpsExecuteOptions, PerpsFundResult, PerpsRegisterAgentRequest, PerpsResult, PerpsWalletFundPreview, PerpsWalletFundRequest, PerpsWalletFundSources, PerpsWalletWithdrawOptions, PerpsWalletWithdrawPhase, PerpsWalletWithdrawRequest, PerpsWalletWithdrawResult } from "./core-types.js";
import { invalid, refusal } from "./errors.js";
import { cancelWithdrawInstruction, createAccountInstruction, depositInstruction, executeWithdrawInstruction, registerAgentInstruction, requestWithdrawInstruction, revokeAgentInstruction, setAgentInstruction, withdrawInstruction } from "./instructions.js";
import { agentPublicKeyOf } from "./message.js";
import { openFundPayload, PERPS_PAYLOAD_FORMAT, sealFundPayload } from "./payload.js";
import { apiOf, deploymentOf, ownerOf, readOwnerState, registeredAgent, type Deployment, type PerpsDeps } from "./reads.js";
import type { PerpsAccountState } from "./state.js";

const U64_MAX = (1n << 64n) - 1n;

function amountOf(value: unknown, asset: Asset): bigint {
  if (typeof value !== "string") throw invalid("amount", "must be a decimal string");
  const parsed = parseAmount(value, asset);
  if (!parsed.ok) throw invalid("amount", `is ${parsed.reason}: ${JSON.stringify(value)}`);
  if (!parsed.amount.isPositive()) throw invalid("amount", "must be greater than zero");
  if (parsed.amount.atoms > U64_MAX) throw invalid("amount", "exceeds the largest u64 the program accepts");
  return parsed.amount.atoms;
}

function telemetryOf(deployment: Deployment, action: string, more: TelemetryAttributes = {}): TelemetryAttributes {
  return { flow: "perps", action, programId: deployment.programId, ...more };
}

function nowSeconds(deps: PerpsDeps): bigint {
  return BigInt(Math.floor(deps.chain.clock() / 1000));
}

/** Whether a funding registers `agent`: the chain holds none or another, or its registration ends inside the renewal window. */
export function registersAgent(account: PerpsAccountState | null, agent: Uint8Array, now: bigint): boolean {
  const registered = registeredAgent(account);
  return registered === null || !bytesEqual(registered.key, agent) || registered.expiresAt - now <= BigInt(AGENT_RENEW_WITHIN_SECONDS);
}

function refuse(message: string): TransactionError {
  return new TransactionError("unknown", { message }, `perps: ${message}`);
}

/** One instruction list under the owner's nonce account, with nothing read first: what the account holds is the program's to judge. */
async function runFor(deps: PerpsDeps, deployment: Deployment, owner: Uint8Array, action: string, instructions: readonly Instruction[], wallet: TransactionSigner, options: PerpsExecuteOptions): Promise<PerpsResult> {
  return { txid: await run(deps, owner, instructions, wallet, telemetryOf(deployment, action), options) };
}

export async function executeEnableTrading(deps: PerpsDeps, request: PerpsEnableTradingRequest, wallet: TransactionSigner, options: PerpsExecuteOptions = {}): Promise<PerpsResult> {
  const deployment = deploymentOf(deps.registry);
  const owner = ownerOf(request.address);
  const agent = agentPublicKeyOf("agentPublicKey", request.agentPublicKey);
  const instruction = setAgentInstruction(deployment.keys, { owner, agent, expiresAt: nowSeconds(deps) + BigInt(AGENT_TTL_SECONDS) });
  return runFor(deps, deployment, owner, "enable-trading", [instruction], wallet, options);
}

export async function executeRequestExit(deps: PerpsDeps, request: PerpsAmountRequest, wallet: TransactionSigner, options: PerpsExecuteOptions = {}): Promise<PerpsResult> {
  const deployment = deploymentOf(deps.registry);
  const owner = ownerOf(request.address);
  const amount = amountOf(request.amount, deployment.asset);
  return runFor(deps, deployment, owner, "request-exit", [requestWithdrawInstruction(deployment.keys, { owner, amount })], wallet, options);
}

export async function executeRegisterAgent(deps: PerpsDeps, request: PerpsRegisterAgentRequest, wallet: TransactionSigner, options: PerpsExecuteOptions = {}): Promise<PerpsResult> {
  const deployment = deploymentOf(deps.registry);
  const owner = ownerOf(request.address);
  const agent = agentPublicKeyOf("agentPublicKey", request.agentPublicKey);
  const now = nowSeconds(deps);
  const expiryMs = request.expiresAt === undefined ? null : typeof request.expiresAt === "string" ? parseTimestamp(request.expiresAt) : null;
  if (request.expiresAt !== undefined && (expiryMs === null || expiryMs % 1000 !== 0 || /\.\d*[1-9]\d*/.test(request.expiresAt))) throw invalid("expiresAt", "must be RFC 3339 at whole-second precision");
  const expiresAt = expiryMs === null ? now + BigInt(AGENT_TTL_SECONDS) : BigInt(expiryMs / 1000);
  if (expiresAt <= now || expiresAt - now > BigInt(AGENT_TTL_SECONDS)) throw invalid("expiresAt", "must be in the future and at most thirty days away");
  return runFor(deps, deployment, owner, "register-agent", [registerAgentInstruction(deployment.keys, { owner, agent, expiresAt })], wallet, options);
}

export async function executeRevokeAgent(deps: PerpsDeps, request: PerpsEnableTradingRequest, wallet: TransactionSigner, options: PerpsExecuteOptions = {}): Promise<PerpsResult> {
  const deployment = deploymentOf(deps.registry);
  const owner = ownerOf(request.address);
  const agent = agentPublicKeyOf("agentPublicKey", request.agentPublicKey);
  return runFor(deps, deployment, owner, "revoke-agent", [revokeAgentInstruction(deployment.keys, { owner, agent })], wallet, options);
}

export async function executeCancelExit(deps: PerpsDeps, request: PerpsAccountRequest, wallet: TransactionSigner, options: PerpsExecuteOptions = {}): Promise<PerpsResult> {
  const deployment = deploymentOf(deps.registry);
  const owner = ownerOf(request.address);
  return runFor(deps, deployment, owner, "cancel-exit", [cancelWithdrawInstruction(deployment.keys, { owner })], wallet, options);
}

export async function executeExecuteExit(deps: PerpsDeps, request: PerpsAccountRequest, wallet: TransactionSigner, options: PerpsExecuteOptions = {}): Promise<PerpsResult> {
  const deployment = deploymentOf(deps.registry);
  const owner = ownerOf(request.address);
  const creates = await missingAtaInstructions(deps.chain, { owner, mints: [deployment.mint], ataCreateIsIdempotent: deps.registry.ataCreateIsIdempotent });
  const destination = associatedTokenAddress(owner, deployment.mint);
  return runFor(deps, deployment, owner, "execute-exit", [...creates, executeWithdrawInstruction(deployment.keys, { owner, destination })], wallet, options);
}

async function run(deps: PerpsDeps, owner: Uint8Array, instructions: readonly Instruction[], signer: TransactionSigner, telemetryAttributes: TelemetryAttributes, options: PerpsExecuteOptions): Promise<string> {
  const prepared = await prepareTransaction(deps.chain, instructions, owner);
  return (await runTransaction(deps.chain, prepared, signer, { ...options, telemetryAttributes })).txid;
}

export async function readFundSources(deps: PerpsDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<PerpsWalletFundSources> {
  const deployment = deploymentOf(deps.registry);
  const state = await readOwnerState(deps.chain, deployment, ownerOf(request.address), options);
  return { asset: deployment.asset, wallet: formatScaled(state.walletAtoms, deployment.asset.decimals) };
}

export async function previewFund(deps: PerpsDeps, request: PerpsWalletFundRequest, options: ReadOptions = {}): Promise<PerpsWalletFundPreview> {
  const deployment = deploymentOf(deps.registry);
  const { address, amount, agentPublicKey } = request;
  const source: unknown = request.source ?? "wallet";
  if (source !== "wallet") throw invalid("source", "must be wallet");
  const owner = ownerOf(address);
  const agent = agentPublicKeyOf("agentPublicKey", agentPublicKey);
  const atoms = amountOf(amount, deployment.asset);
  const priced = Object.freeze({ address, amount, source, agentPublicKey });
  const state = await readOwnerState(deps.chain, deployment, owner, options);
  const money = (value: bigint): string => formatScaled(value, deployment.asset.decimals);
  return {
    request: priced, amount: money(atoms), asset: deployment.asset,
    balance: { available: money(state.walletAtoms), sufficient: state.walletAtoms >= atoms },
    createsAccount: state.account === null,
    setsAgent: registersAgent(state.account, agent, nowSeconds(deps)),
    networkFee: formatScaled(BASE_FEE_LAMPORTS_PER_SIGNATURE, NATIVE_ASSET.decimals),
    prepared: sealFundPayload({ format: PERPS_PAYLOAD_FORMAT, networkId: deps.registry.networkId, action: "fund", programId: deployment.programId, exchange: deployment.exchange, owner: bytesToHex(owner), amountAtoms: atoms.toString(), agent: bytesToHex(agent), source: { kind: "wallet" } }),
  };
}

export async function executeFund(deps: PerpsDeps, prepared: unknown, wallet: TransactionSigner, options: PerpsExecuteOptions = {}): Promise<PerpsFundResult> {
  const deployment = deploymentOf(deps.registry);
  const { payload, owner, agent, amountAtoms } = openFundPayload(prepared, deps.registry.networkId, deployment);
  if (payload.source.kind !== "wallet") throw refuse("the funding must draw from the wallet");
  const state = await readOwnerState(deps.chain, deployment, owner);
  const instructions: Instruction[] = [];
  const createdAccount = state.account === null;
  if (createdAccount) instructions.push(createAccountInstruction(deployment.keys, { payer: owner, owner }));
  instructions.push(depositInstruction(deployment.keys, { depositor: owner, owner, source: state.tokenAccount, amount: amountAtoms }));
  const now = nowSeconds(deps);
  const setAgent = registersAgent(state.account, agent, now);
  if (setAgent) instructions.push(setAgentInstruction(deployment.keys, { owner, agent, expiresAt: now + BigInt(AGENT_TTL_SECONDS) }));
  const txid = await run(deps, owner, instructions, wallet, telemetryOf(deployment, "fund", { source: "wallet", amount: formatScaled(amountAtoms, deployment.asset.decimals) }), options);
  return { txid, createdAccount, setAgent };
}

export async function executeWithdraw(deps: PerpsDeps, request: PerpsWalletWithdrawRequest, wallet: TransactionSigner, options: PerpsWalletWithdrawOptions = {}): Promise<PerpsWalletWithdrawResult> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const owner = ownerOf(request.address);
  const amount = amountOf(request.amount, deployment.asset);
  const destination: unknown = request.destination ?? "wallet";
  if (destination !== "wallet") throw invalid("destination", "must be wallet");
  const [info, state] = await Promise.all([api.info({}), readOwnerState(deps.chain, deployment, owner)]);
  if (info.exchange !== deployment.exchange || info.program !== deployment.programId || info.mint !== bytesToHex(deployment.mint)) throw refusal("deployment-mismatch", "the engine serves another exchange, program or collateral than the registry names");
  if (state.account === null) throw refusal("no-account", "the owner has no collateral account to withdraw from");
  const leg = (name: PerpsWalletWithdrawPhase["leg"]): PerpsExecuteOptions => options.onPhase === undefined ? {} : { onPhase: (phase: TransactionPhase) => options.onPhase?.({ ...phase, leg: name }) };
  let tokenAccountTxid: string | null = null;
  if (!state.tokenAccountExists) {
    const create = ensureAssociatedTokenAccountInstruction(owner, deployment.mint);
    tokenAccountTxid = await run(deps, owner, [create], wallet, telemetryOf(deployment, "withdraw", { leg: "token-account" }), leg("token-account"));
  }
  const withdraw = withdrawInstruction(deployment.keys, { owner, operator: hexToBytes(info.operator), destination: state.tokenAccount, amount, withdrawSeq: state.account.withdrawSeq });
  const prepared = await prepareDurableTransaction(deps.chain, [withdraw], owner);
  const { txid } = await runTransaction(deps.chain, prepared, wallet, { ...leg("withdraw"), submit: (_context, signed) => api.withdraw(signed.transaction), telemetryAttributes: telemetryOf(deployment, "withdraw", { leg: "withdraw", amount: formatScaled(amount, deployment.asset.decimals) }) });
  return { txid, tokenAccountTxid };
}
