import { describe, expect, it } from "vitest";

import { Amount } from "../domain/amount.js";
import { defineAsset } from "../domain/asset.js";
import { formatScaled } from "../domain/decimal.js";
import { PERPS_TRADING_SPAN_BUCKETS, perpsTradingSummary } from "./trading-summary.js";
import type { PerpsTradingHistory, PerpsTradingPeriod } from "./core-types.js";

const USD = defineAsset({ symbol: "aUSD", decimals: 6 });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 2026-12-01 13:30 UTC.
const NOW = Date.UTC(2026, 11, 1, 13, 30);
const iso = (ms: number): string => new Date(ms).toISOString();
const ms = (text: string): number => Date.parse(text);

const hour = (atMs: number, over: Partial<PerpsTradingPeriod> = {}): PerpsTradingPeriod => ({ start: iso(atMs), fills: 1, unstatedFills: 0, volume: "100", fees: "0.05", closedPnl: "0", funding: "0", ...over });

/** The hours summed into periods of `lengthMs` from `originMs`, as the engine keeps its days and its span. */
function rolled(hours: readonly PerpsTradingPeriod[], lengthMs: number, originMs = 0): PerpsTradingPeriod[] {
  const atoms = (value: string): bigint => Amount.fromDecimal(value, USD).atoms;
  const money = (value: bigint): string => formatScaled(value, USD.decimals);
  const periods = new Map<number, PerpsTradingPeriod>();
  for (const one of hours) {
    const start = originMs + Math.floor((ms(one.start) - originMs) / lengthMs) * lengthMs;
    const held = periods.get(start);
    const add = (field: "volume" | "fees" | "closedPnl" | "funding"): string => money(atoms(one[field]) + (held === undefined ? 0n : atoms(held[field])));
    periods.set(start, { start: iso(start), fills: one.fills + (held?.fills ?? 0), unstatedFills: one.unstatedFills + (held?.unstatedFills ?? 0), volume: add("volume"), fees: add("fees"), closedPnl: add("closedPnl"), funding: add("funding") });
  }
  return [...periods.entries()].sort(([a], [b]) => a - b).map(([, period]) => period);
}

/** The history the engine serves for these hours: the week's hours, the year and a day's days, and every day. */
const history = (hours: readonly PerpsTradingPeriod[]): PerpsTradingHistory => {
  const first = hours[0];
  return {
    currency: USD,
    readAt: iso(NOW),
    wholeSince: null,
    hours: hours.filter((one) => ms(one.start) > NOW - (NOW % HOUR) - 172 * HOUR),
    days: rolled(hours, DAY).filter((one) => ms(one.start) > NOW - (NOW % DAY) - 366 * DAY),
    span: { from: first === undefined ? null : iso(ms(first.start) - (ms(first.start) % DAY)), bucketMs: DAY, buckets: rolled(hours, DAY) },
  };
};

describe("perpsTradingSummary", () => {
  it("sums the last 24 hours by the hour, from the hour 24 hours back falls in, and leaves out what is older", () => {
    const summary = perpsTradingSummary(
      history([
        hour(Date.UTC(2026, 10, 30, 12), { volume: "999", closedPnl: "999" }),
        // The hour of a fill made at 13:45, 23 hours 45 minutes before now.
        hour(Date.UTC(2026, 10, 30, 13), { volume: "50", fees: "0" }),
        hour(Date.UTC(2026, 10, 30, 14), { volume: "250.5", fills: 2, fees: "0.1", closedPnl: "12.5" }),
        hour(Date.UTC(2026, 11, 1, 13), { volume: "100", fees: "0.05", closedPnl: "-2", funding: "-0.25" }),
      ]),
      "1D",
    );
    expect(summary).toMatchObject({ range: "1D", countedFrom: null, from: iso(Date.UTC(2026, 10, 30, 13)), to: iso(NOW), bucketMs: HOUR, volume: "400.5", fills: 4, fees: "0.15", closedPnl: "10.5", funding: "-0.25", pnl: "10.1", pnlFrom: null });
    expect(summary.buckets).toHaveLength(25);
    expect(summary.buckets[0]).toEqual({ at: iso(Date.UTC(2026, 10, 30, 13)), volume: "50", fills: 1, pnl: "0", cumulativePnl: "0" });
    expect(summary.buckets[1]).toEqual({ at: iso(Date.UTC(2026, 10, 30, 14)), volume: "250.5", fills: 2, pnl: "12.4", cumulativePnl: "12.4" });
    expect(summary.buckets[2]).toEqual({ at: iso(Date.UTC(2026, 10, 30, 15)), volume: "0", fills: 0, pnl: "0", cumulativePnl: "12.4" });
    expect(summary.buckets[24]).toEqual({ at: iso(Date.UTC(2026, 11, 1, 13)), volume: "100", fills: 1, pnl: "-2.3", cumulativePnl: "10.1" });
  });

  it("buckets 7 days by four hours and 30 days by the day, aligned in UTC", () => {
    const hours = [hour(Date.UTC(2026, 10, 25, 1)), hour(Date.UTC(2026, 10, 25, 3)), hour(Date.UTC(2026, 11, 1, 12))];
    const week = perpsTradingSummary(history(hours), "1W");
    expect(week.buckets).toHaveLength(43);
    expect(week.from).toBe(iso(Date.UTC(2026, 11, 1, 12) - 42 * 4 * HOUR));
    expect(week.buckets[week.buckets.length - 1]?.at).toBe(iso(Date.UTC(2026, 11, 1, 12)));
    expect(week.fills).toBe(3);
    const month = perpsTradingSummary(history(hours), "1M");
    expect(month.buckets).toHaveLength(31);
    expect(month.from).toBe(iso(Date.UTC(2026, 10, 1)));
    expect(month.buckets.find((bucket) => bucket.at === iso(Date.UTC(2026, 10, 25)))).toMatchObject({ fills: 2, volume: "200", pnl: "-0.1" });
  });

  it("runs All from the first day the account traded in, by the day", () => {
    const all = perpsTradingSummary(history([hour(Date.UTC(2026, 10, 19, 22)), hour(Date.UTC(2026, 11, 1, 2), { closedPnl: "40" })]), "All");
    expect(all.from).toBe(iso(Date.UTC(2026, 10, 19)));
    expect(all.buckets).toHaveLength(13);
    expect(all.pnl).toBe("39.9");
  });

  it("states an account that never traded as one bucket, or a full range, at zero", () => {
    expect(perpsTradingSummary(history([]), "All")).toMatchObject({ from: iso(Date.UTC(2026, 11, 1)), volume: "0", fills: 0, pnl: "0", fees: "0", pnlFrom: null, buckets: [{ at: iso(Date.UTC(2026, 11, 1)), volume: "0", fills: 0, pnl: "0", cumulativePnl: "0" }] });
    expect(perpsTradingSummary(history([]), "1M").buckets).toHaveLength(31);
  });

  it("counts P&L from after the latest bucket that holds a fill whose outcome the engine never stated", () => {
    const summary = perpsTradingSummary(
      history([
        hour(Date.UTC(2026, 10, 20, 5), { unstatedFills: 1, closedPnl: "0", fees: "0" }),
        hour(Date.UTC(2026, 10, 22, 5), { fills: 3, unstatedFills: 2, volume: "300", closedPnl: "7", fees: "0.05" }),
        hour(Date.UTC(2026, 10, 24, 5), { closedPnl: "20", fees: "1", funding: "0.5" }),
      ]),
      "All",
    );
    expect(summary).toMatchObject({ volume: "500", fills: 5, fees: "1", closedPnl: "20", funding: "0.5", pnl: "19.5", pnlFrom: iso(Date.UTC(2026, 10, 23)) });
    expect(summary.buckets.slice(0, 4).map((bucket) => [bucket.volume, bucket.pnl, bucket.cumulativePnl])).toEqual([["100", null, null], ["0", null, null], ["300", null, null], ["0", "0", "0"]]);
    expect(summary.buckets[4]).toMatchObject({ pnl: "19.5", cumulativePnl: "19.5" });
    // A range that holds such a fill in its running bucket counts no P&L at all.
    const day = perpsTradingSummary(history([hour(Date.UTC(2026, 11, 1, 13), { unstatedFills: 1 })]), "1D");
    expect(day).toMatchObject({ volume: "100", fills: 1, fees: null, closedPnl: null, funding: null, pnl: null, pnlFrom: iso(NOW - (NOW % HOUR) + HOUR) });
    expect(perpsTradingSummary(history([hour(Date.UTC(2026, 10, 20, 5), { unstatedFills: 1 })]), "1W").pnlFrom).toBeNull();
  });

  it("holds 90 and 365 days by the day, from the day the range's length back falls in", () => {
    expect(perpsTradingSummary(history([]), "3M").buckets).toHaveLength(91);
    expect(perpsTradingSummary(history([]), "1Y").buckets).toHaveLength(366);
  });

  it("counts nothing before the engine's record holds every fill, and the P&L from no earlier", () => {
    const hours = [hour(Date.UTC(2026, 10, 25, 1), { volume: "50" }), hour(Date.UTC(2026, 10, 28, 9), { volume: "70", closedPnl: "3" }), hour(Date.UTC(2026, 11, 1, 2), { volume: "30", closedPnl: "1" })];
    const summary = perpsTradingSummary({ ...history(hours), wholeSince: iso(Date.UTC(2026, 10, 28, 9, 30)) }, "1M");
    expect(summary).toMatchObject({ countedFrom: iso(Date.UTC(2026, 10, 29)), volume: "30", fills: 1, pnlFrom: iso(Date.UTC(2026, 10, 29)), pnl: "0.95" });
    expect(summary.buckets.find((bucket) => bucket.at === iso(Date.UTC(2026, 10, 28)))).toEqual({ at: iso(Date.UTC(2026, 10, 28)), volume: null, fills: null, pnl: null, cumulativePnl: null });
    // Whole on a boundary counts from it; whole before the range counts it all; whole inside the running bucket counts nothing.
    // A fill the gap lost can share the first held fill's millisecond, so a boundary there counts from the next.
    expect(perpsTradingSummary({ ...history(hours), wholeSince: iso(Date.UTC(2026, 10, 28)) }, "1M")).toMatchObject({ countedFrom: iso(Date.UTC(2026, 10, 29)), volume: "30" });
    expect(perpsTradingSummary({ ...history(hours), wholeSince: iso(Date.UTC(2026, 9, 1)) }, "1M")).toMatchObject({ countedFrom: null, volume: "150" });
    expect(perpsTradingSummary({ ...history(hours), wholeSince: iso(NOW - 60_000) }, "1D")).toMatchObject({ volume: null, fills: null, pnl: null, fees: null });
    // All reaches back to where the record became whole, so a record missing the account's fills says so even where
    // none it holds are the account's.
    const none = perpsTradingSummary({ ...history([]), wholeSince: iso(Date.UTC(2026, 10, 20, 7)) }, "All");
    expect(none).toMatchObject({ from: iso(Date.UTC(2026, 10, 20)), countedFrom: iso(Date.UTC(2026, 10, 21)), volume: "0", fills: 0 });
    expect(none.buckets[0]).toMatchObject({ volume: null, fills: null });
    // On a day's boundary too: that day can hold a fill the gap lost.
    expect(perpsTradingSummary({ ...history([]), wholeSince: iso(Date.UTC(2026, 10, 20)) }, "All")).toMatchObject({ from: iso(Date.UTC(2026, 10, 20)), countedFrom: iso(Date.UTC(2026, 10, 21)), pnlFrom: iso(Date.UTC(2026, 10, 21)), volume: "0", fills: 0, pnl: "0" });
    const later = perpsTradingSummary({ ...history([hour(Date.UTC(2026, 10, 25, 1))]), wholeSince: iso(Date.UTC(2026, 10, 20, 7)) }, "All");
    expect(later).toMatchObject({ from: iso(Date.UTC(2026, 10, 20)), countedFrom: iso(Date.UTC(2026, 10, 21)), fills: 1 });
  });

  it("draws All in the span's buckets, doubled until it holds no more than the span keeps", () => {
    const origin = Date.UTC(2025, 3, 10);
    const span = (bucketMs: number, buckets: readonly PerpsTradingPeriod[]): PerpsTradingHistory => ({ ...history([]), span: { from: iso(origin), bucketMs, buckets } });
    // 600 days of day buckets: four days each holds them in 151.
    const daily = perpsTradingSummary(span(DAY, [hour(origin, { closedPnl: "10" }), hour(origin + 3 * DAY, { volume: "50" }), hour(origin + 4 * DAY)]), "All");
    expect(Math.floor((NOW - origin) / DAY)).toBe(600);
    expect(daily).toMatchObject({ from: iso(origin), bucketMs: 4 * DAY, volume: "250", fills: 3, pnl: "9.85" });
    expect(daily.buckets).toHaveLength(151);
    expect(daily.buckets.slice(0, 2).map((bucket) => [bucket.at, bucket.fills, bucket.volume])).toEqual([[iso(origin), 2, "150"], [iso(origin + 4 * DAY), 1, "100"]]);
    // The engine's own widened buckets are drawn as wide at least.
    const wide = perpsTradingSummary(span(8 * DAY, [hour(origin), hour(origin + 592 * DAY)]), "All");
    expect([wide.bucketMs, wide.buckets.length, wide.fills]).toEqual([8 * DAY, 76, 2]);
    // Reaching back to where the record became whole keeps the buckets the span's, and the bound.
    const back = perpsTradingSummary({ ...span(DAY, [hour(origin)]), wholeSince: iso(origin - 100 * DAY - HOUR) }, "All");
    expect(back.buckets.length).toBeLessThanOrEqual(PERPS_TRADING_SPAN_BUCKETS);
    expect(back).toMatchObject({ bucketMs: 4 * DAY, from: iso(origin - 104 * DAY), countedFrom: iso(origin - 100 * DAY) });
  });

  it("refuses a span that is not whole days, or starts after the answer", () => {
    expect(() => perpsTradingSummary({ ...history([]), span: { from: null, bucketMs: HOUR, buckets: [] } }, "All")).toThrow(/bucketMs/);
    expect(() => perpsTradingSummary({ ...history([]), span: { from: iso(NOW + DAY), bucketMs: DAY, buckets: [] } }, "All")).toThrow(/span.from/);
  });

  it("refuses fills summed past what a number holds exactly", () => {
    const most = hour(Date.UTC(2026, 11, 1, 9), { fills: Number.MAX_SAFE_INTEGER });
    expect(() => perpsTradingSummary(history([most, hour(Date.UTC(2026, 11, 1, 9, 0) + HOUR, { fills: 2 })]), "1D")).toThrow(/exactly/);
    expect(() => perpsTradingSummary({ ...history([]), hours: [most, hour(Date.UTC(2026, 11, 1, 9), { fills: 2 })] }, "1D")).toThrow(/exactly/);
  });

  it("refuses a history whose instants do not parse", () => {
    expect(() => perpsTradingSummary({ ...history([]), readAt: "later" }, "1D")).toThrow(/readAt/);
  });
});
