import type { AbortSignalLike } from "../transport/http.js";

export interface AbortControllerLike {
  readonly signal: AbortSignalLike;
  abort(reason?: unknown): void;
}

interface HostGlobals {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  AbortController: new () => AbortControllerLike;
  readonly crypto?: { getRandomValues(array: Uint8Array): Uint8Array };
}

// Host APIs every target runtime provides (browsers, Node, Hermes) that the ES lib does not type.
// Read at call time so a test's fake timers are honoured.
function host(): HostGlobals {
  return globalThis as unknown as HostGlobals;
}

export function setTimeoutHost(handler: () => void, ms: number): unknown {
  return host().setTimeout(handler, ms);
}

export function clearTimeoutHost(handle: unknown): void {
  host().clearTimeout(handle);
}

export function createAbortController(): AbortControllerLike {
  return new (host().AbortController)();
}

/** `length` bytes from the host's CSPRNG (`crypto.getRandomValues`); `null` where the host has none. */
export function randomBytes(length: number): Uint8Array | null {
  return host().crypto?.getRandomValues(new Uint8Array(length)) ?? null;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeoutHost(resolve, ms);
  });
}
