import { programErrorTable, type IdlErrorEntry, type ProgramErrorTable } from "../chain/program-error.js";
import { TransactionError, type TransactionErrorDetail } from "../chain/transaction-error.js";
import { ReadError, type ReadErrorDetail, type ReadErrorKind } from "../transport/read-error.js";

// `PerpsError` of `perps/program/src/error.rs:34-71`, each `ProgramError::Custom` code with the label the program
// publishes for it. SDK data (ARCHITECTURE.md 5.2).
export const PERPS_ERRORS: readonly IdlErrorEntry[] = [
  { code: 0, name: "InstructionDecodeFailed", msg: "instruction_decode_failed" },
  { code: 1, name: "AccountMissing", msg: "account_missing" },
  { code: 2, name: "SignerMissing", msg: "signer_missing" },
  { code: 3, name: "AccountNotWritable", msg: "account_not_writable" },
  { code: 4, name: "AccountOwnerMismatch", msg: "account_owner_mismatch" },
  { code: 5, name: "AccountDataInvalid", msg: "account_data_invalid" },
  { code: 6, name: "DiscriminatorMismatch", msg: "discriminator_mismatch" },
  { code: 7, name: "AlreadyInitialized", msg: "already_initialized" },
  { code: 8, name: "PdaMismatch", msg: "pda_mismatch" },
  { code: 9, name: "SystemProgramMismatch", msg: "system_program_mismatch" },
  { code: 10, name: "TokenProgramMismatch", msg: "token_program_mismatch" },
  { code: 11, name: "CpiFailed", msg: "cpi_failed" },
  { code: 12, name: "ClockInvalid", msg: "clock_invalid" },
  { code: 13, name: "MathOverflow", msg: "math_overflow" },
  { code: 14, name: "SameAccount", msg: "same_account" },
  { code: 20, name: "AdminMismatch", msg: "admin_mismatch" },
  { code: 21, name: "OperatorMismatch", msg: "operator_mismatch" },
  { code: 22, name: "OwnerMismatch", msg: "owner_mismatch" },
  { code: 23, name: "ExchangeMismatch", msg: "exchange_mismatch" },
  { code: 24, name: "MintInvalid", msg: "mint_invalid" },
  { code: 25, name: "VaultInvalid", msg: "vault_invalid" },
  { code: 26, name: "ConfigInvalid", msg: "config_invalid" },
  { code: 27, name: "Paused", msg: "paused" },
  { code: 40, name: "ZeroAmount", msg: "zero_amount" },
  { code: 41, name: "InsufficientBalance", msg: "insufficient_balance" },
  { code: 42, name: "WithdrawSeqMismatch", msg: "withdraw_seq_mismatch" },
  { code: 43, name: "NoWithdrawRequest", msg: "no_withdraw_request" },
  { code: 44, name: "WithdrawNotReady", msg: "withdraw_not_ready" },
  { code: 60, name: "SettleSeqMismatch", msg: "settle_seq_mismatch" },
  { code: 61, name: "SettleNotZeroSum", msg: "settle_not_zero_sum" },
  { code: 62, name: "SettleAccountCount", msg: "settle_account_count" },
  { code: 63, name: "SettleEmpty", msg: "settle_empty" },
  { code: 64, name: "SettleAccountOrder", msg: "settle_account_order" },
  { code: 70, name: "AgentInvalid", msg: "agent_invalid" },
  { code: 71, name: "AgentExpiryInvalid", msg: "agent_expiry_invalid" },
  { code: 72, name: "AgentRegistryFull", msg: "agent_registry_full" },
];

/** The program maps a failed CPI onto its own `CpiFailed` (`perps/program/src/processor.rs:192-206`), so a code its instruction fails with is its own. */
export function perpsProgramErrorTable(): ProgramErrorTable {
  return programErrorTable(PERPS_ERRORS, { decodesWithLogs: true });
}

const UPSTREAM = "perps";
const REASON_LIMIT = 240;

// The engine refuses with 422 and a stable label (`perps/crates/engine/src/error.rs:6-79`); its API adds `unauthorized`
// 401, `bad_request` 400, `not_found` 404, `busy` 503 for a connection past its cap, and for a withdrawal `chain_rejected` 409 and `chain_unknown` 502
// (`perps/crates/server/src/api.rs`, `impl IntoResponse for ApiFailure`). The label
// crosses verbatim as `detail.serverCode`; the kind is its remedy.

/**
 * The maker's last look refused an order taking a quote: its price for the size has moved against the quoted one, or it
 * has stopped quoting. The quote stays refused until it expires; a new one states the price the maker stands behind now.
 */
export const LAST_LOOK = "last_look";
/** An order named a quote the engine no longer holds: it expired before the order arrived, or a newer request replaced it. */
export const UNKNOWN_RFQ = "unknown_rfq";
/** The maker quotes no price for the size: its standing quote lapsed, or no tier covers the size. */
export const NO_QUOTE = "no_quote";
/** A batch's check refused: the account no longer holds the position, or the market its lot or mark, it was built for. */
export const POSITION_CHANGED = "position_changed";
export const MARKET_CHANGED = "market_changed";

/** The maker has no price for the size, or cannot take more risk on the side: a smaller size may fill. */
const NO_LIQUIDITY: ReadonlySet<string> = new Set([NO_QUOTE, "maker_capacity"]);
/**
 * Nothing about the request is wrong: the engine is halted, a market's price is stale, a deposit has not reached it
 * yet, or it holds as many resting orders, unexpired order nonces or requests for quote, every account's together, or
 * as many accounts, as it takes.
 */
const PASSES_LATER: ReadonlySet<string> = new Set(["halted", "stale_mark", "not_settled", "orders_full", "nonces_full", "rfqs_full", "accounts_full"]);

export function perpsRefusalKind(status: number, label: string | undefined): ReadErrorKind {
  if (label !== undefined && NO_LIQUIDITY.has(label)) return "insufficient-liquidity";
  if (status >= 500 || status === 429 || (label !== undefined && PASSES_LATER.has(label))) return "unavailable";
  return "rejected";
}

export function perpsFailure(kind: ReadErrorKind, detail: Omit<ReadErrorDetail, "upstream">, summary: string): ReadError {
  return new ReadError(kind, { upstream: UPSTREAM, ...detail }, `perps: ${summary}`);
}

export function notConfigured(what: string): ReadError {
  return perpsFailure("unavailable", { reason: "not-configured" }, what);
}

export function invalid(field: string, detail: string): ReadError {
  return perpsFailure("invalid-argument", { reason: field }, `${field} ${detail}`);
}

export function refusal(reason: string, message: string): ReadError {
  return perpsFailure("rejected", { reason }, message);
}

export function malformed(route: string, field: string, expectation: string): ReadError {
  return perpsFailure("malformed-response", { reason: `${field}: ${expectation}` }, `${route}: ${field} ${expectation}`);
}

/** `cause` is what the engine names beneath its label, where it names one: `accounts_full` under an account read's `unknown_account`. */
export function perpsStatusFailure(route: string, status: number, label: string | undefined, message: string | undefined, cause?: string): ReadError {
  const reason = message === undefined || message.length === 0 ? `HTTP ${String(status)}` : message.slice(0, REASON_LIMIT);
  const detail = { status, reason, ...(label === undefined ? {} : { serverCode: label }), ...(cause === undefined ? {} : { serverDiagnostic: cause }) };
  return perpsFailure(perpsRefusalKind(status, label), detail, `${route} → HTTP ${String(status)}${label === undefined ? "" : ` (${label})`}`);
}

/**
 * A withdrawal the engine did not answer with a txid. A 4xx says nothing happened: its own refusal before it co-signs,
 * or `chain_rejected`, the chain's refusal of the co-signed transaction. Its 502 `chain_unknown` is a transaction sent
 * whose outcome it lost, or one led by a nonce advance that failed in a block a rollback could undo, and any other answer, a timeout or none says as little, so each leaves the outcome unknown.
 */
export function perpsWithdrawFailure(status: number | null, label: string | undefined, why: string): TransactionError {
  // Only the engine's own word says nothing was sent: a 4xx with no label is an intermediary's.
  const declined = status !== null && status >= 400 && status < 500 && label !== undefined;
  const message = `perps v1/withdraw: ${why}`;
  const detail: TransactionErrorDetail = { message, outcome: declined ? "not-broadcast" : "unknown", ...(label === undefined ? {} : { serverCode: label }) };
  return new TransactionError(declined ? "unknown" : "confirm-timeout", detail, message);
}
