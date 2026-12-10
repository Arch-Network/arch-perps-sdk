import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";

import { encodeI64LE, encodeU16LE, encodeU32LE, encodeU64LE } from "../chain/borsh.js";
import { asciiBytes, bytesToHex, hexToBytes } from "../chain/bytes.js";
import { InvalidArgumentError } from "../domain/errors.js";
import { randomBytes } from "../platform/host.js";
import { AUTH_TAG, CANCEL_TAG, LEVERAGE_TAG, MARGIN_TAG, ORDER_KIND_LIMIT, ORDER_KIND_MARKET, ORDER_KIND_RFQ, ORDER_KIND_TRIGGER, ORDER_TAG, ORDER_V2_TAG, ORDER_WITH_EXITS_TAG, ORDER_WITH_EXITS_V2_TAG, RFQ_TAG } from "./constants.js";
import { invalid, perpsFailure } from "./errors.js";
import type { PerpsAgent, PerpsAgentKey, PerpsSide } from "./core-types.js";

// The messages an account's owner or its agent signs, and how (`perps/crates/core/src/message.rs`): BIP-340 Schnorr over
// `sha256(sha256(tag) ‖ sha256(tag) ‖ exchange ‖ borsh(message))`, so a signature is good for one kind of message on one
// exchange. The JSON form is the message's fields beside `signer` and `signature` (`:277-284`); a u64 is a JSON number,
// which every value here fits (`perps/crates/core/tests/vectors.json`).

export type WireOrderKind =
  | { readonly type: "market" }
  | { readonly type: "rfq"; readonly rfq_id: number }
  | { readonly type: "limit" }
  | { readonly type: "trigger"; readonly trigger_price: number; readonly above: boolean };

export interface WireOrder {
  /** The owner's key, 64 hex characters. */
  readonly account: string;
  readonly market: number;
  readonly side: PerpsSide;
  readonly lots: number;
  readonly kind: WireOrderKind;
  /** Atoms per lot; zero means no limit. */
  readonly limit_price: number;
  readonly reduce_only: boolean;
  readonly expires_at_ms: number;
  readonly nonce: number;
  /** Collateral atoms the order sets aside for its position alone; zero for cross margin. */
  readonly isolated_margin: number;
  /**
   * Of `isolated_margin`, the atoms counted for a fill as far as `limit_price` giving up against the mark; a fill at a
   * better price has the engine keep back what it saved, up to these. Absent or zero signs the order as v1.
   */
  readonly slippage_margin?: number;
}

/** A limit order or a stop with the take-profit and the stop-loss that close what it opens, signed as one. */
export interface WireOrderWithExits {
  readonly order: WireOrder;
  /** Trigger price in atoms per lot; zero for none. */
  readonly take_profit: number;
  /** Trigger price in atoms per lot; zero for none. */
  readonly stop_loss: number;
}

export interface WireRfqRequest {
  readonly account: string;
  readonly market: number;
  readonly lots: number;
  readonly nonce: number;
}

export interface WireCancel {
  readonly account: string;
  readonly order_id: number;
}

export interface WireAdjustMargin {
  readonly account: string;
  readonly market: number;
  /** Collateral atoms into the position's margin; out of it when negative. */
  readonly delta: number;
  /** Above every nonce the account has adjusted margin or set leverage with before. */
  readonly nonce: number;
}

export interface WireSetLeverage {
  readonly account: string;
  readonly market: number;
  /** In hundredths: 500 is 5x. */
  readonly leverage_x100: number;
  /** Above every nonce the account has adjusted margin or set leverage with before. */
  readonly nonce: number;
}

export interface WireAuth {
  readonly account: string;
  readonly expires_at_ms: number;
}

export type Signed<T> = T & { readonly signer: string; readonly signature: string };

function u64(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) throw new InvalidArgumentError(`u64 out of the range a JSON number carries: ${String(value)}`);
  return encodeU64LE(BigInt(value));
}

function bool(value: boolean): Uint8Array {
  return Uint8Array.of(value ? 1 : 0);
}

function key(hex: string): Uint8Array {
  const bytes = hexToBytes(hex);
  if (bytes.length !== 32) throw new InvalidArgumentError("a key is 32 bytes");
  return bytes;
}

function encodeOrderKind(kind: WireOrderKind): Uint8Array {
  switch (kind.type) {
    case "market":
      return Uint8Array.of(ORDER_KIND_MARKET);
    case "rfq":
      return concatBytes(Uint8Array.of(ORDER_KIND_RFQ), u64(kind.rfq_id));
    case "limit":
      return Uint8Array.of(ORDER_KIND_LIMIT);
    case "trigger":
      return concatBytes(Uint8Array.of(ORDER_KIND_TRIGGER), u64(kind.trigger_price), bool(kind.above));
  }
}

/** Whether an order states a slippage margin, and so is signed as v2 (`message.rs`, `impl Signable for Order`). */
function isV2(order: WireOrder): boolean {
  return order.slippage_margin !== undefined && order.slippage_margin !== 0;
}

/**
 * Borsh `Order` (`message.rs`, `pub struct Order`): fields in declaration order, `Side` one byte with `Buy` 0. A v1
 * order's bytes end before `slippage_margin`, the last field.
 */
export function encodeOrder(order: WireOrder): Uint8Array {
  return concatBytes(
    key(order.account),
    encodeU16LE(order.market),
    Uint8Array.of(order.side === "buy" ? 0 : 1),
    u64(order.lots),
    encodeOrderKind(order.kind),
    u64(order.limit_price),
    bool(order.reduce_only),
    u64(order.expires_at_ms),
    u64(order.nonce),
    u64(order.isolated_margin),
    isV2(order) ? u64(order.slippage_margin ?? 0) : new Uint8Array(0),
  );
}

/** Borsh `OrderWithExits` (`message.rs`, `pub struct OrderWithExits`): the order's bytes as its version signs them, then each trigger price. */
export function encodeOrderWithExits(submission: WireOrderWithExits): Uint8Array {
  return concatBytes(encodeOrder(submission.order), u64(submission.take_profit), u64(submission.stop_loss));
}

/** Borsh `RfqRequest` (`message.rs:108-114`). */
export function encodeRfqRequest(request: WireRfqRequest): Uint8Array {
  return concatBytes(key(request.account), encodeU16LE(request.market), u64(request.lots), u64(request.nonce));
}

/** Borsh `Cancel` (`message.rs:190-194`). */
export function encodeCancel(cancel: WireCancel): Uint8Array {
  return concatBytes(key(cancel.account), u64(cancel.order_id));
}

/** Borsh `AdjustMargin` (`message.rs:203-211`): `delta` an i64. */
export function encodeAdjustMargin(adjust: WireAdjustMargin): Uint8Array {
  if (!Number.isSafeInteger(adjust.delta)) throw new InvalidArgumentError(`i64 out of the range a JSON number carries: ${String(adjust.delta)}`);
  return concatBytes(key(adjust.account), encodeU16LE(adjust.market), encodeI64LE(BigInt(adjust.delta)), u64(adjust.nonce));
}

/** Borsh `SetLeverage` (`message.rs:220-229`): `leverage_x100` a u32. */
export function encodeSetLeverage(set: WireSetLeverage): Uint8Array {
  if (!Number.isSafeInteger(set.leverage_x100) || set.leverage_x100 < 0 || set.leverage_x100 > 0xffff_ffff) throw new InvalidArgumentError(`u32 out of range: ${String(set.leverage_x100)}`);
  return concatBytes(key(set.account), encodeU16LE(set.market), encodeU32LE(set.leverage_x100), u64(set.nonce));
}

/** Borsh `Auth` (`message.rs:236-240`). */
export function encodeAuth(auth: WireAuth): Uint8Array {
  return concatBytes(key(auth.account), u64(auth.expires_at_ms));
}

export function messageDigest(tag: string, exchange: Uint8Array, body: Uint8Array): Uint8Array {
  const tagHash = sha256(asciiBytes(tag));
  return sha256(concatBytes(tagHash, tagHash, exchange, body));
}

/** The engine signs with no auxiliary randomness (`message.rs:257-261`), and so does this: a signature is a function of the key and the message. */
const NO_AUX_RAND = new Uint8Array(32);

export interface AgentSigner {
  readonly publicKey: string;
  sign<T>(tag: string, message: T, body: Uint8Array): Signed<T>;
}

/** The agent's signer for one exchange. Rejects `invalid-argument` for a key that is not 64 hex characters of a valid secp256k1 scalar. */
export function agentSigner(agent: PerpsAgentKey, exchange: Uint8Array): AgentSigner {
  const hex: unknown = (agent as { readonly secretKey?: unknown } | null)?.secretKey;
  if (typeof hex !== "string" || !/^[0-9a-fA-F]{64}$/.test(hex)) throw invalid("agent", "carries no 64-character hex secret key");
  const secretKey = hexToBytes(hex);
  let publicKey: string;
  try {
    publicKey = bytesToHex(schnorr.getPublicKey(secretKey));
  } catch {
    throw invalid("agent", "carries a secret key outside the curve's order");
  }
  return {
    publicKey,
    sign: (tag, message, body) => ({ ...message, signer: publicKey, signature: bytesToHex(schnorr.sign(messageDigest(tag, exchange, body), secretKey, NO_AUX_RAND)) }),
  };
}

export function signOrder(signer: AgentSigner, order: WireOrder): Signed<WireOrder> {
  return signer.sign(isV2(order) ? ORDER_V2_TAG : ORDER_TAG, order, encodeOrder(order));
}

export function signOrderWithExits(signer: AgentSigner, submission: WireOrderWithExits): Signed<WireOrderWithExits> {
  return signer.sign(isV2(submission.order) ? ORDER_WITH_EXITS_V2_TAG : ORDER_WITH_EXITS_TAG, submission, encodeOrderWithExits(submission));
}

export function signRfqRequest(signer: AgentSigner, request: WireRfqRequest): Signed<WireRfqRequest> {
  return signer.sign(RFQ_TAG, request, encodeRfqRequest(request));
}

export function signCancel(signer: AgentSigner, cancel: WireCancel): Signed<WireCancel> {
  return signer.sign(CANCEL_TAG, cancel, encodeCancel(cancel));
}

export function signAdjustMargin(signer: AgentSigner, adjust: WireAdjustMargin): Signed<WireAdjustMargin> {
  return signer.sign(MARGIN_TAG, adjust, encodeAdjustMargin(adjust));
}

export function signSetLeverage(signer: AgentSigner, set: WireSetLeverage): Signed<WireSetLeverage> {
  return signer.sign(LEVERAGE_TAG, set, encodeSetLeverage(set));
}

export function signAuth(signer: AgentSigner, auth: WireAuth): Signed<WireAuth> {
  return signer.sign(AUTH_TAG, auth, encodeAuth(auth));
}

/** A fresh agent key from the host's CSPRNG. */
export function createAgent(): PerpsAgent {
  const entropy = randomBytes(48);
  if (entropy === null) throw perpsFailure("unavailable", { reason: "no-secure-random" }, "the host has no secure random source to make an agent key from");
  const { secretKey, publicKey } = schnorr.keygen(entropy);
  return { secretKey: bytesToHex(secretKey), publicKey: bytesToHex(publicKey) };
}

/** A registered agent's public key as the request gave it, or `invalid-argument`. */
export function agentPublicKeyOf(field: string, value: unknown): Uint8Array {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) throw invalid(field, "is not a 64-character hex public key");
  const bytes = hexToBytes(value);
  if (bytes.every((byte) => byte === 0)) throw invalid(field, "is the zero key, which the program reads as no agent");
  return bytes;
}
