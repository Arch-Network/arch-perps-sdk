import { SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID } from "../chain/ata.js";
import { encodeI64LE, encodeU64LE } from "../chain/borsh.js";
import type { AccountMeta, Instruction } from "../chain/compile.js";
import { CANCEL_WITHDRAW_TAG, CREATE_ACCOUNT_TAG, DEPOSIT_TAG, EXECUTE_WITHDRAW_TAG, REGISTER_AGENT_TAG, REQUEST_WITHDRAW_TAG, REVOKE_AGENT_TAG, SET_AGENT_TAG, WITHDRAW_TAG } from "./constants.js";
import { accountAddress, agentRegistryAddress, authorityAddress, vaultAddress } from "./pda.js";

// The user-path instructions of the perps program: data is the Borsh `PerpsInstruction`, one tag byte then the fields
// (`perps/program/src/instruction.rs:8-43`), and the accounts are in the order `perps/program/src/builders.rs` builds
// them, which is the order each handler reads.

const signer = (pubkey: Uint8Array, is_writable = false): AccountMeta => ({ pubkey, is_signer: true, is_writable });
const rw = (pubkey: Uint8Array): AccountMeta => ({ pubkey, is_signer: false, is_writable: true });
const ro = (pubkey: Uint8Array): AccountMeta => ({ pubkey, is_signer: false, is_writable: false });

/** The program and the exchange every instruction of a deployment names. */
export interface PerpsKeys {
  readonly programId: Uint8Array;
  readonly exchange: Uint8Array;
}

function instruction(keys: PerpsKeys, accounts: readonly AccountMeta[], tag: number, ...fields: readonly Uint8Array[]): Instruction {
  return { program_id: keys.programId, accounts, data: Uint8Array.from([tag, ...fields.flatMap((field) => [...field])]) };
}

function accountOf(keys: PerpsKeys, owner: Uint8Array): Uint8Array {
  return accountAddress(keys.programId, keys.exchange, owner);
}

/** `CreateAccount { owner }` (`builders.rs:117-127`): anyone may pay for an owner's account. */
export function createAccountInstruction(keys: PerpsKeys, params: { readonly payer: Uint8Array; readonly owner: Uint8Array }): Instruction {
  return instruction(keys, [signer(params.payer, true), ro(keys.exchange), rw(accountOf(keys, params.owner)), ro(SYSTEM_PROGRAM_ID)], CREATE_ACCOUNT_TAG, params.owner);
}

/** `SetAgent { agent, expires_at }` (`builders.rs:129-143`): `expiresAt` is Unix seconds. */
export function setAgentInstruction(keys: PerpsKeys, params: { readonly owner: Uint8Array; readonly agent: Uint8Array; readonly expiresAt: bigint }): Instruction {
  return instruction(keys, [signer(params.owner), ro(keys.exchange), rw(accountOf(keys, params.owner))], SET_AGENT_TAG, params.agent, encodeI64LE(params.expiresAt));
}

/** `RegisterAgent` (`perps/program/src/builders.rs:152-168`): the owner pays for lazy creation. */
export function registerAgentInstruction(keys: PerpsKeys, params: { readonly owner: Uint8Array; readonly agent: Uint8Array; readonly expiresAt: bigint }): Instruction {
  return instruction(keys, [signer(params.owner, true), ro(keys.exchange), ro(accountOf(keys, params.owner)), rw(agentRegistryAddress(keys.programId, keys.exchange, params.owner)), ro(SYSTEM_PROGRAM_ID)], REGISTER_AGENT_TAG, params.agent, encodeI64LE(params.expiresAt));
}

/** `RevokeAgent` (`perps/program/src/builders.rs:170-183`): also clears a matching legacy grant. */
export function revokeAgentInstruction(keys: PerpsKeys, params: { readonly owner: Uint8Array; readonly agent: Uint8Array }): Instruction {
  return instruction(keys, [signer(params.owner), ro(keys.exchange), rw(accountOf(keys, params.owner)), rw(agentRegistryAddress(keys.programId, keys.exchange, params.owner))], REVOKE_AGENT_TAG, params.agent);
}

/** `Deposit { amount }` (`builders.rs:146-164`): `depositor` is the token authority of `source`, `owner` is credited. */
export function depositInstruction(keys: PerpsKeys, params: { readonly depositor: Uint8Array; readonly owner: Uint8Array; readonly source: Uint8Array; readonly amount: bigint }): Instruction {
  return instruction(
    keys,
    [signer(params.depositor), rw(keys.exchange), rw(accountOf(keys, params.owner)), rw(vaultAddress(keys.programId, keys.exchange)), rw(params.source), ro(TOKEN_PROGRAM_ID)],
    DEPOSIT_TAG,
    encodeU64LE(params.amount),
  );
}

export interface WithdrawParams {
  readonly owner: Uint8Array;
  /** The engine's key, a second required signer. */
  readonly operator: Uint8Array;
  readonly destination: Uint8Array;
  readonly amount: bigint;
  /** The account's current `withdraw_seq`, so one signed withdrawal pays out once. */
  readonly withdrawSeq: bigint;
}

/** `Withdraw { amount, withdraw_seq }` (`builders.rs:166-190`). */
export function withdrawInstruction(keys: PerpsKeys, params: WithdrawParams): Instruction {
  return instruction(
    keys,
    [
      signer(params.owner),
      signer(params.operator),
      rw(keys.exchange),
      rw(accountOf(keys, params.owner)),
      rw(vaultAddress(keys.programId, keys.exchange)),
      ro(authorityAddress(keys.programId, keys.exchange)),
      rw(params.destination),
      ro(TOKEN_PROGRAM_ID),
    ],
    WITHDRAW_TAG,
    encodeU64LE(params.amount),
    encodeU64LE(params.withdrawSeq),
  );
}

/** `RequestWithdraw { amount }` (`builders.rs:192-201`): replaces any earlier request and restarts its delay. */
export function requestWithdrawInstruction(keys: PerpsKeys, params: { readonly owner: Uint8Array; readonly amount: bigint }): Instruction {
  return instruction(keys, [signer(params.owner), ro(keys.exchange), rw(accountOf(keys, params.owner))], REQUEST_WITHDRAW_TAG, encodeU64LE(params.amount));
}

/** `CancelWithdraw` (`builders.rs:203-212`). */
export function cancelWithdrawInstruction(keys: PerpsKeys, params: { readonly owner: Uint8Array }): Instruction {
  return instruction(keys, [signer(params.owner), ro(keys.exchange), rw(accountOf(keys, params.owner))], CANCEL_WITHDRAW_TAG);
}

/** `ExecuteWithdraw` (`builders.rs:214-232`): pays the requested amount, or the balance if that is smaller, without the operator. */
export function executeWithdrawInstruction(keys: PerpsKeys, params: { readonly owner: Uint8Array; readonly destination: Uint8Array }): Instruction {
  return instruction(
    keys,
    [
      signer(params.owner),
      rw(keys.exchange),
      rw(accountOf(keys, params.owner)),
      rw(vaultAddress(keys.programId, keys.exchange)),
      ro(authorityAddress(keys.programId, keys.exchange)),
      rw(params.destination),
      ro(TOKEN_PROGRAM_ID),
    ],
    EXECUTE_WITHDRAW_TAG,
  );
}
