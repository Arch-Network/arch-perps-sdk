import { decodeI64LE, decodePubkey, decodeU64LE } from "../chain/borsh.js";
import { ACCOUNT_DISCRIMINATOR, ACCOUNT_SIZE, AGENT_REGISTRY_DISCRIMINATOR, AGENT_REGISTRY_SIZE, AGENT_REGISTRY_VERSION, MAX_AGENTS } from "./constants.js";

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

export class MalformedPerpsAgentRegistryError extends Error {
  override readonly name = "MalformedPerpsAgentRegistryError";
}

/** `AgentRegistry` and `AgentGrant` (`perps/program/src/state.rs:78-104`): an 80-byte header and eight 40-byte slots. */
export interface PerpsAgentRegistryState {
  readonly exchange: Uint8Array;
  readonly owner: Uint8Array;
  readonly bump: number;
  readonly version: number;
  readonly grants: readonly { readonly agent: Uint8Array; readonly expiresAt: bigint }[];
}

export function decodePerpsAgentRegistry(data: Uint8Array): PerpsAgentRegistryState {
  if (data.length !== AGENT_REGISTRY_SIZE) throw new MalformedPerpsAgentRegistryError(`a perps agent registry is ${String(data.length)} bytes, expected ${String(AGENT_REGISTRY_SIZE)}`);
  if (!AGENT_REGISTRY_DISCRIMINATOR.every((byte, i) => data[i] === byte)) throw new MalformedPerpsAgentRegistryError("a perps agent registry carries another discriminator");
  if (data[73] !== AGENT_REGISTRY_VERSION) throw new MalformedPerpsAgentRegistryError("a perps agent registry carries an unsupported version");
  return {
    exchange: decodePubkey(data, 8),
    owner: decodePubkey(data, 40),
    bump: data[72] ?? 0,
    version: data[73],
    grants: Array.from({ length: MAX_AGENTS }, (_, i) => ({ agent: decodePubkey(data, 80 + 40 * i), expiresAt: decodeI64LE(data, 112 + 40 * i) })),
  };
}
