import { InvalidArgumentError } from "../domain/errors.js";
import { base58ToBytes, bytesToBase58, bytesToHex, hexToBytes } from "./bytes.js";

/** The wallet identity value, whose conversions stay inside this package (map §1.2). */
export interface WalletIdentity {
  /** The x-only public key, 64 lowercase hex characters. */
  readonly pubkey: string;
  /** The Arch account: the same key in base58. */
  readonly address: string;
}

const COMPRESSED_OR_X_ONLY = /^([0-9a-f]{64}|[0-9a-f]{66})$/;

/** Takes either form a BIP-322 wallet reports and drops the parity byte, as the validator does. Whether the x-coordinate lifts is checked at submit (map §9-16). */
export function walletIdentity(publicKeyHex: string): WalletIdentity {
  const trimmed = publicKeyHex.trim();
  const normalized = (trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed).toLowerCase();
  if (!COMPRESSED_OR_X_ONLY.test(normalized)) {
    throw new InvalidArgumentError(`A wallet public key is 64 or 66 hex characters, got ${String(normalized.length)}`);
  }
  const pubkey = normalized.length === 66 ? normalized.slice(2) : normalized;
  return { pubkey, address: bytesToBase58(hexToBytes(pubkey)) };
}

/** An address the chain can hold, in both the forms it is written in. */
export interface ArchAddress {
  /** 64 lowercase hex characters. */
  readonly hex: string;
  /** The same 32 bytes in base58, the form the explorer and wallets show. */
  readonly base58: string;
  /** Which form the text was written in. */
  readonly format: "hex" | "base58";
}

const HEX_64 = /^[0-9a-fA-F]{64}$/;

/** The 32-byte key a wallet identity or an address names: 64 hex characters (optionally `0x`-prefixed) or base58. `null` when it is neither. */
export function parseIdentity(text: string): Uint8Array | null {
  const trimmed = text.trim();
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  if (HEX_64.test(hex)) return hexToBytes(hex);
  if (trimmed.length < 32 || trimmed.length > 44) return null;
  try {
    return base58ToBytes(trimmed);
  } catch {
    return null;
  }
}

/**
 * An Arch address as 64 hex characters (optionally `0x`-prefixed) or base58, in both canonical forms; `null` otherwise.
 * The check is structural (32 well-formed bytes), not curve membership: a program-derived address is a valid recipient.
 * A base58 value must be the canonical encoding of its key: the decoder left-pads, so one leading `1` too many decodes
 * to the same key under a form nothing writes (production emitted that, arch-swap #530; the router SDK's decoder refuses
 * it). Base58 here carries no checksum, so a paste that lost a character is another valid address.
 */
export function parseArchAddress(text: string): ArchAddress | null {
  const key = parseIdentity(text);
  if (key === null) return null;
  const trimmed = text.trim();
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  const base58 = bytesToBase58(key);
  if (!HEX_64.test(hex)) return base58 === trimmed ? { hex: bytesToHex(key), base58, format: "base58" } : null;
  return { hex: bytesToHex(key), base58, format: "hex" };
}
