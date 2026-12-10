import type { AbortSignalLike, Fetch, ReadOptions, UpstreamOptions } from "../transport/http.js";
import { abortError, httpAnswer, REQUEST_TIMEOUT_MS } from "../transport/http-answer.js";
import { FEE_PAYER_REJECTED } from "./transaction-error.js";

/** A JSON-RPC failure. `code` is the JSON-RPC error code; `undefined` for HTTP-level failures and the request timeout. */
export class RpcError extends Error {
  override readonly name = "RpcError";
  readonly method: string;
  readonly code: number | undefined;

  constructor(method: string, code: number | undefined, message: string) {
    super(message);
    this.method = method;
    this.code = code;
  }
}

/** A 2xx JSON-RPC result that is not the shape the SDK reads: the upstream answered, but not the contract. */
export class RpcResultShapeError extends RpcError {
  constructor(method: string, raw: unknown) {
    super(method, undefined, `Unexpected ${method} result: ${String(JSON.stringify(raw)).slice(0, 240)}`);
  }
}

/** A REST failure. `status` 0 is the request timeout. */
export class RestError extends Error {
  override readonly name = "RestError";
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type RetryPolicy = "never" | "confirm" | "transport";

// A re-sent submit could land twice, so `send_transaction` is re-sent only on the one rejection that proves
// nothing reached the pool (`validate_fee_payer` runs before the insert and the gossip).
const NON_IDEMPOTENT = new Set(["send_transaction"]);
const RETRIES = 2;
const RETRY_BASE_MS = 250;
// A not-found from a single node is re-asked once before it is believed: the mainnet RPC round-robin includes a stale host.
const ONE_NODE_ANSWER_ATTEMPTS = 2;

/** Whether a failed JSON-RPC call is re-sent: `send_transaction` only on the validator's fee-payer rejection (proven pre-pool). */
export function retryPolicy(error: unknown, method: string): RetryPolicy {
  // Keyed on the method called, not `error.method`: a transport throw carries none, and that is the case a submit must not repeat.
  if (NON_IDEMPOTENT.has(method)) {
    return error instanceof RpcError && error.message.includes(FEE_PAYER_REJECTED) ? "confirm" : "never";
  }
  if (!(error instanceof RpcError)) return "transport";
  if (error.code === undefined) return "transport";
  return error.code === 404 && error.method === "read_account_info" ? "confirm" : "never";
}

/**
 * A caller's `signal` (ARCHITECTURE.md 5.5) composes with the 8 s timeout: its abort ends the attempt and the retry loop
 * and surfaces as the caller's own reason or an `AbortError`, not as a timeout or RPC error.
 */
export interface JsonRpcClient {
  /** `params` are sent as given. */
  call(method: string, params: unknown, options?: ReadOptions): Promise<unknown>;
  /** One-argument methods: the upstream's param dialect (positional, else bare) is probed once and cached. */
  callWithArg(method: string, arg: unknown, options?: ReadOptions): Promise<unknown>;
}

export interface RestClient {
  get(path: string, options?: ReadOptions): Promise<unknown>;
}

export interface JsonRpcClientOptions {
  readonly fetch: Fetch;
  readonly upstream: UpstreamOptions;
  readonly clock: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Prefix of every error message: "Indexer RPC" or "Arch RPC". */
  readonly label: string;
  readonly retry: boolean;
}

// A bare validator parses `params` straight into the argument type; the indexer follows JSON-RPC 2.0 and reads slot 0.
// Each rejects the other's shape with -32602.
type RpcDialect = "bare" | "positional";

interface JsonRpcErrorBody {
  code?: unknown;
  message?: unknown;
  data?: unknown;
}

export function createJsonRpcClient(options: JsonRpcClientOptions): JsonRpcClient {
  const { fetch, upstream, clock, sleep, label, retry } = options;
  const url = upstream.baseUrl.replace(/\/+$/, "");
  let dialect: RpcDialect | undefined;

  async function perform(method: string, params: unknown, signal: AbortSignalLike | undefined): Promise<unknown> {
    const { status, body } = await httpAnswer(
      fetch,
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...upstream.headers?.() },
        body: JSON.stringify({ jsonrpc: "2.0", id: clock(), method, params }),
      },
      () => new RpcError(method, undefined, `${label} ${method} timed out after ${REQUEST_TIMEOUT_MS}ms`),
      signal,
    );
    if (status < 200 || status >= 300) {
      throw new RpcError(method, undefined, `${label} ${method} → HTTP ${status}${body ? `: ${body.slice(0, 240)}` : ""}`);
    }
    const parsed = JSON.parse(body) as { result?: unknown; error?: JsonRpcErrorBody | null };
    if (parsed.error) {
      const code = typeof parsed.error.code === "number" ? parsed.error.code : undefined;
      const message = typeof parsed.error.message === "string" ? parsed.error.message : `${label} ${method} failed`;
      const data = parsed.error.data ? ` (${JSON.stringify(parsed.error.data).slice(0, 240)})` : "";
      throw new RpcError(method, code, `${message}${code !== undefined ? ` [code ${code}]` : ""}${data}`);
    }
    return parsed.result;
  }

  function call(method: string, params: unknown, options: ReadOptions = {}): Promise<unknown> {
    const budget = NON_IDEMPOTENT.has(method) ? ONE_NODE_ANSWER_ATTEMPTS : RETRIES + 1;
    const attemptsFor = retry ? (error: unknown) => attemptsAllowed(retryPolicy(error, method), budget) : () => 1;
    return retrying(() => perform(method, params, options.signal), attemptsFor, sleep, options.signal);
  }

  async function callWithArg(method: string, arg: unknown, options: ReadOptions = {}): Promise<unknown> {
    const send = (shape: RpcDialect) => call(method, shape === "bare" ? arg : [arg], options);
    if (dialect !== undefined) return send(dialect);
    // Positional first: the indexer's `/rpc`, which every deployed network reads through, takes it, so a page's first
    // reads are not each refused once before the answer is known. A bare validator refuses it and is asked bare.
    try {
      const result = await send("positional");
      dialect = "positional";
      return result;
    } catch (error) {
      // Only -32602 (argument shape) triggers the other dialect; a 404 or -32002 miss is a real answer.
      if (!(error instanceof RpcError) || error.code !== -32602) throw error;
      const result = await send("bare");
      dialect = "bare";
      return result;
    }
  }

  return { call, callWithArg };
}

export interface RestClientOptions {
  readonly fetch: Fetch;
  readonly upstream: UpstreamOptions;
  readonly sleep: (ms: number) => Promise<void>;
}

export function createRestClient(options: RestClientOptions): RestClient {
  const { fetch, upstream, sleep } = options;
  const base = upstream.baseUrl.replace(/\/+$/, "");

  async function perform(path: string, signal: AbortSignalLike | undefined): Promise<unknown> {
    const { status, body } = await httpAnswer(
      fetch,
      `${base}${path}`,
      { method: "GET", headers: upstream.headers?.() ?? {} },
      () => new RestError(0, `Indexer ${path} timed out after ${REQUEST_TIMEOUT_MS}ms`),
      signal,
    );
    if (status < 200 || status >= 300) {
      throw new RestError(status, `Indexer ${path} → HTTP ${status}${body ? `: ${body.slice(0, 240)}` : ""}`);
    }
    return JSON.parse(body) as unknown;
  }

  // A status the server chose is its answer; a timeout (status 0) or a dropped connection is not.
  const attemptsFor = (error: unknown): number => (error instanceof RestError && error.status !== 0 ? 1 : RETRIES + 1);

  return { get: (path, options = {}) => retrying(() => perform(path, options.signal), attemptsFor, sleep, options.signal) };
}

function attemptsAllowed(policy: RetryPolicy, budget: number): number {
  switch (policy) {
    case "never":
      return 1;
    case "confirm":
      return ONE_NODE_ANSWER_ATTEMPTS;
    case "transport":
      return budget;
  }
}

async function retrying<T>(
  perform: () => Promise<T>,
  attemptsFor: (error: unknown) => number,
  sleep: (ms: number) => Promise<void>,
  signal: AbortSignalLike | undefined,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) throw abortError(signal);
    try {
      return await perform();
    } catch (error) {
      if (signal?.aborted || attempt >= attemptsFor(error) - 1) throw error;
      await sleep(RETRY_BASE_MS * 2 ** attempt);
    }
  }
}
