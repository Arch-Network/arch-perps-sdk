import { Amount } from "../domain/amount.js";
import type { Asset } from "../domain/asset.js";
import { formatScaled } from "../domain/decimal.js";
import { InvalidArgumentError } from "../domain/errors.js";
import { formatTimestamp, parseTimestamp } from "../domain/timestamp.js";
import type { PerpsTradingHistory, PerpsTradingPeriod } from "./core-types.js";

/** The ranges `sdk.portfolio.get` reads, and the day before now. */
export type PerpsTradingRange = "1D" | "1W" | "1M" | "3M" | "1Y" | "All";

export const PERPS_TRADING_RANGES: readonly PerpsTradingRange[] = ["1D", "1W", "1M", "3M", "1Y", "All"];

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The most buckets the engine keeps an account's whole trading in, and the most `All` is drawn in. */
export const PERPS_TRADING_SPAN_BUCKETS = 256;

type Ranged = Exclude<PerpsTradingRange, "All">;

/** Each range's bucket, how many make its length, and the list of the history it is summed from. */
const RANGE_BUCKETS: Readonly<Record<Ranged, { readonly bucketMs: number; readonly count: number; readonly from: "hours" | "days" }>> = {
  "1D": { bucketMs: HOUR_MS, count: 24, from: "hours" },
  "1W": { bucketMs: 4 * HOUR_MS, count: 42, from: "hours" },
  "1M": { bucketMs: DAY_MS, count: 30, from: "days" },
  "3M": { bucketMs: DAY_MS, count: 90, from: "days" },
  "1Y": { bucketMs: DAY_MS, count: 365, from: "days" },
};

interface Frame {
  readonly startMs: number;
  readonly bucketMs: number;
  readonly size: number;
  readonly periods: readonly PerpsTradingPeriod[];
}

/**
 * `All`: from the span's first day, or back to where the record became whole where that is earlier, in the span's
 * buckets, each doubled until the range holds `PERPS_TRADING_SPAN_BUCKETS` at most. A doubled bucket starts where two of
 * the span's do, so each of the span's falls in one.
 */
function allFrame(history: PerpsTradingHistory, nowMs: number, wholeMs: number | null): Frame {
  const originMs = history.span.from === null ? nowMs - (nowMs % DAY_MS) : msOf(history.span.from, "span.from");
  if (!Number.isSafeInteger(history.span.bucketMs) || history.span.bucketMs < DAY_MS || history.span.bucketMs % DAY_MS !== 0) throw new InvalidArgumentError("perpsTradingSummary: span.bucketMs is not a whole number of days");
  if (originMs > nowMs) throw new InvalidArgumentError("perpsTradingSummary: span.from is after readAt");
  for (let bucketMs = history.span.bucketMs; ; bucketMs *= 2) {
    const back = wholeMs !== null && wholeMs < originMs ? Math.ceil((originMs - wholeMs) / bucketMs) : 0;
    const startMs = originMs - back * bucketMs;
    const size = Math.floor((nowMs - startMs) / bucketMs) + 1;
    if (size <= PERPS_TRADING_SPAN_BUCKETS) return { startMs, bucketMs, size, periods: history.span.buckets };
  }
}

function frameOf(history: PerpsTradingHistory, range: PerpsTradingRange, nowMs: number, wholeMs: number | null): Frame {
  if (range === "All") return allFrame(history, nowMs, wholeMs);
  const { bucketMs, count, from } = RANGE_BUCKETS[range];
  // The bucket holding the moment the range's length before now begins it, so the range holds its whole length: the
  // periods are whole hours and days, and none can be cut at that moment.
  const startMs = Math.floor((nowMs - count * bucketMs) / bucketMs) * bucketMs;
  return { startMs, bucketMs, size: count + 1, periods: history[from] };
}

export interface PerpsTradingBucket {
  /** The bucket's start, aligned in UTC. */
  readonly at: string;
  /** `null` before `countedFrom`. */
  readonly volume: string | null;
  readonly fills: number | null;
  /** Closed P&L less fees plus funding; `null` before `pnlFrom`. */
  readonly pnl: string | null;
  /** `pnl` summed from the first bucket counted through this one; `null` before `pnlFrom`. */
  readonly cumulativePnl: string | null;
}

/** A range of the account's trading: its totals and the buckets a chart draws them in. */
export interface PerpsTradingSummary {
  readonly range: PerpsTradingRange;
  readonly currency: Asset;
  /** The first bucket's start. */
  readonly from: string;
  /** When the engine answered, inside the last bucket. */
  readonly to: string;
  readonly bucketMs: number;
  /**
   * Where `volume` and `fills` start counting: the first bucket boundary strictly after `PerpsTradingHistory.wholeSince`,
   * at or before which the engine's record can lack fills. `null` where the range is whole.
   */
  readonly countedFrom: string | null;
  /** Over the buckets from `countedFrom`, or the whole range; `null` where no bucket of it is counted. */
  readonly volume: string | null;
  readonly fills: number | null;
  /**
   * Where `pnl`, `fees`, `closedPnl` and `funding` start counting: `countedFrom`, or the bucket after the latest one
   * holding a fill whose P&L the engine did not state whole, whichever is later. `null` where every bucket is counted.
   */
  readonly pnlFrom: string | null;
  /** Over the buckets from `pnlFrom`, or the whole range; `null` where no bucket of it is counted. */
  readonly fees: string | null;
  readonly closedPnl: string | null;
  readonly funding: string | null;
  /** `closedPnl` less `fees` plus `funding`: what the trades closed made, after what they paid. */
  readonly pnl: string | null;
  /** Oldest first, every bucket of the range, one without a fill at zero. */
  readonly buckets: readonly PerpsTradingBucket[];
}

function msOf(text: string, what: string): number {
  const ms = parseTimestamp(text);
  if (ms === null) throw new InvalidArgumentError(`perpsTradingSummary: ${what} is not a timestamp`);
  return ms;
}

/** A count of fills summed, refused where a number would no longer hold it exactly. */
function addFills(total: number, more: number): number {
  const sum = total + more;
  if (!Number.isSafeInteger(sum)) throw new InvalidArgumentError("perpsTradingSummary: the fills counted exceed what a number holds exactly");
  return sum;
}

interface Tally {
  volume: bigint;
  fills: number;
  unstated: number;
  fees: bigint;
  closedPnl: bigint;
  funding: bigint;
}

/**
 * The account's trading over `range`, to the engine's answer: the last day by the hour, the last week by four hours,
 * the last 30, 90 and 365 days by the day, and everything since the first day the account traded in or, where the
 * record is not whole, since the day it became whole if that is earlier, in `PERPS_TRADING_SPAN_BUCKETS` buckets at
 * most. Buckets are aligned in UTC, and a range starts at the start of the bucket holding the moment its length before
 * now: it holds its whole length and less than one bucket more, the last bucket still running.
 */
export function perpsTradingSummary(history: PerpsTradingHistory, range: PerpsTradingRange): PerpsTradingSummary {
  const currency = history.currency;
  const nowMs = msOf(history.readAt, "readAt");
  const wholeMs = history.wholeSince === null ? null : msOf(history.wholeSince, "wholeSince");
  const { startMs, bucketMs, size, periods } = frameOf(history, range, nowMs, wholeMs);
  const tallies: Tally[] = Array.from({ length: size }, () => ({ volume: 0n, fills: 0, unstated: 0, fees: 0n, closedPnl: 0n, funding: 0n }));
  const atoms = (value: string): bigint => Amount.fromDecimal(value, currency).atoms;
  for (const period of periods) {
    const tally = tallies[Math.floor((msOf(period.start, "a period") - startMs) / bucketMs)];
    if (tally === undefined) continue;
    tally.volume += atoms(period.volume);
    tally.fills = addFills(tally.fills, period.fills);
    tally.unstated += period.unstatedFills;
    tally.fees += atoms(period.fees);
    tally.closedPnl += atoms(period.closedPnl);
    tally.funding += atoms(period.funding);
  }
  // `wholeSince` is the time of the first fill after the record's last gap, and a fill the gap lost can share that
  // millisecond: counting starts at the first boundary strictly after it.
  const whole = wholeMs === null || wholeMs < startMs ? 0 : Math.min(size, Math.floor((wholeMs - startMs) / bucketMs) + 1);
  let stated = whole;
  tallies.forEach((tally, index) => {
    if (tally.unstated > 0 && index >= stated) stated = index + 1;
  });
  const money = (value: bigint): string => formatScaled(value, currency.decimals);
  const sum = (from: number, pick: (tally: Tally) => bigint): bigint => tallies.slice(from).reduce((total, tally) => total + pick(tally), 0n);
  const [fees, closedPnl, funding] = [sum(stated, (tally) => tally.fees), sum(stated, (tally) => tally.closedPnl), sum(stated, (tally) => tally.funding)];
  const pnlCounted = stated < size;
  const boundary = (index: number): string | null => (index === 0 ? null : formatTimestamp(startMs + index * bucketMs));
  let cumulative = 0n;
  return {
    range,
    currency,
    from: formatTimestamp(startMs),
    to: history.readAt,
    bucketMs,
    countedFrom: boundary(whole),
    volume: whole < size ? money(sum(whole, (tally) => tally.volume)) : null,
    fills: whole < size ? tallies.slice(whole).reduce((total, tally) => addFills(total, tally.fills), 0) : null,
    pnlFrom: boundary(stated),
    fees: pnlCounted ? money(fees) : null,
    closedPnl: pnlCounted ? money(closedPnl) : null,
    funding: pnlCounted ? money(funding) : null,
    pnl: pnlCounted ? money(closedPnl - fees + funding) : null,
    buckets: tallies.map((tally, index) => {
      const pnl = tally.closedPnl - tally.fees + tally.funding;
      if (index >= stated) cumulative += pnl;
      return {
        at: formatTimestamp(startMs + index * bucketMs),
        volume: index < whole ? null : money(tally.volume),
        fills: index < whole ? null : tally.fills,
        pnl: index < stated ? null : money(pnl),
        cumulativePnl: index < stated ? null : money(cumulative),
      };
    }),
  };
}
