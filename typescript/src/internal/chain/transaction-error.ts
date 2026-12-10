/** The closed set the web switches on (ARCHITECTURE.md 8.5). */
export type TransactionErrorKind =
  | "rejected"
  | "wallet-disconnected"
  | "account-not-ready"
  | "quote-expired"
  | "quote-unfillable"
  | "stale-blockhash"
  | "slippage"
  | "market-at-capacity"
  | "insufficient-fee"
  | "expired"
  | "confirm-timeout"
  | "network"
  | "unknown";

export interface TransactionErrorDetail {
  /** The underlying message with the node's `post_processing: failed to process transaction:` prefix removed; `""` when there is none. */
  readonly message: string;
  readonly logs?: readonly string[];
  readonly programError?: { readonly name: string; readonly message?: string; readonly code?: number };
  readonly txid?: string;
  /**
   * `not-broadcast`: nothing reached the chain, so a retry is safe. `unknown`: it may have been broadcast or may still land —
   * a lost send, or a failure after submission other than a failed record or the proved expiry.
   */
  readonly outcome?: "not-broadcast" | "unknown";
  /** The venue server's stable machine-readable refusal code, verbatim (ARCHITECTURE.md 10.5). */
  readonly serverCode?: string;
  /** The cause a server names beneath `serverCode`, verbatim, where it names one (btc-wrapper's `diagnostic.code`). */
  readonly serverDiagnostic?: string;
  /** The position a liquidity `open` would have created, base58: whether it exists tells whether the open landed. */
  readonly position?: string;
  /** The order a limit-order `create` would have opened, base58: whether `sdk.orders.list` names it tells whether the create landed. */
  readonly order?: string;
  /**
   * The perps withdrawal that landed before the supply meant to follow it failed, its txid. Every other field then
   * describes the supply: where its `outcome` is `unknown` the amount may have reached Main, and otherwise it is in the
   * owner's token account. Either way it has left the perps account, and a repeat withdraws again.
   */
  readonly withdrawal?: string;
}

/** The normalized failure of a transaction flow. The web switches on `kind` and reads `detail`; it never inspects the class (ARCHITECTURE.md 8.5). */
export class TransactionError extends Error {
  override readonly name = "TransactionError";
  readonly kind: TransactionErrorKind;
  readonly detail: TransactionErrorDetail;

  constructor(kind: TransactionErrorKind, detail: TransactionErrorDetail, message?: string, options?: { cause?: unknown }) {
    super(message ?? detail.message, options);
    this.kind = kind;
    this.detail = Object.freeze({ ...detail });
  }
}

export function isTransactionError(value: unknown): value is TransactionError {
  return value instanceof TransactionError;
}

/** The validator's fee-payer rejection (`check_fee_payer`), verbatim; the transport re-sends on it and the classifier keys on it. */
export const FEE_PAYER_REJECTED = "fee payer must be";

type Rule = readonly [TransactionErrorKind, readonly string[]];

// Matched against the message alone, in this order. Rejection phrases are LaserEyes' -32000 conversions plus
// UniSat's own wording; "did not return a signature" is a wallet resolving `signMessage` empty. Arch Wallet's
// content script throws TypeError `reading 'sendMessage'` (and Chromium's `Extension context invalidated`) when
// the extension is gone at `signMessage`; those are a disconnect, not an unknown. The validator refuses a
// transaction whose nonce another one spent as `Invalid durable nonce: …` (`tpu/src/error.rs:61-62`), at admission
// and in the block alike, and one whose blockhash is past its window as `Recent blockhash is unknown or older than N
// blocks` (`tpu/src/error.rs:55-56`) at admission: nothing ran, and a rebuilt transaction reads a fresh anchor.
const MESSAGE_RULES: readonly Rule[] = [
  ["rejected", ["user rejected", "user cancelled", "user canceled", "user denied", "request was rejected", "rejected by user", "did not return a signature"]],
  ["wallet-disconnected", ["not connected", "wallet is not connected", "reading 'sendmessage'", "extension context invalidated"]],
  ["account-not-ready", [FEE_PAYER_REJECTED]],
  ["stale-blockhash", ["invalid durable nonce", "recent blockhash is unknown or older than"]],
  ["expired", ["expired before confirmation"]],
  ["confirm-timeout", ["not confirmed in"]],
];

// Matched against message + programError + logs: the program names its failure in the logs or the decoded name,
// not in the bare `custom program error: 0xN`. Fee phrases are the validator's two fee-deduction failures; the
// vault program's `SlippageExceeded` (min_shares_out) and `DepositCapExceeded` (max_total_assets) name the same remedies,
// as do the lending program's two caps (`BankAssetCapacityExceeded`, `BankLiabilityCapacityExceeded`).
const HAYSTACK_RULES: readonly Rule[] = [
  ["quote-expired", ["quoteexpired", "quote expired"]],
  ["slippage", ["tokenmaxexceeded", "tokenminsubceeded", "exceeded token max", "did not meet token min", "slippageexceeded"]],
  ["market-at-capacity", ["maxutilisationratereached", "maxutilizationratereached", "depositcapexceeded", "bankassetcapacityexceeded", "bankliabilitycapacityexceeded"]],
  ["insufficient-fee", ["insufficient lamports for fees", "insufficient funds for fee"]],
];

const NETWORK_PATTERNS = ["econnrefused", "failed to fetch"];

const NODE_STAGE_PREFIX = /post_processing: failed to process transaction:\s*/i;

/** Client-side refusals to submit, keyed by `Error.name` so the transaction layer is not imported here. */
const PRE_SUBMIT_ABORTS: Readonly<Record<string, TransactionErrorKind>> = {
  QuoteExpiredBeforeSubmitError: "quote-expired",
};

function prop(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function matchesAny(text: string, patterns: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return patterns.some((pattern) => lower.includes(pattern));
}

function firstMatch(text: string, rules: readonly Rule[]): TransactionErrorKind | undefined {
  return rules.find(([, patterns]) => matchesAny(text, patterns))?.[0];
}

/** Wallet libraries throw `Error`s, plain strings and `{ message, code }` / `{ error }` objects alike. */
function extractMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  const message = prop(error, "message");
  if (typeof message === "string") return message;
  const nested = prop(error, "error");
  return typeof nested === "string" ? nested : "";
}

function logsOf(error: unknown): string[] | undefined {
  const logs = prop(error, "logs");
  return Array.isArray(logs) ? logs.filter((line): line is string => typeof line === "string") : undefined;
}

function programErrorOf(error: unknown): TransactionErrorDetail["programError"] {
  const raw = prop(error, "programError");
  const name = prop(raw, "name");
  if (typeof name !== "string") return undefined;
  const message = prop(raw, "message");
  const code = prop(raw, "code");
  return { name, ...(typeof message === "string" ? { message } : {}), ...(typeof code === "number" ? { code } : {}) };
}

function preClassifiedKind(error: unknown): TransactionErrorKind | undefined {
  // `Object.hasOwn`, not a bare index: an error named `toString` or `constructor` would resolve to Object.prototype.
  if (!(error instanceof Error) || !Object.hasOwn(PRE_SUBMIT_ABORTS, error.name)) return undefined;
  return PRE_SUBMIT_ABORTS[error.name];
}

/** The program logs an error carries, string entries only; `[]` otherwise. */
export function extractLogs(error: unknown): string[] {
  return logsOf(error) ?? [];
}

/** Any thrown value to a `TransactionError`; a `TransactionError` passes through unchanged. */
export function classifyTransactionError(error: unknown): TransactionError {
  if (error instanceof TransactionError) return error;

  const message = extractMessage(error);
  const logs = logsOf(error);
  const programError = programErrorOf(error);
  const txid = prop(error, "txid");
  const haystack = [message, ...(programError ? [programError.name, ...(programError.message ? [programError.message] : [])] : []), ...(logs ?? [])].join("\n");

  const kind =
    preClassifiedKind(error) ??
    firstMatch(message, MESSAGE_RULES) ??
    firstMatch(haystack, HAYSTACK_RULES) ??
    (matchesAny(message, NETWORK_PATTERNS) ? "network" : "unknown");

  const detail: TransactionErrorDetail = {
    message: message.replace(NODE_STAGE_PREFIX, ""),
    ...(logs !== undefined ? { logs } : {}),
    ...(programError !== undefined ? { programError } : {}),
    ...(typeof txid === "string" ? { txid } : {}),
  };
  return new TransactionError(kind, detail, undefined, { cause: error });
}
