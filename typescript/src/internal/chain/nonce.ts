import { sha256 } from "@noble/hashes/sha2.js";

import type { ReadOptions } from "../transport/http.js";
import { abortError } from "../transport/http-answer.js";
import { ReadError } from "../transport/read-error.js";
import { readMultipleAccounts, type ValidatorAccount } from "./accounts.js";
import { SYSTEM_PROGRAM_ID } from "./ata.js";
import { decodeU32LE, encodeU32LE, encodeU64LE } from "./borsh.js";
import { asciiBytes, bytesEqual, bytesToHex } from "./bytes.js";
import type { AccountMeta, Instruction } from "./compile.js";
import type { ChainContext } from "./context.js";
import type { TransactionMessage } from "./wire.js";

// Durable nonces as the `arch-network/system` pin states them. A transaction whose first instruction is the system
// program's `AdvanceNonceAccount` on a writable account carries that account's stored nonce where a recent blockhash
// would be, and stays valid until the nonce advances (`program/src/nonce.rs:1-11`, `:77-92`). Executing it advances the
// nonce, also when a later instruction fails, so it runs at most once.

/** `State::Initialized` in wincode: a u32 LE tag, the authority, the nonce (`program/src/nonce.rs:22`, `:41-55`). */
const NONCE_ACCOUNT_LENGTH = 68;
const AUTHORITY_OFFSET = 4;
const NONCE_OFFSET = 36;
const UNINITIALIZED = 0;
const INITIALIZED = 1;
/** `minimum_rent(68)`, `(128 + 68) × 2` (`program/src/rent.rs:5`, `:15-21`). */
const NONCE_ACCOUNT_RENT_LAMPORTS = 392n;

/** The seed of a wallet's nonce account, this app's own: one nonce bounds one pending transaction, so another app's would contend for it. */
const NONCE_SEED = asciiBytes("arch-prime-nonce");

/** `SystemInstruction`'s wincode variant tags, u32 LE (`program/src/system_instruction.rs:38-213`). */
const TRANSFER = 3;
const CREATE_ACCOUNT_WITH_SEED = 5;
const ALLOCATE_WITH_SEED = 6;
const ADVANCE_NONCE_ACCOUNT = 9;
const INITIALIZE_NONCE_ACCOUNT = 11;
const NONCE_TAGS: ReadonlySet<number> = new Set([TRANSFER, CREATE_ACCOUNT_WITH_SEED, ALLOCATE_WITH_SEED, ADVANCE_NONCE_ACCOUNT, INITIALIZE_NONCE_ACCOUNT]);

export const ADVANCE_NONCE_ACCOUNT_DATA = encodeU32LE(ADVANCE_NONCE_ACCOUNT);

/** Re-reads while a node serves a nonce this instance saw spent, before the node is taken to trail. */
const STALE_NONCE_REREAD_DELAYS_MS = [250, 500, 1_000, 2_000] as const;
/** Spent nonces kept per account: a node this many transactions behind is not one that merely trails. */
const SPENT_NONCES_KEPT = 8;

/** `Pubkey::create_with_seed(base, seed, system program)`: `sha256(base ‖ seed ‖ owner)`, no curve test (`program/src/pubkey.rs:325-345`). */
function seededAddress(base: Uint8Array, seed: Uint8Array): Uint8Array {
  return sha256(Uint8Array.from([...base, ...seed, ...SYSTEM_PROGRAM_ID]));
}

/** The nonce account the wallet's own first transaction opens. */
export function nonceAccountAddress(wallet: Uint8Array): Uint8Array {
  return seededAddress(wallet, NONCE_SEED);
}

/**
 * The nonce account the faucet opens for the wallet, under its own key as base, so the wallet signs nothing to open it
 * (`docs/decisions/durable-nonce-everywhere.md`). The seed is the wallet's first 16 bytes in lowercase hex: 32 ASCII
 * characters, `MAX_SEED_LEN` (`program/src/pubkey.rs:377`).
 */
export function sponsoredNonceAccountAddress(sponsor: Uint8Array, wallet: Uint8Array): Uint8Array {
  return seededAddress(sponsor, asciiBytes(bytesToHex(wallet.subarray(0, 16))));
}

function systemInstruction(tag: number, fields: readonly Uint8Array[], accounts: readonly AccountMeta[]): Instruction {
  return { program_id: SYSTEM_PROGRAM_ID, accounts, data: Uint8Array.from([encodeU32LE(tag), ...fields].flatMap((field) => [...field])) };
}

/** A wincode `String`: its byte length as u64 LE, then the bytes. */
function seedField(): Uint8Array {
  return Uint8Array.from([...encodeU64LE(BigInt(NONCE_SEED.length)), ...NONCE_SEED]);
}

const writable = (pubkey: Uint8Array): AccountMeta => ({ pubkey, is_signer: false, is_writable: true });
const payer = (pubkey: Uint8Array): AccountMeta => ({ pubkey, is_signer: true, is_writable: true });
const authority = (pubkey: Uint8Array): AccountMeta => ({ pubkey, is_signer: true, is_writable: false });

/** `advance_nonce_account` (`program/src/system_instruction.rs:423-432`): the nonce account, then the authority that signs. */
export function advanceNonceInstruction(account: Uint8Array, wallet: Uint8Array): Instruction {
  return systemInstruction(ADVANCE_NONCE_ACCOUNT, [], [writable(account), authority(wallet)]);
}

/** What the validator holds at a wallet's nonce address. */
export type NonceAccountState =
  | { readonly kind: "ready"; readonly nonce: Uint8Array }
  /** Not a nonce account yet, and the wallet's signature can make it one: the lamports sent there, and whether its bytes are allocated. */
  | { readonly kind: "unopened"; readonly lamports: bigint; readonly allocated: boolean }
  /** Another program's, another length or another authority's: the wallet cannot advance it. */
  | { readonly kind: "foreign" };

export function nonceAccountState(held: ValidatorAccount | null, wallet: Uint8Array): NonceAccountState {
  if (held === null) return { kind: "unopened", lamports: 0n, allocated: false };
  if (!bytesEqual(held.owner, SYSTEM_PROGRAM_ID)) return { kind: "foreign" };
  const lamports = BigInt(held.lamports);
  if (held.data.length === 0) return { kind: "unopened", lamports, allocated: false };
  if (held.data.length !== NONCE_ACCOUNT_LENGTH) return { kind: "foreign" };
  const tag = decodeU32LE(held.data, 0);
  if (tag === UNINITIALIZED) return { kind: "unopened", lamports, allocated: true };
  if (tag !== INITIALIZED || !bytesEqual(held.data.subarray(AUTHORITY_OFFSET, NONCE_OFFSET), wallet)) return { kind: "foreign" };
  return { kind: "ready", nonce: held.data.slice(NONCE_OFFSET, NONCE_ACCOUNT_LENGTH) };
}

/**
 * Whether a compiled instruction is one this module builds on `wallet`'s nonce account: the system program, one of the five
 * tags, no account but the wallet and its nonce account, and `InitializeNonceAccount` naming the wallet as the authority, so
 * the `Transfer` that tops the account's rent up pays no one else and no one else can withdraw it. With `sponsor`, the
 * account the sponsor opened for the wallet counts too, for `AdvanceNonceAccount` alone: the wallet neither funds nor
 * initializes it, and `readWalletNonce` leads with it where it is open.
 */
export function isNonceInstruction(instruction: { readonly program: Uint8Array; readonly accounts: readonly Uint8Array[]; readonly data: Uint8Array }, wallet: Uint8Array, sponsor: Uint8Array | null = null): boolean {
  const { data } = instruction;
  if (!bytesEqual(instruction.program, SYSTEM_PROGRAM_ID) || data.length < 4 || !NONCE_TAGS.has(decodeU32LE(data, 0))) return false;
  const tag = decodeU32LE(data, 0);
  if (tag === INITIALIZE_NONCE_ACCOUNT && (data.length !== 36 || !bytesEqual(data.subarray(4), wallet))) return false;
  const accounts = [nonceAccountAddress(wallet), ...(sponsor !== null && tag === ADVANCE_NONCE_ACCOUNT ? [sponsoredNonceAccountAddress(sponsor, wallet)] : [])];
  const onAccount = (key: Uint8Array): boolean => accounts.some((account) => bytesEqual(key, account));
  return instruction.accounts.some(onAccount) && instruction.accounts.every((key) => onAccount(key) || bytesEqual(key, wallet));
}

/**
 * The instructions that make the address the wallet's nonce account. `CreateAccountWithSeed` refuses an address that
 * already holds lamports (`programs/system/src/lib.rs:475-486`), which anyone can send, so a funded one is topped up to
 * rent and allocated instead; `InitializeNonceAccount` takes no signature (`program/src/system_instruction.rs:190-203`).
 */
export function openNonceAccountInstructions(account: Uint8Array, wallet: Uint8Array, held: { readonly lamports: bigint; readonly allocated: boolean }): Instruction[] {
  const space = encodeU64LE(BigInt(NONCE_ACCOUNT_LENGTH));
  const initialize = systemInstruction(INITIALIZE_NONCE_ACCOUNT, [wallet], [writable(account)]);
  if (held.lamports === 0n && !held.allocated) {
    const create = systemInstruction(CREATE_ACCOUNT_WITH_SEED, [wallet, seedField(), encodeU64LE(NONCE_ACCOUNT_RENT_LAMPORTS), space, SYSTEM_PROGRAM_ID], [payer(wallet), writable(account)]);
    return [create, initialize];
  }
  const short = NONCE_ACCOUNT_RENT_LAMPORTS - held.lamports;
  return [
    ...(short > 0n ? [systemInstruction(TRANSFER, [encodeU64LE(short)], [payer(wallet), writable(account)])] : []),
    ...(held.allocated ? [] : [systemInstruction(ALLOCATE_WITH_SEED, [wallet, seedField(), space, SYSTEM_PROGRAM_ID], [writable(account), authority(wallet)])]),
    initialize,
  ];
}

/** `ArchMessage::is_writable_index` (`program/src/sanitized.rs:171-177`). */
function isWritableIndex(message: TransactionMessage, index: number): boolean {
  const { num_required_signatures: signers, num_readonly_signed_accounts: readonlySigners, num_readonly_unsigned_accounts: readonlyOthers } = message.header;
  return index < signers - readonlySigners || (index >= signers && index < message.account_keys.length - readonlyOthers);
}

/**
 * `durable_nonce_account_index` (`program/src/nonce.rs:77-92`): the nonce account of a message the validator reads as a
 * durable-nonce transaction, `null` for one a recent blockhash bounds. The message says which it is, a server-built one too.
 */
export function durableNonceAccount(message: TransactionMessage): Uint8Array | null {
  const first = message.instructions[0];
  if (first === undefined) return null;
  const program = message.account_keys[first.program_id_index];
  if (program === undefined || !bytesEqual(program, SYSTEM_PROGRAM_ID)) return null;
  if (!ADVANCE_NONCE_ACCOUNT_DATA.every((byte, i) => first.data[i] === byte)) return null;
  const index = first.accounts[0];
  if (index === undefined || !isWritableIndex(message, index)) return null;
  return message.account_keys[index] ?? null;
}

/** The nonce a wallet's transaction runs under, or the wallet's own account for that transaction to open. */
export type WalletNonce =
  | { readonly kind: "ready"; readonly account: Uint8Array; readonly nonce: Uint8Array }
  | { readonly kind: "unopened"; readonly account: Uint8Array; readonly lamports: bigint; readonly allocated: boolean };

async function readStates(context: ChainContext, accounts: readonly Uint8Array[], wallet: Uint8Array, options: ReadOptions): Promise<NonceAccountState[]> {
  const held = await readMultipleAccounts(context.node, accounts, options);
  return accounts.map((_, i) => nonceAccountState(held[i] ?? null, wallet));
}

function refusal(reason: "nonce-trailing" | "nonce-account-foreign" | "nonce-account-unopened", kind: "unavailable" | "rejected", summary: string): ReadError {
  return new ReadError(kind, { upstream: "validator-rpc", reason }, `nonce: ${summary}`);
}

/**
 * The wallet's nonce as the validator holds it: the account the faucet opened for it where that is ready, else its own,
 * both read at once. The faucet opens none for a wallet whose own account is open, so a wallet holds both only where its
 * own was opened after the faucet's, by an older client or by a first transaction prepared while neither was open;
 * keeping to the faucet's then keeps one nonce bounding every pending transaction this SDK prepared. A node behind a block that ran one of this instance's transactions still serves the
 * nonce it spent, which the validator would refuse after the wallet signed: such a value is read again, and a node
 * that keeps serving it is refused rather than believed, as is an own address the wallet cannot advance. Neither
 * falls back to a recent blockhash. Where neither account is open, the wallet's own is returned for its transaction
 * to open.
 */
export async function readWalletNonce(context: ChainContext, wallet: Uint8Array, options: ReadOptions = {}): Promise<WalletNonce> {
  const own = nonceAccountAddress(wallet);
  const accounts = context.nonceSponsor === null ? [own] : [sponsoredNonceAccountAddress(context.nonceSponsor, wallet), own];
  const isSpent = (account: Uint8Array, state: NonceAccountState): boolean =>
    state.kind === "ready" && (context.spentNonces.get(bytesToHex(account)) ?? []).includes(bytesToHex(state.nonce));
  let states = await readStates(context, accounts, wallet, options);
  const chosen = (): number => states.findIndex((state) => state.kind === "ready");
  for (const delayMs of STALE_NONCE_REREAD_DELAYS_MS) {
    const index = chosen();
    if (index === -1 || !isSpent(accounts[index] as Uint8Array, states[index] as NonceAccountState)) break;
    if (options.signal?.aborted === true) throw abortError(options.signal);
    await context.sleep(delayMs);
    states = await readStates(context, accounts, wallet, options);
  }
  const index = chosen();
  const state = states[index];
  const account = accounts[index];
  if (state?.kind === "ready" && account !== undefined) {
    if (isSpent(account, state)) throw refusal("nonce-trailing", "unavailable", "the node still serves a nonce this instance saw spent");
    return { kind: "ready", account, nonce: state.nonce };
  }
  const ownState = states.at(-1);
  if (ownState?.kind === "unopened") return { kind: "unopened", account: own, lamports: ownState.lamports, allocated: ownState.allocated };
  throw refusal("nonce-account-foreign", "rejected", "the wallet's nonce address holds an account the wallet cannot advance");
}

/** The nonce of a transaction whose service co-signs only under one: where the wallet has none open, nothing is sent. */
export async function readOpenWalletNonce(context: ChainContext, wallet: Uint8Array, options: ReadOptions = {}): Promise<Extract<WalletNonce, { kind: "ready" }>> {
  const nonce = await readWalletNonce(context, wallet, options);
  if (nonce.kind !== "ready") throw refusal("nonce-account-unopened", "rejected", "the wallet has no nonce account open");
  return nonce;
}

/** Records the nonce of a durable-nonce transaction the chain ran, which advanced it whether the transaction succeeded or failed. */
export function markNonceSpent(context: ChainContext, message: TransactionMessage): void {
  const account = durableNonceAccount(message);
  if (account === null) return;
  const key = bytesToHex(account);
  const nonce = bytesToHex(message.recent_blockhash);
  const kept = (context.spentNonces.get(key) ?? []).filter((earlier) => earlier !== nonce);
  context.spentNonces.set(key, [...kept, nonce].slice(-SPENT_NONCES_KEPT));
}

/** The stored nonce of a nonce account, whoever its authority; `null` for anything else at the address. */
export async function readStoredNonce(context: ChainContext, account: Uint8Array, options: ReadOptions = {}): Promise<Uint8Array | null> {
  const [held = null] = await readMultipleAccounts(context.node, [account], options);
  if (held === null || !bytesEqual(held.owner, SYSTEM_PROGRAM_ID) || held.data.length !== NONCE_ACCOUNT_LENGTH || decodeU32LE(held.data, 0) !== INITIALIZED) return null;
  return held.data.slice(NONCE_OFFSET, NONCE_ACCOUNT_LENGTH);
}
