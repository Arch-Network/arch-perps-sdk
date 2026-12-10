import type { ReadOptions } from "../transport/http.js";
import { abortError } from "../transport/http-answer.js";
import type { ChainContext } from "./context.js";

export const SHARED_READ_MS = 5_000;

/** How long a shared read answers, from its start. */
export interface SharedWindow {
  /** Once it has settled; `0` shares it only while it is in flight. */
  readonly settledMs: number;
  /** While it has not: a read with no timeout of its own must not hold its key for as long as it hangs. */
  readonly inFlightMs: number;
  /**
   * Counts `settledMs` from the answer instead of the start: for a window no longer than the read itself takes, which
   * from the start would be over before anyone who waited for the answer could ask.
   */
  readonly fromAnswer?: boolean;
}

const POLLED: SharedWindow = { settledMs: SHARED_READ_MS, inFlightMs: Infinity };

export interface SharedRead {
  readonly atMs: number;
  readonly window: SharedWindow;
  readonly read: Promise<unknown>;
  settled: boolean;
  /** When it answered; `null` until then. */
  answeredAtMs: number | null;
}

function spent(entry: SharedRead, nowMs: number): boolean {
  if (!entry.settled) return nowMs - entry.atMs >= entry.window.inFlightMs;
  const age = nowMs - (entry.window.fromAnswer === true && entry.answeredAtMs !== null ? entry.answeredAtMs : entry.atMs);
  return age < 0 || age >= entry.window.settledMs;
}

/** Holds `value` under `key` as a read that answered now, for `window`: a read made under one key serving a longer one. */
export function holdRead(context: Pick<ChainContext, "clock" | "sharedReads">, key: string, value: unknown, window: SharedWindow): void {
  const nowMs = context.clock();
  context.sharedReads.set(key, { atMs: nowMs, window, read: Promise.resolve(value), settled: true, answeredAtMs: nowMs });
}

/** Forgets every read the instance shares: the next caller of each reads again. */
export function forgetSharedReads(context: Pick<ChainContext, "sharedReads">): void {
  context.sharedReads.clear();
}

/**
 * One read per instance and `key` serves every caller that asks while it is in flight or within `window.settledMs` of
 * its start, and by default for as long as it is in flight. Only for the reads a screen polls, never for a preview's handle or a press, which price and build against
 * their own read; a cross perps market order with no exit alone prices against the list a screen polled (`readPressMarkets`),
 * taking the units and the standing tier from it (ARCHITECTURE.md 5.6). The read takes no caller's signal, since one caller's abort must not fail the others: a caller
 * already aborted starts none, and one aborted meanwhile rejects alone, as aborted, when the read settles. A failed read
 * is not kept, and `runTransaction` forgets every read when it submits and when the outcome is known, so a read after a
 * write is never one from before it. A clock set back ends the window rather than stretching it. Starting a read drops
 * every read whose window has ended, so a key that is never asked for again (a URL with a cursor) does not keep its answer.
 * `answered` is handed the answer as it settles, before any caller, while the read still holds its key.
 */
export async function sharedRead<T>(context: Pick<ChainContext, "clock" | "sharedReads">, key: string, options: ReadOptions, read: () => Promise<T>, window: SharedWindow = POLLED, answered?: (value: T) => void): Promise<T> {
  const { signal } = options;
  // Read anew each time: the caller's signal can abort while the read is out.
  const aborted = (): boolean => signal?.aborted === true;
  if (signal !== undefined && aborted()) throw abortError(signal);
  const reads = context.sharedReads;
  const nowMs = context.clock();
  let entry = reads.get(key);
  if (entry === undefined || spent(entry, nowMs)) {
    for (const [held, other] of reads) if (spent(other, nowMs)) reads.delete(held);
    const started: SharedRead = { atMs: nowMs, window, read: read(), settled: false, answeredAtMs: null };
    reads.set(key, started);
    started.read.then(
      (value) => {
        started.settled = true;
        started.answeredAtMs = context.clock();
        // Only while it still holds its key: a read since started, or every read forgotten, has replaced it.
        if (reads.get(key) === started) answered?.(value as T);
      },
      () => {
        if (reads.get(key) === started) reads.delete(key);
      },
    );
    entry = started;
  }
  try {
    return (await entry.read) as T;
  } finally {
    // eslint-disable-next-line no-unsafe-finally -- an aborted caller rejects as aborted whether the shared read answered or failed
    if (signal !== undefined && aborted()) throw abortError(signal);
  }
}
