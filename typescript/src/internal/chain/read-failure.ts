import type { AbortSignalLike } from "../transport/http.js";
import { ReadError, type ReadErrorDetail, type ReadErrorKind, type UpstreamName } from "../transport/read-error.js";
import { RestError, RpcError, RpcResultShapeError } from "./rpc.js";

const REASON_LIMIT = 200;

/** Every indexer read failure as a `ReadError` kind by remedy (ARCHITECTURE.md 8.5); a `ReadError` a parser raised passes through. */
export function indexerReadFailure(label: string, error: unknown, signal: AbortSignalLike | undefined): ReadError {
  return readFailure(label, error, signal, "indexer-rpc", "indexer-rest");
}

/** The same ladder for a read of the validator's own RPC, which has no REST half. */
export function validatorReadFailure(label: string, error: unknown, signal: AbortSignalLike | undefined): ReadError {
  return readFailure(label, error, signal, "validator-rpc", "validator-rpc");
}

function readFailure(label: string, error: unknown, signal: AbortSignalLike | undefined, rpc: UpstreamName, rest: UpstreamName): ReadError {
  if (error instanceof ReadError) return error;
  if (signal?.aborted === true || nameOf(error) === "AbortError") return failure(label, "aborted", { upstream: rest, reason: messageOf(error) });
  if (error instanceof RpcResultShapeError || error instanceof SyntaxError) {
    return failure(label, "malformed-response", { upstream: rpc, reason: messageOf(error) });
  }
  if (error instanceof RpcError) return failure(label, "unavailable", { upstream: rpc, reason: messageOf(error) });
  if (error instanceof RestError) return failure(label, "unavailable", { upstream: rest, status: error.status, reason: messageOf(error) });
  // The transport rethrows what the platform's `fetch` threw when no response arrived.
  return failure(label, "network", { upstream: rest, reason: messageOf(error) });
}

function failure(label: string, kind: ReadErrorKind, detail: ReadErrorDetail): ReadError {
  return new ReadError(kind, detail, `${label}: ${detail.reason ?? kind}`);
}

function nameOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const name: unknown = (error as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

function messageOf(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message: unknown = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message.slice(0, REASON_LIMIT);
  }
  return String(error).slice(0, REASON_LIMIT);
}
