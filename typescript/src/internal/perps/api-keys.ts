import { bytesToHex } from "../chain/bytes.js";
import { signChallenge, type TransactionSigner } from "../chain/signing.js";
import { classifyTransactionError } from "../chain/transaction-error.js";
import { parseTimestamp } from "../domain/timestamp.js";
import type { ReadOptions } from "../transport/http.js";
import type { WireApiKeys } from "./api.js";
import { API_KEY_CHANGE_TTL_MS, API_KEY_LATEST_END_MS, API_KEY_NEVER_LAPSES, API_KEY_TTL_DEFAULT_MS } from "./constants.js";
import { invalid, malformed } from "./errors.js";
import { agentPublicKeyOf, approveApiKeyChallenge, revokeApiKeyChallenge } from "./message.js";
import { apiOf, deploymentOf, instantOf, ownerOf } from "./reads.js";
import type { TradingDeps } from "./trading.js";
import type { PerpsAccountRequest, PerpsApiKeys, PerpsApproveApiKeyRequest, PerpsRevokeApiKeyRequest } from "./core-types.js";

// API keys: agents the engine holds for an account, approved and revoked by the owner's wallet signing a message's
// challenge (`perps/crates/core/src/message.rs:308-355`), never a transaction. The browser's own agent stays the
// program's `SetAgent` slot, which `enableTrading` and `fund` register; the list states it beside the keys.

function apiKeysOf(route: string, owner: string, wire: WireApiKeys): PerpsApiKeys {
  if (wire.account !== owner) throw malformed(route, "account", "names another owner");
  return {
    owner,
    keys: wire.keys.map((key) => ({ publicKey: key.publicKey, validUntil: key.validUntilMs === null ? null : instantOf(key.validUntilMs), approvedAt: instantOf(key.approvedAtMs), expired: key.expired })),
    browser: wire.browser === null ? null : { publicKey: wire.browser.publicKey, expiresAt: instantOf(wire.browser.expiresAt * 1000n), expired: wire.browser.expired },
    maxKeys: wire.maxKeys,
    checkedAt: instantOf(wire.checkedAtMs),
  };
}

/** The 64 signature bytes as hex, through either signer shape; a refused or empty signature is a `TransactionError`. */
async function ownerSignature(challenge: string, signer: TransactionSigner): Promise<string> {
  try {
    return bytesToHex(await signChallenge(challenge, signer));
  } catch (error) {
    throw classifyTransactionError(error);
  }
}

/** The owner and the key a change names, refused before anything is read where either is not a key or they are one. */
function keysOf(request: PerpsRevokeApiKeyRequest): { readonly owner: string; readonly agent: string } {
  const owner = bytesToHex(ownerOf(request.address));
  const agent = bytesToHex(agentPublicKeyOf("agentPublicKey", request.agentPublicKey));
  if (agent === owner) throw invalid("agentPublicKey", "is the owner's own key, which signs for the account without approval");
  return { owner, agent };
}

/**
 * The nonce a change signs: the one after the engine's last, so the change holds only against the keys this read saw.
 * Another device's change landing first makes the engine refuse this one `nonce_used`, and the caller reads again.
 */
function nextNonce(current: WireApiKeys): number {
  const nonce = current.nonce + 1n;
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed("/v2/api-keys", "nonce", "leaves no nonce a JSON number carries");
  return Number(nonce);
}

/**
 * The engine's clock at the read that supplies the nonce. Every time a change signs is measured from it, never from the
 * device's: the engine refuses an expiry or a key's end past its own clock's bound, so a device clock ahead of it would
 * sign a change the engine refuses, and one behind it a change already lapsed.
 */
function engineNowMs(current: WireApiKeys): number {
  if (current.checkedAtMs > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed("/v2/api-keys", "checked_at_ms", "is past what a JSON number carries");
  return Number(current.checkedAtMs);
}

type KeyEnd = { readonly kind: "never" } | { readonly kind: "at"; readonly ms: number } | { readonly kind: "after"; readonly ms: number };

/** The end a request names, refused before anything is read where it is malformed or named twice. */
function keyEndOf(request: PerpsApproveApiKeyRequest): KeyEnd {
  const { validUntil, lifetimeMs } = request;
  if (validUntil !== undefined && lifetimeMs !== undefined) throw invalid("lifetimeMs", "is named beside validUntil");
  if (validUntil === null) return { kind: "never" };
  if (validUntil !== undefined) {
    const at = typeof validUntil === "string" ? parseTimestamp(validUntil) : null;
    if (at === null) throw invalid("validUntil", "is not an RFC 3339 time");
    return { kind: "at", ms: Math.floor(at) };
  }
  if (lifetimeMs === undefined) return { kind: "after", ms: API_KEY_TTL_DEFAULT_MS };
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0) throw invalid("lifetimeMs", "is not a positive whole number of milliseconds");
  return { kind: "after", ms: lifetimeMs };
}

export async function readApiKeys(deps: TradingDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<PerpsApiKeys> {
  deploymentOf(deps.registry);
  const owner = bytesToHex(ownerOf(request.address));
  return apiKeysOf("/v2/api-keys", owner, await apiOf(deps).apiKeys(owner, options));
}

export async function approveApiKey(deps: TradingDeps, request: PerpsApproveApiKeyRequest, signer: TransactionSigner, options: ReadOptions = {}): Promise<PerpsApiKeys> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const { owner, agent } = keysOf(request);
  const end = keyEndOf(request);
  const current = await api.apiKeys(owner, options);
  apiKeysOf("/v2/api-keys", owner, current);
  const nowMs = engineNowMs(current);
  const validUntilMs = end.kind === "never" ? API_KEY_NEVER_LAPSES : end.kind === "at" ? end.ms : nowMs + end.ms;
  if (end.kind !== "never" && (validUntilMs <= nowMs || validUntilMs > API_KEY_LATEST_END_MS)) {
    throw invalid(end.kind === "at" ? "validUntil" : "lifetimeMs", "does not end ahead of the engine's clock and within the instants a time states");
  }
  const approve = { account: owner, agent, valid_until_ms: validUntilMs, expires_at_ms: nowMs + API_KEY_CHANGE_TTL_MS, nonce: nextNonce(current) };
  const signature = await ownerSignature(approveApiKeyChallenge(deployment.keys.exchange, approve), signer);
  return apiKeysOf("/v2/api-keys/approve", owner, await api.approveApiKey({ ...approve, signature }, options));
}

export async function revokeApiKey(deps: TradingDeps, request: PerpsRevokeApiKeyRequest, signer: TransactionSigner, options: ReadOptions = {}): Promise<PerpsApiKeys> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const { owner, agent } = keysOf(request);
  const current = await api.apiKeys(owner, options);
  apiKeysOf("/v2/api-keys", owner, current);
  const revoke = { account: owner, agent, expires_at_ms: engineNowMs(current) + API_KEY_CHANGE_TTL_MS, nonce: nextNonce(current) };
  const signature = await ownerSignature(revokeApiKeyChallenge(deployment.keys.exchange, revoke), signer);
  return apiKeysOf("/v2/api-keys/revoke", owner, await api.revokeApiKey({ ...revoke, signature }, options));
}
