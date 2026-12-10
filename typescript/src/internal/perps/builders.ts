import { bytesToHex } from "../chain/bytes.js";
import { signChallenge, type TransactionSigner } from "../chain/signing.js";
import { classifyTransactionError } from "../chain/transaction-error.js";
import type { ReadOptions } from "../transport/http.js";
import { formatScaled } from "../domain/decimal.js";
import type { WireBuilders } from "./api.js";
import { API_KEY_CHANGE_TTL_MS, BUILDER_FEE_MAX_PPM } from "./constants.js";
import { invalid, malformed } from "./errors.js";
import { approveBuilderFeeChallenge, type WireBuilderFee } from "./message.js";
import { apiOf, deploymentOf, instantOf, ownerOf } from "./reads.js";
import type { TradingDeps } from "./trading.js";
import type { PerpsAccountRequest, PerpsApproveBuilderFeeRequest, PerpsBuilderCode, PerpsBuilderEarnings, PerpsBuilders } from "./core-types.js";

// Builder codes: a frontend or program an account's orders pay a fee to, approved by the owner's wallet signing a
// message's challenge (`perps/crates/core/src/message.rs`, `ApproveBuilderFee`), never a transaction, and named in each
// order (`BuilderFee`). The engine takes them on its v2 order routes alone.

function buildersOf(route: string, owner: string, wire: WireBuilders): PerpsBuilders {
  if (wire.account !== owner) throw malformed(route, "account", "names another owner");
  return {
    owner,
    builders: wire.builders.map((approval) => ({ builder: approval.builder, maxFeePpm: approval.maxFeePpm, approvedAt: instantOf(approval.approvedAtMs) })),
    maxBuilders: wire.maxBuilders,
    maxFeePpm: wire.maxFeePpm,
    checkedAt: instantOf(wire.checkedAtMs),
  };
}

/** The builder a request or an instance names, as the account key the engine holds it under. */
function builderKeyOf(field: string, address: unknown): string {
  try {
    return bytesToHex(ownerOf(address));
  } catch {
    throw invalid(field, "is not a wallet identity (64 hex characters or base58) of an account");
  }
}

function feeOf(field: string, value: unknown, least: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < least || value > BUILDER_FEE_MAX_PPM) throw invalid(field, `is not a whole number of ppm from ${String(least)} to ${String(BUILDER_FEE_MAX_PPM)}`);
  return value;
}

/** The builder code an instance signs into every order, refused `invalid-argument` before anything is signed where it is malformed. */
export function builderFeeOf(code: PerpsBuilderCode | undefined): WireBuilderFee | undefined {
  if (code === undefined) return undefined;
  return { builder: builderKeyOf("builder.address", code.address), fee_ppm: feeOf("builder.feePpm", code.feePpm, 1) };
}

export async function readBuilders(deps: TradingDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<PerpsBuilders> {
  deploymentOf(deps.registry);
  const owner = bytesToHex(ownerOf(request.address));
  return buildersOf("/v2/builders", owner, await apiOf(deps).builders(owner, options));
}

export async function readBuilderEarnings(deps: TradingDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<PerpsBuilderEarnings> {
  const { asset } = deploymentOf(deps.registry);
  const builder = bytesToHex(ownerOf(request.address));
  const wire = await apiOf(deps).builderEarnings(builder, options);
  if (wire.builder !== builder) throw malformed("/v2/builders/earnings", "builder", "names another account");
  return {
    builder,
    currency: asset,
    total: formatScaled(wire.total, asset.decimals),
    fills: wire.fills.toString(),
    days: wire.days.map((day) => ({ start: instantOf(day.startMs), fees: formatScaled(day.fees, asset.decimals), fills: day.fills.toString() })),
    daysKept: wire.daysKept,
    checkedAt: instantOf(wire.checkedAtMs),
  };
}

/**
 * Signs the approval against the list as the engine last answered it: the nonce the one after its last, so another
 * device's approval landing first makes the engine refuse this one `nonce_used`, and the expiry from the engine's clock,
 * never the device's.
 */
export async function approveBuilderFee(deps: TradingDeps, request: PerpsApproveBuilderFeeRequest, signer: TransactionSigner, options: ReadOptions = {}): Promise<PerpsBuilders> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const owner = bytesToHex(ownerOf(request.address));
  const builder = builderKeyOf("builder", request.builder);
  if (builder === owner) throw invalid("builder", "is the owner's own account, which pays itself nothing");
  const maxFeePpm = feeOf("maxFeePpm", request.maxFeePpm, 0);
  const current = await api.builders(owner, options);
  buildersOf("/v2/builders", owner, current);
  if (maxFeePpm > current.maxFeePpm) throw invalid("maxFeePpm", `is above ${String(current.maxFeePpm)}, the most this engine allows`);
  const nonce = current.nonce + 1n;
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER) || current.checkedAtMs > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed("/v2/builders", "nonce", "leaves no nonce or time a JSON number carries");
  const approve = { account: owner, builder, max_fee_ppm: maxFeePpm, expires_at_ms: Number(current.checkedAtMs) + API_KEY_CHANGE_TTL_MS, nonce: Number(nonce) };
  let signature: string;
  try {
    signature = bytesToHex(await signChallenge(approveBuilderFeeChallenge(deployment.keys.exchange, approve), signer));
  } catch (error) {
    throw classifyTransactionError(error);
  }
  return buildersOf("/v2/builders/approve", owner, await api.approveBuilderFee({ ...approve, signature }, options));
}
