import { bytesEqual, bytesToHex } from "./bytes.js";
import type { ChainContext } from "./context.js";
import { durableNonceAccount, readStoredNonce } from "./nonce.js";
import { decodeProgramError, trimProgramError, type DecodedProgramError, type ProgramErrorTables } from "./program-error.js";
import { RpcError } from "./rpc.js";
import { chainStatusOf, failureReasonOf, parseProcessedTransaction, type ProcessedTransaction, type RuntimeTransaction } from "./wire.js";

export const CONFIRM_POLL_INTERVAL_MS = 2_000;
/** Wall-clock budget, deadline-based (a hidden tab throttles the interval timer). */
export const CONFIRM_BUDGET_MS = 600_000;
/** Cadence once the budget lapses in extended mode: the tx is alive inside its validity window, typically a stalled chain. */
export const DELAYED_POLL_INTERVAL_MS = 30_000;
/** Ceiling on extended mode, for the states that never answer (indexer outage, unresolvable anchor, frozen node). */
export const EXTENDED_BUDGET_MS = 30 * 60_000;
/** Mirror of the node's `DEFAULT_SIGNATURE_VALIDITY_BLOCKS`. */
export const SIGNATURE_VALIDITY_BLOCKS = 150;
/** Slack before declaring expiry: a false verdict invites a duplicate submit. */
export const EXPIRY_MARGIN_BLOCKS = 10;
/** Minimum spacing between expiry evaluations; wall-clock, not lap-counted. */
export const EXPIRY_CHECK_INTERVAL_MS = 20_000;
/** Consecutive past-window checks before the verdict throws. */
export const EXPIRY_CONFIRMATIONS = 2;
/** Poll lap from which the signature-keyed REST fallback joins each no-record lap (arch-indexer #149). */
export const SIGNATURE_FALLBACK_AFTER_ATTEMPTS = 3;

/** The validator processed the transaction and rejected it: executed, not retry-safe. */
export class OnChainFailureError extends Error {
  override readonly name = "OnChainFailureError";
  readonly logs: readonly string[] | undefined;
  readonly programError: DecodedProgramError | undefined;

  constructor(message: string, logs?: readonly string[], programError?: DecodedProgramError) {
    super(message);
    this.logs = logs;
    this.programError = programError;
  }
}

/** The chain can no longer take the transaction and holds no record of it: its blockhash window passed, or its nonce advanced. Terminal and retry-safe. */
export class TransactionExpiredError extends Error {
  override readonly name = "TransactionExpiredError";
  readonly txid: string;

  constructor(txid: string, bound: "blockhash" | "nonce" = "blockhash") {
    super(
      bound === "blockhash"
        ? `Transaction ${txid} expired before confirmation: the chain moved past its ${String(SIGNATURE_VALIDITY_BLOCKS)}-block validity window with no record of it.`
        : `Transaction ${txid} expired before confirmation: its nonce advanced with no record of it.`,
    );
    this.txid = txid;
  }
}

export interface ConfirmOptions {
  /** The submitted transaction: arms the expiry verdict (its blockhash or its nonce), the signature-keyed fallback (its first signature) and program-error decoding. */
  readonly transaction?: RuntimeTransaction;
  /** Fired once if the budget lapses with the tx still inside its validity window; with `transaction`, switches the poll to extended mode. */
  readonly onDelayed?: () => void;
}

/** Resolves when the transaction is `processed`; rejects with OnChainFailureError, TransactionExpiredError or the exhaustion Error. */
export async function waitForConfirmation(context: ChainContext, txid: string, options: ConfirmOptions = {}): Promise<void> {
  const { transaction, onDelayed } = options;
  const { clock, sleep, programErrors, verboseProgramErrors } = context;
  let lastTransportError: unknown = null;
  let pastWindowChecks = 0;
  let attempt = 0;
  let pollIntervalMs = CONFIRM_POLL_INTERVAL_MS;
  let delayed = false;
  const deadlineAt = clock() + CONFIRM_BUDGET_MS;
  const extendedDeadlineAt = deadlineAt + EXTENDED_BUDGET_MS;
  let nextExpiryCheckAt = clock() + EXPIRY_CHECK_INTERVAL_MS;
  const nonceAccount = transaction === undefined ? null : durableNonceAccount(transaction.message);
  const expiry =
    transaction === undefined
      ? null
      : nonceAccount === null
        ? createExpiryTracker(expiryDepsOf(context), txid, transaction.message.recent_blockhash)
        : createNonceExpiryTracker(nonceExpiryDepsOf(context, nonceAccount), txid, transaction.message.recent_blockhash);
  const firstSignature = transaction?.signatures[0];
  const firstSignatureHex = firstSignature === undefined ? undefined : bytesToHex(firstSignature);
  // A REST miss or failure is "no record"; the fallback cannot fail the poll.
  const probe = async (hex: string): Promise<unknown> => {
    try {
      return await context.rest.get(`/transactions/${hex}`);
    } catch {
      return null;
    }
  };
  // Extended mode needs the tracker to rule out expiry and the hook so the caller can show the delayed state.
  const extendable = expiry !== null && onDelayed !== undefined;

  for (;;) {
    if (clock() >= deadlineAt) {
      if (!extendable || clock() >= extendedDeadlineAt) break;
      if (!delayed) {
        delayed = true;
        pollIntervalMs = DELAYED_POLL_INTERVAL_MS;
        try {
          onDelayed();
        } catch {
          // A hook failure does not end the poll.
        }
      }
    }
    attempt += 1;
    await sleep(pollIntervalMs);

    // The expiry verdict may only fire from a lap whose probe found no record.
    let chainHasNoRecord = false;
    let result: ProcessedTransaction | null = null;
    try {
      const raw = await context.rpc.callWithArg("get_processed_transaction", txid);
      result = raw == null ? null : parseProcessedTransaction(raw);
      lastTransportError = null;
    } catch (error) {
      if (classifyProbeFailure(error) === "transport") {
        lastTransportError = error;
        continue;
      }
      // The stack answered, so exhaustion reports a confirm timeout, not "Indexer unreachable".
      lastTransportError = null;
      chainHasNoRecord = true;
    }

    if (!chainHasNoRecord) {
      const status = chainStatusOf(result);
      if (status === "processed") return;
      if (status === "failed") throwOnChainFailure(txid, result, programErrors, verboseProgramErrors);
      chainHasNoRecord = status === "pending";
      if (!chainHasNoRecord) pastWindowChecks = 0;
    }

    if (chainHasNoRecord) {
      const outcome = await signatureFallbackLap({ txid, firstSignatureHex, attempt, probe, transaction, programErrors, verboseProgramErrors });
      if (outcome === "processed") return;
      // A mis-keyed row proves the chain knows the tx, so it is not expiry evidence.
      if (outcome === "known") {
        chainHasNoRecord = false;
        pastWindowChecks = 0;
      }
    }

    if (chainHasNoRecord && expiry !== null && clock() >= nextExpiryCheckAt) {
      nextExpiryCheckAt = clock() + EXPIRY_CHECK_INTERVAL_MS;
      pastWindowChecks = (await expiry.isPastValidityWindow()) ? pastWindowChecks + 1 : 0;
      if (pastWindowChecks >= EXPIRY_CONFIRMATIONS) throw new TransactionExpiredError(txid, nonceAccount === null ? "blockhash" : "nonce");
    }
  }

  throwPollExhausted(txid, attempt, lastTransportError, delayed ? CONFIRM_BUDGET_MS + EXTENDED_BUDGET_MS : CONFIRM_BUDGET_MS);
}

function expiryDepsOf(context: ChainContext): ExpiryTrackerDeps {
  return {
    fetchBlockByHash: (blockhashHex) => context.rest.get(`/blocks/${encodeURIComponent(blockhashHex)}`),
    nodeBlockCount: () => context.node.call("get_block_count", null),
    // The node takes the txid as a bare string, unlike the indexer RPC's positional array.
    nodeTransaction: (txid) => context.node.call("get_processed_transaction", txid),
  };
}

function nonceExpiryDepsOf(context: ChainContext, nonceAccount: Uint8Array): NonceExpiryTrackerDeps {
  return {
    storedNonce: () => readStoredNonce(context, nonceAccount),
    nodeTransaction: (txid) => context.node.call("get_processed_transaction", txid),
  };
}

export type ProbeFailureLane = "pending-miss" | "forward-miss" | "transport";

/** A relayed validator 404 and the indexer's -32602 DB-miss forward are both authoritative "no record"; everything else is transport. */
export function classifyProbeFailure(error: unknown): ProbeFailureLane {
  if (error instanceof RpcError && error.code === 404) return "pending-miss";
  if (error instanceof RpcError && error.code === -32602) return "forward-miss";
  return "transport";
}

export type SignatureRecordVerdict = "processed" | "failed" | "unknown";

/** Verdict from the REST `/transactions/{id}` `status` serde: only an explicit Processed/Failed settles the poll. */
export function classifySignatureRecord(status: unknown): SignatureRecordVerdict {
  const text = (typeof status === "string" ? status : JSON.stringify(status ?? "")).toLowerCase();
  if (text.includes("fail") || text.includes("rolled")) return "failed";
  if (typeof status === "string" && text === "processed") return "processed";
  return "unknown";
}

export function signatureRecordFailureReason(status: unknown): string {
  if (status !== null && typeof status === "object" && "Failed" in status) {
    const reason: unknown = status.Failed;
    if (typeof reason === "string" && reason.length > 0) return reason;
  }
  return "Transaction failed on chain";
}

export type FallbackOutcome = "processed" | "known" | "no-record";

export interface FallbackLapInput {
  readonly txid: string;
  readonly firstSignatureHex: string | undefined;
  readonly attempt: number;
  /** REST `/transactions/{firstSignatureHex}`; resolves `null` on any miss or failure. */
  readonly probe: (firstSignatureHex: string) => Promise<unknown>;
  readonly transaction: RuntimeTransaction | undefined;
  readonly programErrors: ProgramErrorTables;
  readonly verboseProgramErrors: boolean;
}

function stringEntries(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
}

/** One fallback lap on a no-record answer; a Failed record throws OnChainFailureError. */
export async function signatureFallbackLap(input: FallbackLapInput): Promise<FallbackOutcome> {
  const { firstSignatureHex, attempt, transaction, programErrors, verboseProgramErrors } = input;
  if (firstSignatureHex === undefined || attempt < SIGNATURE_FALLBACK_AFTER_ATTEMPTS) return "no-record";
  const record = await input.probe(firstSignatureHex);
  // Only a body that asserts a status counts as a hit: a junk 200 (proxy error JSON) must not suppress the expiry verdict.
  if (typeof record !== "object" || record === null || !("status" in record) || record.status === undefined) return "no-record";
  const verdict = classifySignatureRecord(record.status);
  if (verdict === "unknown") return "known";
  if (verdict === "processed") return "processed";

  const baseReason = signatureRecordFailureReason(record.status);
  const logs = stringEntries("logs" in record ? record.logs : undefined);
  const decoded =
    transaction === undefined
      ? null
      : decodeProgramError(
          {
            runtime_transaction: transaction,
            status: { type: "failed", message: baseReason },
            bitcoin_txid: null,
            logs: logs ?? [],
            rollback_status: { type: "notRolledback" },
          },
          programErrors,
        );
  const reason = decoded === null ? baseReason : `${baseReason} (${decoded.name})`;
  throw new OnChainFailureError(reason, logs, trimProgramError(decoded, verboseProgramErrors));
}

/** The bare status often carries only the code (`custom program error: 0x4`); the decoded name makes the reason self-describing. */
export function throwOnChainFailure(_txid: string, result: ProcessedTransaction | null, programErrors: ProgramErrorTables, verboseProgramErrors: boolean): never {
  const baseReason = failureReasonOf(result);
  const decoded = decodeProgramError(result, programErrors);
  const reason = baseReason !== null && decoded !== null ? `${baseReason} (${decoded.name})` : baseReason;
  throw new OnChainFailureError(reason ?? "Transaction failed on chain", result?.logs, trimProgramError(decoded, verboseProgramErrors));
}

/** Sustained unreachability keeps the "Indexer unreachable" phrase, an all-miss window the "not confirmed in" phrase. */
export function throwPollExhausted(txid: string, _attempt: number, lastTransportError: unknown, totalWaitMs: number): never {
  const transportMessage = lastTransportError instanceof Error ? lastTransportError.message : String(lastTransportError);
  if (lastTransportError) throw new Error(`Indexer unreachable for ${txid}: ${transportMessage}`);
  throw new Error(`Transaction ${txid} not confirmed in ${String(Math.round(totalWaitMs / 1000))}s`);
}

export interface ExpiryTrackerDeps {
  /** REST `/blocks/{hash}`; the record's `height` anchors the window. */
  readonly fetchBlockByHash: (blockhashHex: string) => Promise<unknown>;
  readonly nodeBlockCount: () => Promise<unknown>;
  /** Node `get_processed_transaction` with the bare txid; a 404 RpcError proves eviction. */
  readonly nodeTransaction: (txid: string) => Promise<unknown>;
}

export interface ExpiryTracker {
  /** Checks that reached no conclusion (anchor not servable, node failure, non-numeric height). */
  readonly deferrals: number;
  isPastValidityWindow(): Promise<boolean>;
}

function finiteNumber(value: unknown, what: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new TypeError(`Expected a numeric ${what}, got ${JSON.stringify(value)}`);
}

/**
 * A tip past the validity window plus the same node's not-found proves eviction: the node's block count and its processed-tx
 * store advance together. Any failure defers rather than deciding.
 */
export function createExpiryTracker(deps: ExpiryTrackerDeps, txid: string, recentBlockhash: Uint8Array): ExpiryTracker {
  const blockhashHex = bytesToHex(recentBlockhash);
  let anchorHeight: number | null = null;
  let deferrals = 0;
  return {
    get deferrals() {
      return deferrals;
    },
    async isPastValidityWindow(): Promise<boolean> {
      try {
        if (anchorHeight === null) {
          const block: unknown = await deps.fetchBlockByHash(blockhashHex);
          anchorHeight = finiteNumber(typeof block === "object" && block !== null && "height" in block ? block.height : undefined, "anchor height");
        }
        const tip = finiteNumber(await deps.nodeBlockCount(), "block count");
        if (tip <= anchorHeight + SIGNATURE_VALIDITY_BLOCKS + EXPIRY_MARGIN_BLOCKS) return false;
        try {
          // Any answer, even a still-queued record, means the node knows the tx; only its explicit not-found proves eviction.
          await deps.nodeTransaction(txid);
          return false;
        } catch (error) {
          if (error instanceof RpcError && error.code === 404) return true;
          throw error;
        }
      } catch {
        deferrals += 1;
        return false;
      }
    },
  };
}

export interface NonceExpiryTrackerDeps {
  /** The nonce the transaction's nonce account stores on the node; `null` once it is no nonce account. */
  readonly storedNonce: () => Promise<Uint8Array | null>;
  /** Node `get_processed_transaction` with the bare txid; a 404 RpcError proves the node never executed it. */
  readonly nodeTransaction: (txid: string) => Promise<unknown>;
}

/**
 * A durable-nonce transaction has no window to outlive: it can land until its nonce advances. A stored nonce other than
 * its own, read ahead of the node's not-found, proves it never will: the block that advanced the nonce is in the node's
 * store, and a nonce never returns to an earlier value. Any failure defers rather than deciding.
 */
export function createNonceExpiryTracker(deps: NonceExpiryTrackerDeps, txid: string, nonce: Uint8Array): ExpiryTracker {
  let deferrals = 0;
  return {
    get deferrals() {
      return deferrals;
    },
    async isPastValidityWindow(): Promise<boolean> {
      try {
        const stored = await deps.storedNonce();
        if (stored !== null && bytesEqual(stored, nonce)) return false;
        try {
          await deps.nodeTransaction(txid);
          return false;
        } catch (error) {
          if (error instanceof RpcError && error.code === 404) return true;
          throw error;
        }
      } catch {
        deferrals += 1;
        return false;
      }
    },
  };
}
