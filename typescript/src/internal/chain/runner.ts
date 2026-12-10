import { InvalidArgumentError } from "../domain/errors.js";
import type { PreparedTransaction } from "./compile.js";
import { OnChainFailureError, TransactionExpiredError, waitForConfirmation } from "./confirm.js";
import type { ChainContext } from "./context.js";
import { markNonceSpent } from "./nonce.js";
import { requiredSignerSlot, signMessage, withSignature, type TransactionSigner } from "./signing.js";
import { forgetSharedReads } from "./shared-read.js";
import { submitTransaction } from "./submit.js";
import type { TelemetryAttributes, TransactionEvent } from "./telemetry.js";
import { TransactionError, classifyTransactionError } from "./transaction-error.js";

/** The runner's phases; `status` carries the canonical phase strings (ARCHITECTURE.md 5.4). */
export type TransactionPhase =
  | { readonly phase: "awaiting_wallet"; readonly status: "Requesting signature..." }
  | { readonly phase: "submitting"; readonly status: "Submitting transaction..." }
  | { readonly phase: "submitted"; readonly txid: string }
  | { readonly phase: "delayed"; readonly txid: string }
  | { readonly phase: "confirmed"; readonly txid: string };

/** A required signer other than the fee payer: the key compiled into `account_keys` and what signs for it. */
export interface AdditionalSigner {
  readonly pubkey: Uint8Array;
  readonly signer: TransactionSigner;
}

export interface RunOptions {
  readonly onPhase?: (phase: TransactionPhase) => void;
  /** Epoch ms after which the prepared transaction must not be submitted (an enforced quote expiry); checked on both sides of the wallet prompt. */
  readonly submitDeadline?: number;
  /** An alternative submitter for a signed transaction (a venue's review-and-broadcast endpoint). Defaults to `submitTransaction`. */
  readonly submit?: (context: ChainContext, prepared: PreparedTransaction) => Promise<string>;
  /** Signers for the required signers beyond the fee payer, in any order; each signs after the wallet returns and is placed at its own slot. */
  readonly additionalSigners?: readonly AdditionalSigner[];
  /** Correlates this run's telemetry; minted when absent. A multi-leg flow passes one id to every leg. */
  readonly traceId?: string;
  /** Stamped on every telemetry event of this run. */
  readonly telemetryAttributes?: TelemetryAttributes;
}

export interface ConfirmedTransaction {
  readonly txid: string;
}

/** Thrown instead of submitting when `submitDeadline` passed; nothing was sent, terminal and retry-safe. */
export class QuoteExpiredBeforeSubmitError extends Error {
  override readonly name = "QuoteExpiredBeforeSubmitError";

  constructor(label: string, when: string) {
    super(`${label} not submitted: the signed quote expired ${when}. Nothing was sent — refresh the quote and try again.`);
  }
}

type EventBody<E> = E extends TransactionEvent ? Omit<E, "traceId" | "at" | "attributes"> : never;

/** The validator's wording for a transaction that failed while it ran (`runtime/src/transaction.rs:44`). */
const INSTRUCTION_FAILED = /error processing instruction \d+/i;

/** sign → deadline → submit → confirm. Every failure rejects with a `TransactionError`. */
export async function runTransaction(context: ChainContext, prepared: PreparedTransaction, signer: TransactionSigner, options: RunOptions = {}): Promise<ConfirmedTransaction> {
  const { onPhase, submitDeadline, submit = submitTransaction, additionalSigners = [], telemetryAttributes } = options;
  const traceId = options.traceId ?? mintTraceId();
  const { message } = prepared.transaction;
  let lastPhase: TransactionPhase["phase"] | undefined;
  let txid: string | undefined;

  const emit = (body: EventBody<TransactionEvent>): void => {
    const header = telemetryAttributes === undefined ? { traceId, at: context.clock() } : { traceId, at: context.clock(), attributes: telemetryAttributes };
    try {
      context.telemetry.emit({ ...header, ...body });
    } catch {
      // A sink failure does not affect the transaction.
    }
  };
  const report = (phase: TransactionPhase): void => {
    lastPhase = phase.phase;
    try {
      onPhase?.(phase);
    } catch {
      // A hook failure does not affect the transaction.
    }
  };
  const assertSubmitDeadline = (when: string): void => {
    if (submitDeadline !== undefined && context.clock() >= submitDeadline) throw new QuoteExpiredBeforeSubmitError("Transaction", when);
  };

  try {
    emit({ event: "tx_started" });
    const cosigners = cosignersBySlot(prepared, additionalSigners);
    assertSubmitDeadline("before the wallet prompt opened");
    report({ phase: "awaiting_wallet", status: "Requesting signature..." });
    emit({ event: "tx_signature_requested" });
    const signature = await signMessage(message, signer);
    // The wallet prompt is unbounded; a tx accepted past its deadline is evicted before execution.
    assertSubmitDeadline("while the wallet prompt was open");
    let signed = withSignature(prepared, prepared.feePayer, signature);
    for (const cosigner of cosigners) signed = withSignature(signed, cosigner.pubkey, await signMessage(message, cosigner.signer));
    report({ phase: "submitting", status: "Submitting transaction..." });
    forgetSharedReads(context);
    const submitted = await submit(context, signed);
    txid = submitted;
    report({ phase: "submitted", txid: submitted });
    emit({ event: "tx_submitted", txid: submitted });
    try {
      await waitForConfirmation(context, submitted, {
        transaction: signed.transaction,
        onDelayed: () => {
          report({ phase: "delayed", txid: submitted });
          emit({ event: "tx_delayed", txid: submitted });
        },
      });
    } catch (error) {
      // Only a failure inside an instruction ran: one refused ahead of them (the nonce check, the fee) left the nonce standing.
      if (error instanceof OnChainFailureError && INSTRUCTION_FAILED.test(error.message)) markNonceSpent(context, message);
      throw error;
    } finally {
      forgetSharedReads(context);
    }
    markNonceSpent(context, message);
    report({ phase: "confirmed", txid: submitted });
    emit({ event: "tx_confirmed", txid: submitted });
    return { txid: submitted };
  } catch (error) {
    const failure = txid === undefined ? classifyTransactionError(error) : postSubmitFailure(error, txid);
    emit({
      event: "tx_failed",
      kind: failure.kind,
      detail: failure.detail,
      ...(lastPhase === undefined ? {} : { phase: lastPhase }),
      ...(failure.detail.txid === undefined ? {} : { txid: failure.detail.txid }),
    });
    throw failure;
  }
}

/** Only a failed record or the proved expiry settles a submitted transaction; any other failure may still land, so a retry could execute twice. */
function postSubmitFailure(error: unknown, txid: string): TransactionError {
  const classified = classifyTransactionError(error);
  const chainAnswered = error instanceof OnChainFailureError || error instanceof TransactionExpiredError;
  const detail = chainAnswered ? { ...classified.detail, txid } : { ...classified.detail, txid, outcome: "unknown" as const };
  return new TransactionError(classified.kind, detail, classified.message, { cause: classified.cause });
}

/** Resolves every additional signer to its slot before the wallet opens, ordered so sequential placement never skips a slot. */
function cosignersBySlot(prepared: PreparedTransaction, signers: readonly AdditionalSigner[]): readonly AdditionalSigner[] {
  const { message } = prepared.transaction;
  const taken = new Set([requiredSignerSlot(message, prepared.feePayer)]);
  return signers
    .map((cosigner) => {
      const slot = requiredSignerSlot(message, cosigner.pubkey);
      if (slot === -1) throw new InvalidArgumentError("Additional signer is not a required signer of this transaction");
      if (taken.has(slot)) throw new InvalidArgumentError(`Two signers for signature slot ${String(slot)}`);
      taken.add(slot);
      return { slot, cosigner };
    })
    .sort((a, b) => a.slot - b.slot)
    .map(({ cosigner }) => cosigner);
}

/** 32 hex characters from `Math.random`: a correlation key, not a secret. */
function mintTraceId(): string {
  let id = "";
  for (let i = 0; i < 32; i += 1) id += Math.floor(Math.random() * 16).toString(16);
  return id;
}
