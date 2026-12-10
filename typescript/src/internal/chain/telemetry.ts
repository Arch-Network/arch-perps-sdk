import type { TransactionPhase } from "./runner.js";
import type { TransactionErrorDetail, TransactionErrorKind } from "./transaction-error.js";

export type TelemetryValue = string | number | boolean | null;

/** Dimensions a flow stamps on every event of one run (a flow name, a venue label, a program id); JSON scalars only. */
export type TelemetryAttributes = Readonly<Record<string, TelemetryValue>>;

interface EventBase {
  /** Correlates every event of one run; a multi-leg flow passes one id to every leg. */
  readonly traceId: string;
  /** Epoch milliseconds from the context clock. */
  readonly at: number;
  readonly attributes?: TelemetryAttributes;
}

/** The runner's lifecycle (ARCHITECTURE.md 7.6): one event per phase transition plus the two terminals. */
export type TransactionEvent =
  | (EventBase & { readonly event: "tx_started" })
  | (EventBase & { readonly event: "tx_signature_requested" })
  | (EventBase & { readonly event: "tx_submitted"; readonly txid: string })
  | (EventBase & { readonly event: "tx_delayed"; readonly txid: string })
  | (EventBase & { readonly event: "tx_confirmed"; readonly txid: string })
  | (EventBase & {
      readonly event: "tx_failed";
      readonly kind: TransactionErrorKind;
      /** The rejected `TransactionError`'s `detail`, so an alert built from this one event can name the refusal. */
      readonly detail: TransactionErrorDetail;
      /** The last phase reported before the failure; absent when it failed before the wallet prompt. */
      readonly phase?: TransactionPhase["phase"];
      readonly txid?: string;
    });

/** The platform's destination for SDK telemetry (ARCHITECTURE.md 5.2, 9.5). `emit` is fire-and-forget: a throw never reaches the transaction. */
export interface TelemetrySink {
  emit(event: TransactionEvent): void;
}

export const NO_TELEMETRY: TelemetrySink = { emit: () => undefined };
