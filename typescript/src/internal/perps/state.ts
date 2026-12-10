import { decodeI64LE, decodePubkey, decodeU64LE } from "../chain/borsh.js";
import { ACCOUNT_DISCRIMINATOR, ACCOUNT_SIZE } from "./constants.js";

export class MalformedPerpsAccountError extends Error {
  override readonly name = "MalformedPerpsAccountError";
}

/** The program's `Account` (`perps/program/src/state.rs:49-74`): `#[repr(C)]`, little-endian, no implicit padding. */
export interface PerpsAccountState {
  readonly exchange: Uint8Array;
  readonly owner: Uint8Array;
  /** All zero when unset. */
  readonly agent: Uint8Array;
  readonly balance: bigint;
  readonly settleSeq: bigint;
  readonly withdrawSeq: bigint;
  /** Zero when the owner has no exit request. */
  readonly pendingWithdraw: bigint;
  /** Unix seconds. */
  readonly pendingWithdrawReadyAt: bigint;
  /** Unix seconds. */
  readonly agentExpiresAt: bigint;
  readonly depositedTotal: bigint;
  readonly withdrawnTotal: bigint;
  readonly bump: number;
  readonly version: number;
}

export function decodePerpsAccount(data: Uint8Array): PerpsAccountState {
  if (data.length !== ACCOUNT_SIZE) throw new MalformedPerpsAccountError(`a perps account is ${String(data.length)} bytes, expected ${String(ACCOUNT_SIZE)}`);
  if (!ACCOUNT_DISCRIMINATOR.every((byte, i) => data[i] === byte)) throw new MalformedPerpsAccountError("a perps account carries another discriminator");
  return {
    exchange: decodePubkey(data, 8),
    owner: decodePubkey(data, 40),
    agent: decodePubkey(data, 72),
    balance: decodeU64LE(data, 104),
    settleSeq: decodeU64LE(data, 112),
    withdrawSeq: decodeU64LE(data, 120),
    pendingWithdraw: decodeU64LE(data, 128),
    pendingWithdrawReadyAt: decodeI64LE(data, 136),
    agentExpiresAt: decodeI64LE(data, 144),
    depositedTotal: decodeU64LE(data, 152),
    withdrawnTotal: decodeU64LE(data, 160),
    bump: data[168] ?? 0,
    version: data[169] ?? 0,
  };
}
