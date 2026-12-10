/** Diagnostic only: the web may log it and never branches on it (trading contract §7.1). */
export type UpstreamName = "analytics" | "indexer-rpc" | "indexer-rest" | "validator-rpc" | "propamm" | "price" | "vault-manager" | "deposit" | "mempool" | "rewards" | "wallet-hub" | "points" | "ausd-bridge" | "evm-rpc" | "solana-rpc" | "faucet" | "perps";

export type ReadErrorKind =
  /** The SDK refused to send the request; `detail.reason` names the argument. */
  | "invalid-argument"
  /** The caller's signal aborted the read. */
  | "aborted"
  /** No HTTP response: offline, DNS, TLS, connection reset. */
  | "network"
  /** The upstream or its proxy answered but cannot serve right now (5xx, 429); retry on the next tick. */
  | "unavailable"
  /** The upstream refused the request itself (other 4xx). */
  | "rejected"
  /** A 2xx body that is not the contract the SDK parses. */
  | "malformed-response"
  /** The venue cannot fill this size; reduce the amount or change routing. */
  | "insufficient-liquidity";

export interface ReadErrorDetail {
  readonly upstream: UpstreamName;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  /** Free text the web may log and never branches on: the refused field for `invalid-argument`, the upstream's words otherwise. */
  readonly reason?: string;
  /** A venue server's stable refusal code, verbatim, for telemetry and copy tables. */
  readonly serverCode?: string;
  /** The cause a server names beneath `serverCode`, verbatim, where it names one (btc-wrapper's `diagnostic.code`, the perps engine's `cause`). */
  readonly serverDiagnostic?: string;
  /**
   * Set on a failure before anything was sent: `nonce` at a signed request's nonce, before anything was signed, where a
   * refusal is the ring's, not the signed route's; `markets` at the market list a perps press reads before its exchange.
   */
  readonly step?: "nonce" | "markets";
}

/** The normalized failure of an SDK read. The web switches on `kind` and reads `detail`; it never inspects the class (ARCHITECTURE.md 8.5). */
export class ReadError extends Error {
  override readonly name = "ReadError";
  readonly kind: ReadErrorKind;
  readonly detail: ReadErrorDetail;

  constructor(kind: ReadErrorKind, detail: ReadErrorDetail, message: string) {
    super(message);
    this.kind = kind;
    this.detail = Object.freeze({ ...detail });
  }
}

export function isReadError(value: unknown): value is ReadError {
  return value instanceof ReadError;
}

/** A leg whose failure becomes the caller's `absent` value; the caller's own abort still ends the read. */
export async function degradable<T>(read: Promise<T>, absent: T): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (isReadError(error) && error.kind === "aborted") throw error;
    return absent;
  }
}
