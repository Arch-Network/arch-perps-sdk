import { toByteArray } from "./bytes.js";

// Field names follow the validator's serde (`RuntimeTransaction`, `ArchMessage`, `ProcessedTransaction`); bytes are Uint8Array inside the SDK.

export interface MessageHeader {
  readonly num_required_signatures: number;
  readonly num_readonly_signed_accounts: number;
  readonly num_readonly_unsigned_accounts: number;
}

export interface CompiledInstruction {
  readonly program_id_index: number;
  readonly accounts: readonly number[];
  readonly data: Uint8Array;
}

export interface TransactionMessage {
  readonly header: MessageHeader;
  readonly account_keys: readonly Uint8Array[];
  readonly recent_blockhash: Uint8Array;
  readonly instructions: readonly CompiledInstruction[];
}

export interface RuntimeTransaction {
  readonly version: number;
  readonly signatures: readonly Uint8Array[];
  readonly message: TransactionMessage;
}

export type TransactionStatusRecord = { readonly type: "processing" | "processed" } | { readonly type: "failed"; readonly message?: string };

export type RollbackStatus = { readonly type: "notRolledback" } | { readonly type: "rolledback"; readonly message?: string };

export interface ProcessedTransaction {
  readonly runtime_transaction: RuntimeTransaction;
  readonly status: TransactionStatusRecord;
  readonly bitcoin_txid: Uint8Array | null;
  readonly logs: readonly string[];
  readonly rollback_status: RollbackStatus;
  readonly inner_instructions_list?: unknown;
}

/** The JSON shape `send_transaction` takes and `get_processed_transaction` returns: every byte array as `number[]`. */
export interface WireRuntimeTransaction {
  version: number;
  signatures: number[][];
  message: {
    header: MessageHeader;
    account_keys: number[][];
    recent_blockhash: number[];
    instructions: { program_id_index: number; accounts: number[]; data: number[] }[];
  };
}

export interface WireProcessedTransaction {
  runtime_transaction: WireRuntimeTransaction;
  status: { type: string; message?: string };
  bitcoin_txid: number[] | null;
  logs: string[];
  rollback_status: { type: string; message?: string };
  inner_instructions_list?: unknown;
}

export type ChainStatus = "pending" | "processing" | "processed" | "failed";

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields {
  return typeof value === "object" && value !== null ? (value as Fields) : {};
}

function numberOr0(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function itemsOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function parseInstruction(value: unknown): CompiledInstruction {
  const ix = fieldsOf(value);
  return {
    program_id_index: numberOr0(ix.program_id_index),
    accounts: itemsOf(ix.accounts).map((account) => Number(account) || 0),
    data: toByteArray(ix.data),
  };
}

/** Defensive: a missing or malformed field degrades to 0 / empty; never throws. */
export function parseRuntimeTransaction(value: unknown): RuntimeTransaction {
  const tx = fieldsOf(value);
  const message = fieldsOf(tx.message);
  const header = fieldsOf(message.header);
  return {
    version: numberOr0(tx.version),
    signatures: itemsOf(tx.signatures).map(toByteArray),
    message: {
      header: {
        num_required_signatures: numberOr0(header.num_required_signatures),
        num_readonly_signed_accounts: numberOr0(header.num_readonly_signed_accounts),
        num_readonly_unsigned_accounts: numberOr0(header.num_readonly_unsigned_accounts),
      },
      account_keys: itemsOf(message.account_keys).map(toByteArray),
      recent_blockhash: toByteArray(message.recent_blockhash),
      instructions: itemsOf(message.instructions).map(parseInstruction),
    },
  };
}

function parseStatus(value: unknown): TransactionStatusRecord {
  const status = fieldsOf(value);
  const type = typeof status.type === "string" ? status.type.toLowerCase() : "";
  if (type === "processed") return { type: "processed" };
  if (type !== "failed") return { type: "processing" };
  return typeof status.message === "string" ? { type: "failed", message: status.message } : { type: "failed" };
}

// Case-sensitive as the legacy normaliser was: the validator's serde emits `rolledback`, the indexer's RPC compat layer emits
// `Rolledback`, which reads here as not rolled back. Nothing acts on the field (map §1.8); widening the match is a map §9 row.
function parseRollback(value: unknown): RollbackStatus {
  const rollback = fieldsOf(value);
  if (rollback.type !== "rolledback") return { type: "notRolledback" };
  return typeof rollback.message === "string" ? { type: "rolledback", message: rollback.message } : { type: "rolledback" };
}

/** Defensive, case-insensitive on `status.type`; an unrecognised status is `processing`, never `processed`. */
export function parseProcessedTransaction(value: unknown): ProcessedTransaction {
  const tx = fieldsOf(value);
  const parsed: ProcessedTransaction = {
    runtime_transaction: parseRuntimeTransaction(tx.runtime_transaction),
    status: parseStatus(tx.status),
    bitcoin_txid: tx.bitcoin_txid == null ? null : toByteArray(tx.bitcoin_txid),
    logs: itemsOf(tx.logs).filter((line): line is string => typeof line === "string"),
    rollback_status: parseRollback(tx.rollback_status),
  };
  return tx.inner_instructions_list === undefined ? parsed : { ...parsed, inner_instructions_list: tx.inner_instructions_list };
}

const isByteArray = (value: unknown, length?: number): boolean =>
  Array.isArray(value) && (length === undefined || value.length === length) && value.every((byte) => typeof byte === "number" && Number.isInteger(byte) && byte >= 0 && byte <= 255);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Field by field, so a mangled transaction (a payload the web handed back, a venue's response) never reaches the wallet prompt with zeroed fields. */
export function isWireRuntimeTransaction(value: unknown): value is WireRuntimeTransaction {
  if (!isRecord(value) || typeof value.version !== "number" || !Array.isArray(value.signatures) || !value.signatures.every((signature) => isByteArray(signature, 64))) return false;
  const message = value.message;
  if (!isRecord(message) || !isRecord(message.header)) return false;
  const { header } = message;
  const counts = [header.num_required_signatures, header.num_readonly_signed_accounts, header.num_readonly_unsigned_accounts];
  if (!counts.every((count) => typeof count === "number" && Number.isInteger(count) && count >= 0)) return false;
  if (!Array.isArray(message.account_keys) || !message.account_keys.every((key) => isByteArray(key, 32)) || !isByteArray(message.recent_blockhash, 32)) return false;
  return (
    Array.isArray(message.instructions) &&
    message.instructions.every(
      (ix) =>
        isRecord(ix) &&
        typeof ix.program_id_index === "number" &&
        Array.isArray(ix.accounts) &&
        ix.accounts.every((index) => typeof index === "number" && Number.isInteger(index) && index >= 0) &&
        isByteArray(ix.data),
    )
  );
}

export function toWireTransaction(tx: RuntimeTransaction): WireRuntimeTransaction {
  return {
    version: tx.version,
    signatures: tx.signatures.map((signature) => Array.from(signature)),
    message: {
      header: { ...tx.message.header },
      account_keys: tx.message.account_keys.map((key) => Array.from(key)),
      recent_blockhash: Array.from(tx.message.recent_blockhash),
      instructions: tx.message.instructions.map((ix) => ({
        program_id_index: ix.program_id_index,
        accounts: [...ix.accounts],
        data: Array.from(ix.data),
      })),
    },
  };
}

export function toWireProcessedTransaction(tx: ProcessedTransaction): WireProcessedTransaction {
  const wire: WireProcessedTransaction = {
    runtime_transaction: toWireTransaction(tx.runtime_transaction),
    status: { ...tx.status },
    bitcoin_txid: tx.bitcoin_txid === null ? null : Array.from(tx.bitcoin_txid),
    logs: [...tx.logs],
    rollback_status: { ...tx.rollback_status },
  };
  return tx.inner_instructions_list === undefined ? wire : { ...wire, inner_instructions_list: tx.inner_instructions_list };
}

export function chainStatusOf(tx: ProcessedTransaction | null): ChainStatus {
  return tx === null ? "pending" : tx.status.type;
}

/** `null` unless failed; a failed record without a message reads "Transaction failed on chain". */
export function failureReasonOf(tx: ProcessedTransaction | null): string | null {
  if (tx === null || tx.status.type !== "failed") return null;
  return tx.status.message ?? "Transaction failed on chain";
}
