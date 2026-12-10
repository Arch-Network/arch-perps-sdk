import { clearTimeoutHost, createAbortController, setTimeoutHost } from "../platform/host.js";
import type { AbortSignalLike, Fetch, HttpRequest, HttpResponse } from "./http.js";

export const REQUEST_TIMEOUT_MS = 8_000;

/** The caller's own reason when it is an Error, else the platform's `AbortError` shape, which the read layer recognises by name. */
export function abortError(signal: AbortSignalLike): Error {
  return signal.reason instanceof Error ? signal.reason : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

export interface HttpAnswer {
  readonly status: number;
  /** The response text; `""` when an error status's body could not be read. */
  readonly body: string;
  readonly headers: HttpResponse["headers"];
}

/** One HTTP exchange under a timeout, the 8 s one unless the caller names another, composed with the caller's signal. */
export async function httpAnswer(
  fetch: Fetch,
  url: string,
  request: Omit<HttpRequest, "signal">,
  timeoutError: () => Error,
  signal: AbortSignalLike | undefined,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<HttpAnswer> {
  if (signal?.aborted) throw abortError(signal);
  const controller = createAbortController();
  const timer = setTimeoutHost(() => controller.abort(), timeoutMs);
  const onAbort = (): void => {
    controller.abort(signal?.reason);
  };
  signal?.addEventListener?.("abort", onAbort);
  try {
    const response = await fetch(url, { ...request, signal: controller.signal });
    const ok = response.status >= 200 && response.status < 300;
    const body = ok ? await response.text() : await response.text().catch(() => "");
    return { status: response.status, body, headers: response.headers };
  } catch (error) {
    // Only the caller's abort or this call's timer aborts the controller, so the two flags decide regardless of what the platform threw.
    if (signal?.aborted) throw abortError(signal);
    if (controller.signal.aborted) throw timeoutError();
    throw error;
  } finally {
    clearTimeoutHost(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}
