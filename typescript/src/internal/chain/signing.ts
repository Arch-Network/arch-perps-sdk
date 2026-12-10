import { SanitizedMessageUtil, SignatureUtil, type SanitizedMessage } from "@arch-network/arch-sdk";

import { InvalidArgumentError } from "../domain/errors.js";
import { asciiBytes, asciiOf, bytesEqual, bytesToHex, decodeBase64, hexToBytes, isHex } from "./bytes.js";
import type { PreparedTransaction } from "./compile.js";
import type { TransactionMessage } from "./wire.js";

/** Receives the signing challenge string and returns the wallet's signature (BIP-322 witness base64, or raw hex). */
export type ChallengeSigner = (challenge: string) => Promise<string>;

/** Receives the message hash as hex and returns the wallet's signature in the same formats. */
export interface DigestSigner {
  signDigest(digestHex: string): Promise<string>;
}

export type TransactionSigner = ChallengeSigner | DigestSigner;

function toSdkMessage(message: TransactionMessage): SanitizedMessage {
  return {
    header: message.header,
    account_keys: [...message.account_keys],
    recent_blockhash: message.recent_blockhash,
    instructions: message.instructions.map((ix) => ({ ...ix, accounts: [...ix.accounts] })),
  };
}

/** `ArchMessage::hash`: the 64 ASCII bytes of `hex(sha256(bytes(hex(sha256(serialize(message))))))`. */
export function messageHash(message: TransactionMessage): Uint8Array {
  return SanitizedMessageUtil.hash(toSdkMessage(message));
}

/** What a ChallengeSigner signs: the hash bytes read as text (64 hex characters). */
export function signingChallenge(message: TransactionMessage): string {
  return asciiOf(messageHash(message));
}

/** What a DigestSigner signs: the hash bytes as hex (128 characters). */
export function signingDigestHex(message: TransactionMessage): string {
  return bytesToHex(messageHash(message));
}

function decodeWalletBytes(raw: string): Uint8Array {
  // A `0x` prefix is not hex here, as in legacy: it falls to the base64 attempt and fails extraction (map §1.5, preserved).
  if (isHex(raw) && !raw.startsWith("0x")) return hexToBytes(raw);
  try {
    return decodeBase64(raw);
  } catch {
    throw new Error("Cannot decode signature: not base64 or hex.");
  }
}

function readCompactSize(bytes: Uint8Array, offset: number): { value: number; nextOffset: number } | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset] ?? 0;
  if (first < 0xfd) return { value: first, nextOffset: offset + 1 };
  if (first === 0xfd) {
    if (offset + 2 >= bytes.length) return null;
    return { value: (bytes[offset + 1] ?? 0) | ((bytes[offset + 2] ?? 0) << 8), nextOffset: offset + 3 };
  }
  if (first === 0xfe) {
    if (offset + 4 >= bytes.length) return null;
    const value = (bytes[offset + 1] ?? 0) | ((bytes[offset + 2] ?? 0) << 8) | ((bytes[offset + 3] ?? 0) << 16) | ((bytes[offset + 4] ?? 0) << 24);
    return { value, nextOffset: offset + 5 };
  }
  return null;
}

/** A BIP-322 witness stack: CompactSize item count (1..16), then CompactSize-length items filling the whole buffer. */
function parseWitnessStack(bytes: Uint8Array): Uint8Array[] | null {
  const count = readCompactSize(bytes, 0);
  if (!count || count.value <= 0 || count.value > 16) return null;
  let offset = count.nextOffset;
  const items: Uint8Array[] = [];
  for (let i = 0; i < count.value; i += 1) {
    const size = readCompactSize(bytes, offset);
    if (!size) return null;
    offset = size.nextOffset;
    if (size.value < 0 || offset + size.value > bytes.length) return null;
    items.push(bytes.slice(offset, offset + size.value));
    offset += size.value;
  }
  return offset === bytes.length ? items : null;
}

// `adjustSignature` accepts 64 (bare), 66 (2-byte prefix) and 67 (prefix + sighash) bytes and throws otherwise.
function adjustTo64(bytes: Uint8Array): Uint8Array | null {
  try {
    const adjusted = SignatureUtil.adjustSignature(bytes);
    return adjusted.length === 64 ? Uint8Array.from(adjusted) : null;
  } catch {
    return null;
  }
}

/** A wallet's hex or base64 response (BIP-322 witness stack, or bare bytes) to the 64-byte signature. */
export function extractSignature(raw: string): Uint8Array {
  const bytes = decodeWalletBytes(raw);
  // A 65-byte SIGHASH_ALL witness item is rejected here and recovered below from the 67-byte single-item stack.
  const witnessItem = parseWitnessStack(bytes)?.[0];
  const signature = (witnessItem ? adjustTo64(witnessItem) : null) ?? adjustTo64(bytes);
  if (signature) return signature;
  throw new Error(`Failed to extract a valid 64-byte signature (witness=${witnessItem?.length ?? "none"}, raw=${bytes.length}).`);
}

/** Signs a 64-character challenge through either signer shape (a `DigestSigner` takes its ASCII bytes as hex) and extracts the 64 signature bytes. */
export async function signChallenge(challenge: string, signer: TransactionSigner): Promise<Uint8Array> {
  const raw = "signDigest" in signer ? await signer.signDigest(bytesToHex(asciiBytes(challenge))) : await signer(challenge);
  // Some wallets resolve with an empty signature instead of throwing when the user declines.
  if (!raw) throw new Error("User rejected the request");
  return extractSignature(raw);
}

export function signMessage(message: TransactionMessage, signer: TransactionSigner): Promise<Uint8Array> {
  return signChallenge(signingChallenge(message), signer);
}

/** The signature slot of `signer`: its index among the first `num_required_signatures` keys, or -1. */
export function requiredSignerSlot(message: TransactionMessage, signer: Uint8Array): number {
  return message.account_keys.slice(0, message.header.num_required_signatures).findIndex((key) => bytesEqual(key, signer));
}

/**
 * Places `signature` in the slot of `signer` among the required signers: the validator verifies `signatures[i]` against
 * `account_keys[i]`. The existing array is read in one of three shapes: complete (a re-sign replaces the slot), the
 * signers so far in key order (sequential signing appends), or one short of the required count holding the other
 * signers' signatures in key order (a server-built quote arrives as `signatures: [maker]`; the user's goes in at their slot).
 */
export function withSignature(prepared: PreparedTransaction, signer: Uint8Array, signature: Uint8Array): PreparedTransaction {
  if (signature.length !== 64) throw new InvalidArgumentError(`Signature must be 64 bytes, got ${String(signature.length)}`);
  const { message, signatures } = prepared.transaction;
  const required = message.header.num_required_signatures;
  const slot = requiredSignerSlot(message, signer);
  if (slot === -1) throw new InvalidArgumentError("Signer is not a required signer of this transaction");
  const next = [...signatures];
  if (signatures.length === required) next[slot] = signature;
  else if (signatures.length === slot) next.push(signature);
  else if (signatures.length === required - 1) next.splice(slot, 0, signature);
  else throw new InvalidArgumentError(`Cannot place a signature for slot ${String(slot)} on ${String(signatures.length)} of ${String(required)} signatures`);
  return { ...prepared, transaction: { ...prepared.transaction, signatures: next } };
}
