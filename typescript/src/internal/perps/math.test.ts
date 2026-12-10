import { describe, expect, it } from "vitest";

import { compareDecimals, ratioOf } from "../domain/decimal.js";
import { InvalidArgumentError } from "../domain/errors.js";
import { atomsOfPrice, averagePrice, perpsBreakeven, perpsOrderBreakeven, perpsOrderFit, perpsTakerFee, crossInitialPpmOf, leverageHundredths, leveragePpm, liquidationPriceAtoms, lotsOfSize, marginBehindAtoms, marketUnits, orderLots, perpsAdjustedLiquidationPrice, perpsCloseSize, perpsCrossLiquidationPrice, perpsFundingSecondsLeft, perpsInitialMargin, perpsSizeSharePercent, perpsIsolatedMargin, perpsLiquidationPrice, perpsOpenLiquidationPrice, perpsMaxIsolatedSize, perpsMaxMarketSize, perpsMaxSize, perpsLimitPrice, perpsMidPrice, perpsNotional, perpsOrderSize, perpsPositionAt, perpsQuotedPrice, perpsQuotedSizeForNotional, perpsReverse, perpsSizeForNotional, perpsSlippagePercent, perpsSpreadPercent, perpsTpSlBasis, perpsTpSlCloseSize, perpsTpSlMovable, perpsTpSlOrders, perpsTpSlPnl, perpsTpSlTrigger, perpsWorstPrice, ppmCeil, priceOfAtoms, returnOnMarginHundredths, sizeOfLots, worstPriceAtoms, perpsOpenInterestShare, perpsSpread, unitsOfMarket, type PerpsOrderPrices } from "./math.js";
import type { PerpsMarket, PerpsOpenOrder, PerpsPosition, PerpsTradingAccount } from "./core-types.js";

// BTC at 0.0001 BTC lots against a 6-decimal collateral, as `perps/crates/core/src/lib.rs`'s own tests price it:
// $100,000 is 10,000,000 atoms per lot, and 10,000 lots are $100,000 of notional.
const BTC = marketUnits(10_000n, 6);
if (BTC === null) throw new Error("no units");

const MARKET: PerpsMarket = {
  id: 0,
  symbol: "BTC-PERP",
  baseSymbol: "BTC",
  collateral: { symbol: "USD", decimals: 6 },
  indexPrice: "100000",
  markPrice: "100000",
  markAt: "2026-11-19T00:00:00.000Z",
  bid: "99990",
  ask: "100010",
  fundingRatePercentPerHour: "0.001",
  fundingRatePercentPer8Hours: "0.008",
  fundingRatePercentPerYear: "8.76",
  initialMarginPercent: "5",
  maintenanceMarginPercent: "2.5",
  maxLeverage: "20",
  longOpenInterest: "0",
  shortOpenInterest: "0",
  openInterestValue: "0",
  volume24h: null,
  change24h: null,
  high24h: null,
  low24h: null,
  takerFeePercent: "0",
  liquidationFeePercent: "0.25",
  maxOrderSize: "10",
  maxPositionSize: "100",
  lotSize: "0.0001",
  split: null,
};

/**
 * A maker curve priced in steps, as `PerpsOrderPrices` states one: a size at the first step that covers it, none past
 * the last. Each step's ask rises and its bid falls, so a range of lots is cheapest and dearest at its ends.
 */
function stepped(market: PerpsMarket, steps: readonly { readonly maxSize: string; readonly bid: string; readonly ask: string }[], midpoint = "100000"): PerpsOrderPrices {
  const units = unitsOfMarket(market);
  const priceAt = (side: "buy" | "sell", size: string): string | null => {
    const step = steps.find((listed) => compareDecimals(size, listed.maxSize) <= 0);
    return step === undefined ? null : side === "buy" ? step.ask : step.bid;
  };
  const last = steps.at(-1);
  if (last === undefined) throw new Error("a curve has a step");
  return {
    maxSize: last.maxSize,
    midpoint,
    priceAt,
    bounds(side, from, to) {
      const [first, end] = [priceAt(side, sizeOfLots(from, units)), priceAt(side, sizeOfLots(to, units))];
      if (first === null || end === null) return null;
      return compareDecimals(first, end) <= 0 ? { low: first, high: end } : { low: end, high: first };
    },
  };
}

describe("units", () => {
  it("states a lot as an exact decimal of a unit, or refuses the market", () => {
    expect([marketUnits(10_000n, 6)?.sizeDecimals, marketUnits(1n, 6)?.sizeDecimals, marketUnits(4n, 6)?.sizeDecimals, marketUnits(1_000n, 6)?.sizeDecimals]).toEqual([4, 0, 2, 3]);
    expect([marketUnits(3n, 6), marketUnits(0n, 6)]).toEqual([null, null]);
  });

  it("converts sizes to whole lots, rounding down, and back", () => {
    expect([lotsOfSize("1", BTC), lotsOfSize("0.00019999", BTC), lotsOfSize("0.00009", BTC), lotsOfSize(" 2.5 ", BTC)]).toEqual([10_000n, 1n, 0n, 25_000n]);
    expect([lotsOfSize("-1", BTC), lotsOfSize("abc", BTC), lotsOfSize("", BTC)]).toEqual([null, null, null]);
    expect([sizeOfLots(1n, BTC), sizeOfLots(12_345n, BTC), sizeOfLots(10_000n, BTC), sizeOfLots(0n, BTC)]).toEqual(["0.0001", "1.2345", "1", "0"]);
  });

  it("converts prices between atoms per lot and collateral per unit", () => {
    expect([priceOfAtoms(10_000_000n, BTC), priceOfAtoms(6_368_096n, BTC), priceOfAtoms(1n, BTC)]).toEqual(["100000", "63680.96", "0.01"]);
    expect([atomsOfPrice("100000", BTC, "half-up"), atomsOfPrice("63680.96", BTC, "floor")]).toEqual([10_000_000n, 6_368_096n]);
    expect([atomsOfPrice("63680.965", BTC, "floor"), atomsOfPrice("63680.965", BTC, "ceil"), atomsOfPrice("63680.965", BTC, "half-up")]).toEqual([6_368_096n, 6_368_097n, 6_368_097n]);
    expect([atomsOfPrice("-1", BTC, "floor"), atomsOfPrice("1e", BTC, "floor")]).toEqual([null, null]);
  });

  it("rounds a requirement up, as the engine's ppm_ceil does", () => {
    expect([ppmCeil(1_000_000n, 1n), ppmCeil(1n, 1n), ppmCeil(0n, 500n), ppmCeil(2_000_000n, 50_000n)]).toEqual([1n, 1n, 0n, 100_000n]);
  });

  it("averages fills by size to the nearest atom per unit", () => {
    expect(averagePrice([{ lots: 100n, price: 10_000_000n }], BTC)).toBe("100000");
    expect(averagePrice([{ lots: 1n, price: 10_000_000n }, { lots: 2n, price: 10_000_001n }], BTC)).toBe("100000.006667");
    expect(averagePrice([], BTC)).toBe("0");
  });

  it("bounds a fill past a reference: a buy's most rounded down, a sell's least rounded up", () => {
    const reference = ratioOf("63680.96");
    expect(worstPriceAtoms("buy", reference, ratioOf("0.5"), BTC)).toBe(6_399_936n);
    expect(worstPriceAtoms("sell", reference, ratioOf("0.5"), BTC)).toBe(6_336_256n);
    expect(worstPriceAtoms("buy", ratioOf("63680.965"), ratioOf("0"), BTC)).toBe(6_368_096n);
    expect(worstPriceAtoms("sell", ratioOf("63680.965"), ratioOf("0"), BTC)).toBe(6_368_097n);
    expect(worstPriceAtoms("sell", reference, ratioOf("150"), BTC)).toBe(0n);
  });

  it("admits an order of whole lots up to the market's largest", () => {
    expect(orderLots("0.5", BTC, 100_000n)).toEqual({ ok: true, lots: 5_000n });
    expect([orderLots("0.00001", BTC, 100_000n), orderLots("10.0001", BTC, 100_000n), orderLots("x", BTC, 100_000n)]).toEqual([{ ok: false, reason: "zero" }, { ok: false, reason: "above-max" }, { ok: false, reason: "malformed" }]);
  });
});

describe("perpsCloseSize", () => {
  it("is the whole position, or the market's largest order where the position is larger", () => {
    expect(perpsCloseSize(MARKET, "0.25")).toBe("0.25");
    expect(perpsCloseSize(MARKET, MARKET.maxOrderSize)).toBe(MARKET.maxOrderSize);
    expect(perpsCloseSize({ ...MARKET, maxOrderSize: "10" }, "25")).toBe("10");
  });
});

describe("perpsOrderFit", () => {
  const held = (position: Partial<PerpsPosition>): Pick<PerpsPosition, "side" | "size" | "marginMode"> => ({ side: "long", size: "0.5", marginMode: "isolated", ...position });
  const quoted = stepped(MARKET, [{ maxSize: "1", bid: "99990", ask: "100010" }]);
  const order = (terms: Partial<Parameters<typeof perpsOrderFit>[1]>): Parameters<typeof perpsOrderFit>[1] => ({ type: "market", side: "sell", size: "0.6", reduceOnly: false, ...terms });

  it("refuses an order that would turn an isolated position around where the engine tests it, at a fill as the order arrives, and takes one that closes it or less, grows it, or meets a cross one", () => {
    const flip = { ok: false, reason: "isolated-flip", held: "0.5" };
    expect(perpsOrderFit(MARKET, order({ type: "market" }), held({}))).toEqual(flip);
    // A limit sell the curve's bid of 99,990 already meets fills as it arrives; one named with no price is weighed as that.
    for (const limitPrice of ["99990", "99989.999", "90000", null]) expect(perpsOrderFit(MARKET, order({ type: "limit", limitPrice }), held({}), quoted)).toEqual(flip);
    expect(perpsOrderFit(MARKET, order({ type: "limit" }), held({}), quoted)).toEqual(flip);
    expect(perpsOrderFit(MARKET, order({ type: "limit", side: "buy", limitPrice: "100010" }), held({ side: "short" }), quoted)).toEqual(flip);
  });

  it("takes a stop for more than an isolated position holds, and a limit order that rests: the engine weighs either against the position held when it fills", () => {
    // 0.5 BTC long, isolated: a sell stop for 0.6 that is not reduce-only rests.
    expect(perpsOrderFit(MARKET, order({ type: "stop" }), held({}))).toEqual({ ok: true });
    for (const limitPrice of ["99990.01", "100000", "250000"]) expect(perpsOrderFit(MARKET, order({ type: "limit", limitPrice }), held({}), quoted)).toEqual({ ok: true });
    expect(perpsOrderFit(MARKET, order({ type: "limit", side: "buy", limitPrice: "100009.99" }), held({ side: "short" }), quoted)).toEqual({ ok: true });
    // The curve prices no such size, so none of it fills as it arrives.
    expect(perpsOrderFit(MARKET, order({ type: "limit", size: "1.2", limitPrice: "90000" }), held({}), quoted)).toEqual({ ok: true });
    expect(() => perpsOrderFit(MARKET, order({ type: "limit", limitPrice: "cheap" }), held({}), quoted)).toThrow(InvalidArgumentError);
  });

  it("takes an order of any type that closes an isolated position or less, grows it, or meets a cross one", () => {
    for (const fits of [order({ size: "0.5" }), order({ size: "0.2" }), order({ side: "buy" })]) expect(perpsOrderFit(MARKET, fits, held({}))).toEqual({ ok: true });
    expect(perpsOrderFit(MARKET, order({}), held({ marginMode: "cross" }))).toEqual({ ok: true });
    expect(perpsOrderFit(MARKET, order({}), null)).toEqual({ ok: true });
  });

  it("refuses a reduce-only market or limit order for more than the position holds, isolated or cross: the engine tests either for a fill as it arrives (reduce_only_ok)", () => {
    for (const marginMode of ["isolated", "cross"] as const) {
      for (const type of ["market", "limit"] as const) {
        expect(perpsOrderFit(MARKET, order({ type, reduceOnly: true }), held({ marginMode }))).toEqual({ ok: false, reason: "reduce-only-above", held: "0.5" });
        expect(perpsOrderFit(MARKET, order({ type, reduceOnly: true, size: "0.5" }), held({ marginMode }))).toEqual({ ok: true });
        expect(perpsOrderFit(MARKET, order({ type, reduceOnly: true, size: "0.5001" }), held({ marginMode }))).toEqual({ ok: false, reason: "reduce-only-above", held: "0.5" });
      }
    }
    expect(perpsOrderFit(MARKET, order({ side: "buy", reduceOnly: true, size: "0.3" }), held({ side: "short", size: "0.25" }))).toEqual({ ok: false, reason: "reduce-only-above", held: "0.25" });
  });

  it("takes a reduce-only stop of any size against a position: it rests, and fills for what the position holds when it fires", () => {
    expect(perpsOrderFit(MARKET, order({ type: "stop", reduceOnly: true, size: "3" }), held({}))).toEqual({ ok: true });
  });

  it("refuses a reduce-only order with nothing on the other side to shrink, of any type", () => {
    for (const type of ["market", "limit", "stop"] as const) {
      expect(perpsOrderFit(MARKET, order({ type, reduceOnly: true }), null)).toEqual({ ok: false, reason: "reduce-only-nothing" });
      expect(perpsOrderFit(MARKET, order({ type, reduceOnly: true, side: "buy" }), held({}))).toEqual({ ok: false, reason: "reduce-only-nothing" });
      expect(perpsOrderFit(MARKET, order({ type, reduceOnly: true }), held({ size: "0" }))).toEqual({ ok: false, reason: "reduce-only-nothing" });
    }
  });

  it("throws on a size that is no decimal, as the other rules do", () => {
    expect(() => perpsOrderFit(MARKET, order({ size: "half" }), held({}))).toThrow(InvalidArgumentError);
  });
});

describe("perpsReverse", () => {
  const held = (over: Partial<Pick<PerpsPosition, "side" | "size" | "marginMode">>) => ({ side: "long", size: "0.25", marginMode: "cross", ...over }) as const satisfies Pick<PerpsPosition, "side" | "size" | "marginMode">;

  it("is the position's closing side and its own size, which each of the two orders carries", () => {
    expect(perpsReverse(MARKET, held({}))).toEqual({ ok: true, side: "sell", size: "0.25" });
    expect(perpsReverse(MARKET, held({ side: "short", size: "0.0001" }))).toEqual({ ok: true, side: "buy", size: "0.0001" });
  });

  it("is refused for an isolated position, one no single order closes, and nothing held", () => {
    expect(perpsReverse(MARKET, held({ marginMode: "isolated" }))).toEqual({ ok: false, reason: "isolated" });
    expect(perpsReverse(MARKET, held({ size: MARKET.maxOrderSize }))).toEqual({ ok: true, side: "sell", size: MARKET.maxOrderSize });
    expect(perpsReverse(MARKET, held({ size: "10.0001" }))).toEqual({ ok: false, reason: "above-max" });
    expect(perpsReverse(MARKET, held({ size: "0" }))).toEqual({ ok: false, reason: "flat" });
    expect(perpsReverse(MARKET, held({ size: "0", marginMode: "isolated" }))).toEqual({ ok: false, reason: "flat" });
  });

  it("throws on a size no position read states", () => {
    expect(() => perpsReverse(MARKET, held({ size: "abc" }))).toThrow(InvalidArgumentError);
  });
});

describe("perpsQuotedPrice", () => {
  const curve = stepped(MARKET, [{ maxSize: "1", bid: "99990", ask: "100010" }, { maxSize: "3", bid: "99950", ask: "100050" }]);

  it("is the curve's price for the size: its ask for a buy, its bid for a sell", () => {
    expect(perpsQuotedPrice(MARKET, "buy", "0.5", curve)).toBe("100010");
    expect(perpsQuotedPrice(MARKET, "sell", "1", curve)).toBe("99990");
    expect(perpsQuotedPrice(MARKET, "buy", "1.0001", curve)).toBe("100050");
    expect(perpsQuotedPrice(MARKET, "sell", "3", curve)).toBe("99950");
  });

  it("is nothing past the curve's largest size, or without a curve", () => {
    expect(perpsQuotedPrice(MARKET, "buy", "3.0001", curve)).toBeNull();
    expect(perpsQuotedPrice(MARKET, "sell", "0.001")).toBeNull();
  });
});

describe("the rules a page applies to a market read", () => {
  it("settles a typed size to whole lots, or says why it is no order", () => {
    expect(perpsOrderSize(MARKET, "0.12345678")).toEqual({ ok: true, size: "0.1234" });
    expect(perpsOrderSize(MARKET, "10")).toEqual({ ok: true, size: "10" });
    expect([perpsOrderSize(MARKET, "0.00005"), perpsOrderSize(MARKET, "10.0001"), perpsOrderSize(MARKET, "1,5")]).toEqual([{ ok: false, reason: "zero" }, { ok: false, reason: "above-max" }, { ok: false, reason: "malformed" }]);
  });

  it("values a size at a price, and its initial margin rounded up", () => {
    expect(perpsNotional(MARKET, "1", "100000")).toBe("100000");
    expect(perpsNotional(MARKET, "0.0001", "63680.96")).toBe("6.368096");
    expect(perpsInitialMargin(MARKET, "1", "100000")).toBe("5000");
    // 6 368 096 atoms at 5 % is 318 404.8: a requirement is never rounded in the payer's favour.
    expect(perpsInitialMargin(MARKET, "0.0001", "63680.96")).toBe("0.318405");
    expect(perpsInitialMargin(MARKET, "0", "100000")).toBe("0");
  });

  it("states the largest order free collateral margins, capped at the market's largest", () => {
    expect(perpsMaxSize(MARKET, "5000", "100000")).toBe("1");
    expect(perpsMaxSize(MARKET, "4999.999999", "100000")).toBe("0.9999");
    expect(perpsMaxSize(MARKET, "1000000", "100000")).toBe("10");
    expect([perpsMaxSize(MARKET, "0", "100000"), perpsMaxSize(MARKET, "-12.5", "100000")]).toEqual(["0", "0"]);
    const largest = perpsMaxSize(MARKET, "777.77", "63680.96");
    expect(largest).toBe("0.2442");
    expect([compareDecimals(perpsInitialMargin(MARKET, largest, "63680.96"), "777.77"), compareDecimals(perpsInitialMargin(MARKET, "0.2443", "63680.96"), "777.77")]).toEqual([-1, 1]);
  });

  it("weighs an order that fills now against the mark, as the engine's test for a fill does", () => {
    // A lot is 10,000,000 atoms at the mark: 500,000 of margin, and a buy at 100,010 gives up 1,000 more against it.
    expect(perpsMaxSize(MARKET, "5000", "100010", "buy")).toBe("0.998");
    expect(perpsMaxSize(MARKET, "5000", "99990", "sell")).toBe("0.998");
    // 9,980 lots cost 4,999.98 and one more 5,000.481: the engine admits the first and refuses the second.
    // The margin alone at the fill's price, a resting order's rule, would state 19 lots more.
    expect(perpsMaxSize(MARKET, "5000", "100010")).toBe("0.9999");
    // A fill on the mark's good side is credited what it gains.
    expect(perpsMaxSize(MARKET, "5000", "99990", "buy")).toBe("1.002");
    expect(perpsMaxSize(MARKET, "1000000", "1", "buy")).toBe("10");
    expect(perpsMaxSize(MARKET, "0", "100010", "buy")).toBe("0");
  });

  it("turns a slippage into an order's worst price on the price grid", () => {
    expect(perpsWorstPrice(MARKET, "buy", "100010", "0.5")).toBe("100510.05");
    expect(perpsWorstPrice(MARKET, "sell", "99990", "0.5")).toBe("99490.05");
    expect(perpsWorstPrice(MARKET, "buy", "100010", "0")).toBe("100010");
  });

  it("throws on figures no market read or form states", () => {
    expect(() => perpsNotional(MARKET, "abc", "1")).toThrow(InvalidArgumentError);
    expect(() => perpsNotional(MARKET, "1", "-1")).toThrow(InvalidArgumentError);
    expect(() => perpsMaxSize(MARKET, "plenty", "1")).toThrow(InvalidArgumentError);
    expect(() => perpsWorstPrice(MARKET, "buy", "0", "0.5")).toThrow(InvalidArgumentError);
    expect(() => perpsWorstPrice(MARKET, "buy", "100", "-1")).toThrow(InvalidArgumentError);
    expect(() => perpsOrderSize({ ...MARKET, lotSize: "0.3" }, "1")).toThrow(InvalidArgumentError);
    expect(() => perpsInitialMargin({ ...MARKET, initialMarginPercent: "5.00001" }, "1", "1")).toThrow(InvalidArgumentError);
  });
});

describe("a cross position at the leverage the account set", () => {
  it("turns a leverage into the rate it asks for, rounded up to a whole part per million as the engine's leverage_ppm does", () => {
    // 100 x 1,000,000 over the hundredths: 3x is 333,333.33 and 7x is 142,857.14, each rounded up.
    expect([leveragePpm(100n), leveragePpm(200n), leveragePpm(300n), leveragePpm(500n), leveragePpm(700n), leveragePpm(1_250n), leveragePpm(2_000n), leveragePpm(3_333n)]).toEqual([1_000_000n, 500_000n, 333_334n, 200_000n, 142_858n, 80_000n, 50_000n, 30_004n]);
  });

  it("asks one part in the leverage of the position's value, never less than the market's own rate", () => {
    // 1 BTC at $100,000 is 100,000,000,000 atoms. At 5x a fifth of it; at 3x 333,334 ppm of it, not a third.
    expect(perpsInitialMargin(MARKET, "1", "100000", "5")).toBe("20000");
    expect(perpsInitialMargin(MARKET, "1", "100000", "3")).toBe("33333.4");
    expect(perpsInitialMargin(MARKET, "1", "100000", "7")).toBe("14285.8");
    expect(perpsInitialMargin(MARKET, "1", "100000", "12.5")).toBe("8000");
    expect(perpsInitialMargin(MARKET, "1", "100000", "1")).toBe("100000");
    // One lot at $63,680.96 is 6,368,096 atoms: at 333,334 ppm 2,122,702.91, rounded up to the atom.
    expect(perpsInitialMargin(MARKET, "0.0001", "63680.96", "3")).toBe("2.122703");
    // The market's largest, a leverage past it and none set all ask the market's own 5%.
    expect([perpsInitialMargin(MARKET, "1", "100000", "20"), perpsInitialMargin(MARKET, "1", "100000", "50"), perpsInitialMargin(MARKET, "1", "100000", null), perpsInitialMargin(MARKET, "1", "100000")]).toEqual(["5000", "5000", "5000", "5000"]);
    // 3% is 33.33x to two places, which asks 30,004 ppm: a leverage set at the largest is a hair over none set.
    const odd: PerpsMarket = { ...MARKET, initialMarginPercent: "3", maxLeverage: "33.33" };
    expect([perpsInitialMargin(odd, "1", "100000"), perpsInitialMargin(odd, "1", "100000", "33.33")]).toEqual(["3000", "3000.4"]);
  });

  it("holds what the engine's own tests hold", () => {
    // `perps/crates/engine/src/tests.rs`: a 10x market, $10 a lot. $1,000 of position asks $100, and $500 at 2x;
    // $7,000 asks $700 at 10x, $875 at 8x and $1,400 at 5x.
    const tenth: PerpsMarket = { ...MARKET, initialMarginPercent: "10", maxLeverage: "10" };
    expect([perpsInitialMargin(tenth, "0.01", "100000"), perpsInitialMargin(tenth, "0.01", "100000", "2")]).toEqual(["100", "500"]);
    expect([perpsInitialMargin(tenth, "0.07", "100000", "10"), perpsInitialMargin(tenth, "0.07", "100000", "8"), perpsInitialMargin(tenth, "0.07", "100000", "5")]).toEqual(["700", "875", "1400"]);
    // With $1,000 at 2x, bought 1,000 atoms a lot over the mark: a lot costs 5,000,000 of margin and 1,000 given up,
    // so 199 lots fit and 200 do not. The engine fills 100 and refuses 300.
    expect(perpsMaxSize(tenth, "1000", "100010", "buy", "2")).toBe("0.0199");
  });

  it("states the largest cross order at the leverage, by the engine's test for a fill", () => {
    // Resting, at its own price: 33,333.4 margins exactly one BTC at 3x, and an atom less does not.
    expect(perpsMaxSize(MARKET, "33333.4", "100000", undefined, "3")).toBe("1");
    expect(perpsMaxSize(MARKET, "33333.399999", "100000", undefined, "3")).toBe("0.9999");
    // Filling now at 5x: a lot is 2,000,000 atoms of margin at the mark, and a buy at 100,010 gives up 1,000 more.
    // 2,498 lots cost 4,998.498 and 2,499 cost 5,000.499: the engine admits the first and refuses the second.
    expect(perpsMaxSize(MARKET, "5000", "100010", "buy", "5")).toBe("0.2498");
    expect(perpsMaxSize(MARKET, "5000", "99990", "sell", "5")).toBe("0.2498");
    expect(perpsMaxSize(MARKET, "5000", "99990", "buy", "5")).toBe("0.2501");
    // A lot at $63,680.96 asks 909,733.46 atoms at 7x (142,858 ppm): 777.77 margins 854 of them.
    const largest = perpsMaxSize(MARKET, "777.77", "63680.96", undefined, "7");
    expect(largest).toBe("0.0854");
    expect([compareDecimals(perpsInitialMargin(MARKET, largest, "63680.96", "7"), "777.77"), compareDecimals(perpsInitialMargin(MARKET, "0.0855", "63680.96", "7"), "777.77")]).toEqual([-1, 1]);
    // No leverage set, the market's largest and one past it are the market's own rate; the largest order still caps it.
    expect([perpsMaxSize(MARKET, "5000", "100000", undefined, null), perpsMaxSize(MARKET, "5000", "100000", undefined, "20"), perpsMaxSize(MARKET, "5000", "100000", undefined, "50")]).toEqual(["1", "1", "1"]);
    expect(perpsMaxSize(MARKET, "100000000", "100000", undefined, "1")).toBe("10");
    expect(perpsMaxSize(MARKET, "0", "100000", "buy", "5")).toBe("0");
  });

  it("reads a leverage as the engine holds one, in hundredths, within the market", () => {
    expect([leverageHundredths("5", 50_000n), leverageHundredths("12.5", 50_000n), leverageHundredths("1", 50_000n), leverageHundredths(" 20.00 ", 50_000n), leverageHundredths("7.25", 50_000n)]).toEqual([500n, 1_250n, 100n, 2_000n, 725n].map((hundredths) => ({ ok: true, hundredths })));
    expect([leverageHundredths("0.99", 50_000n), leverageHundredths("20.01", 50_000n), leverageHundredths("33.34", 30_000n)]).toEqual([{ ok: false, reason: "below-min" }, { ok: false, reason: "above-max" }, { ok: false, reason: "above-max" }]);
    expect(leverageHundredths("33.33", 30_000n)).toEqual({ ok: true, hundredths: 3_333n });
    for (const unreadable of ["5.001", "0", "-5", "5x", "", 5, null, undefined]) expect(leverageHundredths(unreadable, 50_000n)).toEqual({ ok: false, reason: "malformed" });
  });

  it("throws on a leverage the engine could not hold", () => {
    for (const leverage of ["abc", "0", "-2", "3.333", ""]) {
      expect(() => perpsInitialMargin(MARKET, "1", "100000", leverage)).toThrow(InvalidArgumentError);
      expect(() => perpsMaxSize(MARKET, "5000", "100000", undefined, leverage)).toThrow(InvalidArgumentError);
    }
  });
});

describe("an order sized by its value in the collateral", () => {
  // The three listed markets at prices on their own grids: 10,000, 1,000 and 100 lots to the unit, over 6 decimals.
  const ETH: PerpsMarket = { ...MARKET, id: 1, symbol: "ETH-PERP", baseSymbol: "ETH", lotSize: "0.001", maxOrderSize: "250" };
  const SOL: PerpsMarket = { ...MARKET, id: 2, symbol: "SOL-PERP", baseSymbol: "SOL", lotSize: "0.01", maxOrderSize: "5000" };
  const curve = stepped(MARKET, [{ maxSize: "1", bid: "99990", ask: "100010" }, { maxSize: "3", bid: "99950", ask: "100050" }]);

  it("is the most whole lots the value buys at the price, rounded down and never up", () => {
    expect(perpsSizeForNotional(MARKET, "1000", "100000")).toEqual({ ok: true, size: "0.01", price: "100000" });
    // A lot is 10 at 100,000: 1,009.99 is 100.999 lots.
    expect(perpsSizeForNotional(MARKET, "1009.99", "100000")).toEqual({ ok: true, size: "0.01", price: "100000" });
    expect(perpsSizeForNotional(MARKET, "1010", "100000")).toMatchObject({ size: "0.0101" });
    // A lot is 6.368096 at 63,680.96: exactly that buys one, an atom less none, and 100 buys 15.7.
    expect(perpsSizeForNotional(MARKET, "6.368096", "63680.96")).toMatchObject({ size: "0.0001" });
    expect(perpsSizeForNotional(MARKET, "6.368095", "63680.96")).toEqual({ ok: false, reason: "below-lot" });
    expect(perpsSizeForNotional(MARKET, "100", "63680.96")).toMatchObject({ size: "0.0015" });
    // Places past the collateral's atom buy nothing.
    expect(perpsSizeForNotional(MARKET, "6.3680959999", "63680.96")).toEqual({ ok: false, reason: "below-lot" });
  });

  it("never comes to more than was typed, and one lot more would, at each market's lot", () => {
    const cases: readonly (readonly [PerpsMarket, string, string, string, string])[] = [
      [MARKET, "63973.55", "100", "0.0015", "0.0016"],
      [ETH, "1808.508", "100", "0.055", "0.056"],
      [SOL, "75.3801", "100", "1.32", "1.33"],
      [MARKET, "63973.55", "25000.5", "0.3907", "0.3908"],
      [ETH, "1808.508", "25000.5", "13.823", "13.824"],
      [SOL, "75.3801", "25000.5", "331.65", "331.66"],
    ];
    for (const [market, price, notional, size, next] of cases) {
      expect(perpsSizeForNotional(market, notional, price)).toEqual({ ok: true, size, price });
      expect([compareDecimals(perpsNotional(market, size, price), notional), compareDecimals(perpsNotional(market, next, price), notional)]).toEqual([-1, 1]);
    }
  });

  it("says why a value is no order", () => {
    expect([perpsSizeForNotional(MARKET, "abc", "100000"), perpsSizeForNotional(MARKET, "-5", "100000"), perpsSizeForNotional(MARKET, "", "100000"), perpsSizeForNotional(MARKET, "1,5", "100000")]).toEqual(Array(4).fill({ ok: false, reason: "malformed" }));
    expect([perpsSizeForNotional(MARKET, "0", "100000"), perpsSizeForNotional(MARKET, "0.0000001", "100000")]).toEqual(Array(2).fill({ ok: false, reason: "zero" }));
    expect(perpsSizeForNotional(MARKET, "9.999999", "100000")).toEqual({ ok: false, reason: "below-lot" });
    // The largest order is 10 BTC: 1,000,000 at 100,000, and one lot's 10 more is past it.
    expect(perpsSizeForNotional(MARKET, "1000009.99", "100000")).toMatchObject({ size: "10" });
    expect(perpsSizeForNotional(MARKET, "1000010", "100000")).toEqual({ ok: false, reason: "above-max" });
    expect([perpsSizeForNotional(SOL, "376900.5", "75.3801"), perpsSizeForNotional(SOL, "376901.26", "75.3801")]).toEqual([{ ok: true, size: "5000", price: "75.3801" }, { ok: false, reason: "above-max" }]);
    expect([perpsSizeForNotional(MARKET, "1000", null), perpsSizeForNotional(MARKET, "1000", "0"), perpsSizeForNotional(MARKET, "1000", "0.004")]).toEqual(Array(3).fill({ ok: false, reason: "no-price" }));
    // What was typed is read before the price is asked for.
    expect(perpsSizeForNotional(MARKET, "abc", null)).toEqual({ ok: false, reason: "malformed" });
    expect(() => perpsSizeForNotional(MARKET, "1000", "dear")).toThrow(InvalidArgumentError);
    expect(() => perpsSizeForNotional({ ...MARKET, lotSize: "0.3" }, "1000", "100000")).toThrow(InvalidArgumentError);
  });

  it("counts a market order at the maker's price for the size it comes to", () => {
    // A lot is 10.001 at the 100,010 ask and 9.999 at the 99,990 bid.
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "50005", curve)).toEqual({ ok: true, size: "0.5", price: "100010" });
    expect(perpsQuotedSizeForNotional(MARKET, "sell", "50005", curve)).toEqual({ ok: true, size: "0.5001", price: "99990" });
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "100010", curve)).toEqual({ ok: true, size: "1", price: "100010" });
    // Past the first step's 1 BTC the second's price counts: 10.005 a lot to buy, 9.995 to sell.
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "200100", curve)).toEqual({ ok: true, size: "2", price: "100050" });
    expect(perpsQuotedSizeForNotional(MARKET, "sell", "100000", curve)).toEqual({ ok: true, size: "1.0005", price: "99950" });
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "300150", curve)).toEqual({ ok: true, size: "3", price: "100050" });
    for (const [side, notional] of [["buy", "50005"], ["sell", "50005"], ["buy", "200100"], ["sell", "100000"], ["buy", "100030"]] as const) {
      const sized = perpsQuotedSizeForNotional(MARKET, side, notional, curve);
      if (!sized.ok) throw new Error("no size");
      expect(perpsQuotedPrice(MARKET, side, sized.size, curve)).toBe(sized.price);
      expect(compareDecimals(perpsNotional(MARKET, sized.size, sized.price), notional)).toBeLessThanOrEqual(0);
    }
  });

  it("takes the most lots the value buys where a dearer price starts past them", () => {
    // 100,030 is 1.0002 BTC at 100,010, more than that price holds, and 0.9998 BTC at the next one's 100,050.
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "100030", curve)).toEqual({ ok: true, size: "1", price: "100010" });
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "100060.004", curve)).toEqual({ ok: true, size: "1", price: "100010" });
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "100060.005", curve)).toEqual({ ok: true, size: "1.0001", price: "100050" });
  });

  it("says why a value is no market order", () => {
    expect([perpsQuotedSizeForNotional(MARKET, "buy", "x", curve), perpsQuotedSizeForNotional(MARKET, "buy", "0", curve), perpsQuotedSizeForNotional(MARKET, "buy", "10", curve)]).toEqual([{ ok: false, reason: "malformed" }, { ok: false, reason: "zero" }, { ok: false, reason: "below-lot" }]);
    // The curve ends at 3 BTC, which 4 BTC's worth is past while still an order the market takes: no price for it.
    // 11 BTC is more than the market's largest.
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "400200", curve)).toEqual({ ok: false, reason: "no-price" });
    expect(perpsQuotedSizeForNotional(MARKET, "buy", "1100550", curve)).toEqual({ ok: false, reason: "above-max" });
    expect(perpsQuotedSizeForNotional(MARKET, "sell", "1000")).toEqual({ ok: false, reason: "no-price" });
    // A curve that prices more than the market's largest order is still held to it.
    expect(perpsQuotedSizeForNotional({ ...MARKET, maxOrderSize: "0.5" }, "buy", "60006", curve)).toEqual({ ok: false, reason: "above-max" });
  });
});

describe("isolated margin", () => {
  // The engine's own test market (`perps/crates/engine/src/tests.rs`): 10 % to open, 5 % to stay open.
  const TEN = { ...MARKET, initialMarginPercent: "10", maintenanceMarginPercent: "5", maxLeverage: "10" };

  it("sets aside an order's value at the mark over the leverage, rounded up, and what its fill gives up against the mark", () => {
    // 0.01 BTC is 1,000 at the 100,000 mark: a tenth of it, and the 10 a unit a buy at 100,010 gives up.
    expect(perpsIsolatedMargin(MARKET, "buy", "0.01", "100010", "10")).toBe("100.1");
    expect(perpsIsolatedMargin(MARKET, "sell", "0.01", "99990", "10")).toBe("100.1");
    // A fill on the mark's good side gives nothing up, and is credited nothing.
    expect([perpsIsolatedMargin(MARKET, "buy", "0.01", "99990", "10"), perpsIsolatedMargin(MARKET, "sell", "0.01", "100010", "10"), perpsIsolatedMargin(MARKET, "buy", "0.01", "100000", "10")]).toEqual(["100", "100", "100"]);
    // One lot is 10 at the mark: a third of it is 3 333 333.33 atoms, never rounded in the position's disfavour.
    expect(perpsIsolatedMargin(MARKET, "buy", "0.0001", "100000", "3")).toBe("3.333334");
    expect(perpsIsolatedMargin(MARKET, "buy", "0.01", "100010", "2.5")).toBe("400.1");
    expect(perpsIsolatedMargin(MARKET, "buy", "0.01", "100010", "0.5")).toBe("2000.1");
    expect(perpsIsolatedMargin(MARKET, "buy", "0", "100010", "10")).toBe("0");
  });

  it("covers the engine's test for a fill at the market's largest leverage", () => {
    // The engine holds the position to its initial margin at the mark after what the fill gave up: 5,000 for 1 BTC,
    // and the 10 a fill at 100,010 or 99,990 gives up against the 100,000 mark.
    const needed = perpsInitialMargin(MARKET, "1", MARKET.markPrice);
    expect(needed).toBe("5000");
    expect(perpsIsolatedMargin(MARKET, "buy", "1", "100000", "20")).toBe(needed);
    expect([perpsIsolatedMargin(MARKET, "buy", "1", "100010", "20"), perpsIsolatedMargin(MARKET, "sell", "1", "99990", "20")]).toEqual(["5010", "5010"]);
    // A worst price half a percent past the ask covers a fill anywhere up to it.
    expect(perpsIsolatedMargin(MARKET, "buy", "1", perpsWorstPrice(MARKET, "buy", "100010", "0.5"), "20")).toBe("5510.05");
  });

  it("refuses a leverage above the market's largest, and one that is no positive decimal", () => {
    expect(() => perpsIsolatedMargin(MARKET, "buy", "1", "100000", "20.01")).toThrow(InvalidArgumentError);
    expect(() => perpsIsolatedMargin(TEN, "buy", "1", "100000", "11")).toThrow(InvalidArgumentError);
    expect(() => perpsIsolatedMargin(MARKET, "buy", "1", "100000", "0")).toThrow(InvalidArgumentError);
    expect(() => perpsIsolatedMargin(MARKET, "buy", "1", "100000", "ten")).toThrow(InvalidArgumentError);
    // 3 % to open allows 33.33, the rate's inverse rounded down to two places, as the market read states it.
    const three = { ...MARKET, initialMarginPercent: "3", maxLeverage: "33.33" };
    expect(perpsIsolatedMargin(three, "buy", "1", "100000", "33.33")).toBe("3000.300031");
    expect(() => perpsIsolatedMargin(three, "buy", "1", "100000", "33.34")).toThrow(InvalidArgumentError);
    expect(() => perpsMaxIsolatedSize(MARKET, "1000", "buy", "100000", "21")).toThrow(InvalidArgumentError);
    expect(() => perpsMaxIsolatedSize(MARKET, "plenty", "buy", "100000", "20")).toThrow(InvalidArgumentError);
  });

  it("states the largest isolated order free collateral margins at a leverage, capped at the market's largest", () => {
    // A lot bought at 100,010 at ten times sets 1,001,000 atoms aside: 1,000 of collateral carries 999 of them.
    const largest = perpsMaxIsolatedSize(MARKET, "1000", "buy", "100010", "10");
    expect(largest).toBe("0.0999");
    expect([compareDecimals(perpsIsolatedMargin(MARKET, "buy", largest, "100010", "10"), "1000"), compareDecimals(perpsIsolatedMargin(MARKET, "buy", "0.1", "100010", "10"), "1000")]).toEqual([-1, 1]);
    // What exactly fits is offered, and one atom less is a lot less.
    expect([perpsMaxIsolatedSize(MARKET, "5010", "buy", "100010", "20"), perpsMaxIsolatedSize(MARKET, "5009.999999", "buy", "100010", "20")]).toEqual(["1", "0.9999"]);
    expect(perpsMaxIsolatedSize(MARKET, "5010", "sell", "99990", "20")).toBe("1");
    expect(perpsMaxIsolatedSize(MARKET, "1000", "sell", "100010", "10")).toBe("0.1");
    expect(perpsMaxIsolatedSize(MARKET, "1000000", "buy", "100010", "2")).toBe("10");
    expect([perpsMaxIsolatedSize(MARKET, "0", "buy", "100010", "10"), perpsMaxIsolatedSize(MARKET, "-12.5", "buy", "100010", "10")]).toEqual(["0", "0"]);
  });

  it("estimates a liquidation price by the engine's formula, to the atom", () => {
    // The numbers `a_liquidation_price_is_where_an_isolated_position_stops_holding` pins on the engine's side: 100 lots
    // bought at 10 001 000 atoms a lot with $200 are liquidated under 8 422 106, and sold at 9 999 000 over 11 427 619.
    expect(liquidationPriceAtoms("buy", 100n, 100n * 10_001_000n, 200_000_000n, 50_000n)).toBe(8_422_106n);
    expect(liquidationPriceAtoms("sell", 100n, 100n * 9_999_000n, 200_000_000n, 50_000n)).toBe(11_427_619n);
    expect(perpsLiquidationPrice(TEN, "buy", "0.01", "100010", "200")).toBe("84221.06");
    expect(perpsLiquidationPrice(TEN, "sell", "0.01", "99990", "200")).toBe("114276.19");
    // More margin moves it away; a long whose margin is its whole cost has none.
    expect(perpsLiquidationPrice(TEN, "buy", "0.01", "100010", "500")).toBe("52642.11");
    expect(perpsLiquidationPrice(TEN, "buy", "0.01", "100010", "1000.1")).toBeNull();
    expect(perpsLiquidationPrice(TEN, "sell", "0.01", "99990", "1000")).toBe("190466.66");
    expect(() => perpsLiquidationPrice(TEN, "buy", "0.01", "100010", "lots")).toThrow(InvalidArgumentError);
  });

  it("estimates an opening order's liquidation from the margin its fill leaves behind the position, not the margin its worst price set aside", () => {
    // 0.01 BTC bought at 100,010 at 10x holds 100.1: a tenth of 1,000 at the mark and the 10 a unit the fill gave up.
    // The press set 105.1 aside for a fill as far as 100,510, and the engine kept the 5 back.
    expect(perpsIsolatedMargin(TEN, "buy", "0.01", "100510", "10")).toBe("105.1");
    expect(perpsOpenLiquidationPrice(TEN, "buy", "0.01", "100010", "10")).toBe(perpsLiquidationPrice(TEN, "buy", "0.01", "100010", "100.1"));
    expect(perpsOpenLiquidationPrice(TEN, "buy", "0.01", "100010", "10")).not.toBe(perpsLiquidationPrice(TEN, "buy", "0.01", "100010", "105.1"));
    expect(perpsOpenLiquidationPrice(TEN, "sell", "0.01", "99990", "10")).toBe(perpsLiquidationPrice(TEN, "sell", "0.01", "99990", "100.1"));
    expect(() => perpsOpenLiquidationPrice(TEN, "buy", "0.01", "100010", "11")).toThrow(InvalidArgumentError);
  });

  it("moves a position's liquidation price with its margin, within an atom a lot of the engine's", () => {
    const long: PerpsPosition = { market: 0, symbol: "BTC-PERP", baseSymbol: "BTC", side: "long", size: "0.01", entryPrice: "100010", markPrice: "100000", unrealizedPnl: "-0.1", notional: "1000", marginMode: "isolated", margin: "200", leverage: "5", liquidationPrice: "84221.06", returnOnMarginPercent: "-0.05", marginBehind: "200", removableMargin: "99.9", trade: null };
    // `margin_is_added_and_taken_out_within_limits`: $300 more brings the engine's price to 5 264 211 atoms a lot.
    expect(perpsAdjustedLiquidationPrice(TEN, long, "add", "300")).toBe("52642.12");
    expect(perpsAdjustedLiquidationPrice(TEN, long, "remove", "99.9")).toBe("94736.85");
    expect(perpsAdjustedLiquidationPrice(TEN, long, "add", "0")).toBe("84221.06");
    expect(perpsAdjustedLiquidationPrice(TEN, long, "add", "900")).toBeNull();
    const short: PerpsPosition = { ...long, side: "short", entryPrice: "99990", liquidationPrice: "114276.19" };
    expect(perpsAdjustedLiquidationPrice(TEN, short, "add", "300")).toBe("142847.61");
    expect(perpsAdjustedLiquidationPrice(TEN, short, "remove", "100")).toBe("104752.38");
    // Nothing to state for a cross position, or for one the engine states no price for.
    expect(perpsAdjustedLiquidationPrice(TEN, { ...long, marginMode: "cross", margin: "0", leverage: null, liquidationPrice: null }, "add", "10")).toBeNull();
    expect(perpsAdjustedLiquidationPrice(TEN, { ...long, liquidationPrice: null }, "remove", "10")).toBeNull();
  });
});

describe("return on margin", () => {
  const CROSS = { isolated: false, margin: 0n, settledPnl: null };
  // 0.01 BTC opened at $100,000: a cost of $1,000, on a market that opens at 5%.
  const COST = 100n * 10_000_000n;
  const RATE = 50_000n;

  it("measures a cross position against what its cost needed to open at the account's leverage", () => {
    // 5x asks a fifth, $200: $48 made is 24%, and a loss reads negative.
    expect(marginBehindAtoms(CROSS, COST, RATE, 500n)).toBe(200_000_000n);
    expect(returnOnMarginHundredths(48_000_000n, 200_000_000n)).toBe(2_400n);
    expect(returnOnMarginHundredths(-48_000_000n, 200_000_000n)).toBe(-2_400n);
    // No leverage set is the market's own rate, and one above the market's largest changes nothing.
    expect(marginBehindAtoms(CROSS, COST, RATE, null)).toBe(50_000_000n);
    expect(marginBehindAtoms(CROSS, COST, RATE, 5_000n)).toBe(50_000_000n);
    expect(crossInitialPpmOf(RATE, 5_000n)).toBe(RATE);
    // 3x is held at 33.3334%, rounded up to the atom, as the engine counts it.
    expect(marginBehindAtoms(CROSS, COST + 1n, RATE, 300n)).toBe(333_334_001n);
  });

  it("measures an isolated position against its margin before the profit settled into it", () => {
    // $200 set aside, $30 of a $48 profit already paid into it: still measured against $200, whatever the account's cross leverage.
    expect(marginBehindAtoms({ isolated: true, margin: 230_000_000n, settledPnl: 30_000_000n }, COST, RATE, 2_000n)).toBe(200_000_000n);
    // A settled loss came out of the margin.
    expect(marginBehindAtoms({ isolated: true, margin: 170_000_000n, settledPnl: -30_000_000n }, COST, RATE, null)).toBe(200_000_000n);
    // An engine that does not say how much is settled leaves it unstated.
    expect(marginBehindAtoms({ isolated: true, margin: 230_000_000n, settledPnl: null }, COST, RATE, null)).toBeNull();
  });

  it("never counts an isolated margin as less than the cost needs at the market's own rate", () => {
    // Up $250, all settled, and the owner took $190 of it out of the $450 bucket: $10 would read 2,500%.
    expect(marginBehindAtoms({ isolated: true, margin: 260_000_000n, settledPnl: 250_000_000n }, COST, RATE, null)).toBe(50_000_000n);
    // More taken out than was set aside reads the same way, never as no return or a negative margin.
    expect(marginBehindAtoms({ isolated: true, margin: 240_000_000n, settledPnl: 250_000_000n }, COST, RATE, null)).toBe(50_000_000n);
    expect(returnOnMarginHundredths(250_000_000n, 50_000_000n)).toBe(50_000n);
  });

  it("rounds half-up to a hundredth of a percent and states none over no margin", () => {
    expect(returnOnMarginHundredths(1n, 80_000n)).toBe(0n);
    expect(returnOnMarginHundredths(1n, 20_000n)).toBe(1n);
    expect(returnOnMarginHundredths(-1n, 20_000n)).toBe(-1n);
    expect(returnOnMarginHundredths(48_000_000n, 0n)).toBeNull();
    expect(returnOnMarginHundredths(48_000_000n, -1n)).toBeNull();
  });
});

describe("the largest order beside a taker fee", () => {
  const FEE = { ...MARKET, takerFeePercent: "0.02" };
  const atoms = (value: string): bigint => {
    const [whole, part = ""] = value.split(".");
    return BigInt(`${whole}${part.padEnd(6, "0")}`);
  };

  it("keeps room for the fee beside the cross margin it offers", () => {
    // A whole BTC at 100,000 and 20x asks 5,000 of margin and 20 of fee at 2 bps.
    expect(perpsMaxSize(FEE, "5020", "100000")).toBe("1");
    expect(perpsMaxSize(FEE, "5019.999999", "100000")).toBe("0.9999");
    expect(perpsMaxSize(MARKET, "5019.999999", "100000")).toBe("1.0039");
    // A buy at 100,010 gives up 10 against the mark and pays 20.002 of fee.
    expect(perpsMaxSize(FEE, "5030.002", "100010", "buy")).toBe("1");
    expect(perpsMaxSize(FEE, "5030.001999", "100010", "buy")).toBe("0.9999");
    expect(perpsMaxSize({ ...FEE, takerFeePercent: null }, "5000", "100000")).toBe("1");
  });

  it("keeps room for the fee beside the isolated margin it offers, the margin itself unchanged", () => {
    expect(perpsMaxIsolatedSize(FEE, "5030.002", "buy", "100010", "20")).toBe("1");
    expect(perpsMaxIsolatedSize(FEE, "5030.001999", "buy", "100010", "20")).toBe("0.9999");
    expect(perpsIsolatedMargin(FEE, "buy", "1", "100010", "20")).toBe("5010");
  });

  it("reserves a sell's fee at the price shown, which a fill at the quote pays, not at its lower worst price", () => {
    // A short at a worst price of 99,490.05 and 20x sets 5,509.95 aside; the fill at the 99,990 bid pays 19.998 of fee
    // where the worst price would have reserved 19.89801.
    expect(perpsMaxIsolatedSize(FEE, "5529.948", "sell", "99490.05", "20", "99990")).toBe("1");
    expect(perpsMaxIsolatedSize(FEE, "5529.947999", "sell", "99490.05", "20", "99990")).toBe("0.9999");
    expect(perpsMaxIsolatedSize(FEE, "5529.947999", "sell", "99490.05", "20")).toBe("1");
    // A buy's worst price is the higher, so its quote changes nothing.
    expect(perpsMaxIsolatedSize(FEE, "5030.002", "buy", "100010", "20", "100000")).toBe("1");
  });

  it("takes one atom off where the two rounded-up amounts miss the estimate", () => {
    // 2,430 lots at 63,695.85 cost 777.000197 once each amount is rounded up, one atom past what is free.
    expect(perpsMaxSize(FEE, "777.000196", "63695.85")).toBe("0.2429");
    // 43,578 lots at 16,647.96 and 20x the same: 3,641.933702 against 3,641.933701.
    expect(perpsMaxIsolatedSize({ ...FEE, markPrice: "16647.96" }, "3641.933701", "buy", "16647.96", "20")).toBe("4.3577");
  });

  it("offers no size whose margin and rounded-up fee exceed what is free", () => {
    for (const [free, price] of [["777.77", "63680.96"], ["0.03", "100000"], ["13.371337", "99990.01"], ["5020.000001", "100000"]] as const) {
      const cross = perpsMaxSize(FEE, free, price);
      expect(atoms(perpsInitialMargin(FEE, cross, price)) + atoms(perpsTakerFee(FEE, cross, price)!)).toBeLessThanOrEqual(atoms(free));
      for (const side of ["buy", "sell"] as const) {
        const worst = perpsWorstPrice(FEE, side, price, "0.5");
        const isolated = perpsMaxIsolatedSize(FEE, free, side, worst, "7", price);
        const fee = perpsTakerFee(FEE, isolated, side === "buy" ? worst : price)!;
        expect(atoms(perpsIsolatedMargin(FEE, side, isolated, worst, "7")) + atoms(fee)).toBeLessThanOrEqual(atoms(free));
      }
    }
  });
});

describe("perpsFundingSecondsLeft", () => {
  it("counts the whole seconds to the turn of the UTC hour, when the engine charges funding", () => {
    const hour = Date.parse("2026-12-08T14:00:00.000Z");
    expect(perpsFundingSecondsLeft(hour)).toBe(3600);
    expect(perpsFundingSecondsLeft(hour + 1)).toBe(3599);
    expect(perpsFundingSecondsLeft(hour + 17 * 60_000 + 43_000)).toBe(42 * 60 + 17);
    expect(perpsFundingSecondsLeft(hour + 3_599_000)).toBe(1);
    expect(perpsFundingSecondsLeft(hour + 3_599_001)).toBe(0);
    expect(perpsFundingSecondsLeft(hour + 3_600_000)).toBe(3600);
  });

  it("refuses a time that is no finite number", () => {
    expect(() => perpsFundingSecondsLeft(Number.NaN)).toThrow();
  });
});

describe("perpsSizeSharePercent", () => {
  it("states a size as whole percent of the largest, rounded down in exact decimals, and full only at or past it", () => {
    expect(["", "0", "0.29", "0.5", "0.999", "1", "15"].map((size) => perpsSizeSharePercent(size, "1"))).toEqual([null, 0, 29, 50, 99, 100, 100]);
    expect(perpsSizeSharePercent("47275.28", "142.8")).toBe(100);
    expect(perpsSizeSharePercent("71.4", "142.8")).toBe(50);
  });

  it("states none for text that is no decimal, a negative size or a largest of zero", () => {
    expect([perpsSizeSharePercent(".", "1"), perpsSizeSharePercent("-1", "1"), perpsSizeSharePercent("1", "0")]).toEqual([null, null, null]);
  });
});

describe("perpsSpread", () => {
  it("states the $1,000 ask less its bid as a price", () => {
    expect(perpsSpread(MARKET)).toBe("20");
    expect(perpsSpread({ ...MARKET, bid: "63867.67", ask: "63880.45" })).toBe("12.78");
    expect(perpsSpread({ ...MARKET, bid: "100000", ask: "100000" })).toBe("0");
  });

  it("has nothing to state while the maker is not quoting, or its quote is crossed", () => {
    expect(perpsSpread({ ...MARKET, bid: null, ask: null })).toBeNull();
    expect(perpsSpread({ ...MARKET, bid: "100010", ask: "99990" })).toBeNull();
  });
});

describe("perpsMaxMarketSize", () => {
  // Two steps of the curve: past 1 BTC it asks 100 more a unit.
  const CHARGED = { ...MARKET, takerFeePercent: "0.02" };
  const curve = stepped(CHARGED, [{ maxSize: "1", bid: "99990", ask: "100010" }, { maxSize: "10", bid: "99890", ask: "100110" }]);
  const atoms = (value: string): bigint => {
    const [whole, part = ""] = value.split(".");
    return BigInt(`${whole}${part.padEnd(6, "0")}`);
  };
  // The engine's cross test for a buy filled at `price` from flat: margin at the mark, what the fill gives up, and the fee.
  const crossCost = (size: string, price: string): bigint =>
    atoms(perpsInitialMargin(CHARGED, size, CHARGED.markPrice)) + atoms(perpsNotional(CHARGED, size, price)) - atoms(perpsNotional(CHARGED, size, CHARGED.markPrice)) + atoms(perpsTakerFee(CHARGED, size, price)!);

  it("weighs a size past the first step at the step it is quoted in, and at the worst price that step allows", () => {
    const free = "8000";
    const most = perpsMaxMarketSize(CHARGED, free, "buy", "0.5", { mode: "cross" }, curve);
    expect(compareDecimals(most, "1")).toBe(1);
    expect(perpsQuotedPrice(CHARGED, "buy", most, curve)).toBe("100110");
    expect(crossCost(most, perpsWorstPrice(CHARGED, "buy", "100110", "0.5"))).toBeLessThanOrEqual(atoms(free));
    // Sized at the first step's quote, as the ticket did, the same collateral states a size the second step's fill refuses.
    const atFirst = perpsMaxSize(CHARGED, free, "100010", "buy");
    expect(perpsQuotedPrice(CHARGED, "buy", atFirst, curve)).toBe("100110");
    expect(crossCost(atFirst, "100110")).toBeGreaterThan(atoms(free));
  });

  it("takes the first step whole where the next step's worst price fits less than it", () => {
    // One unit costs 5,530.15 at the first step's worst price and 5,630.67 at the second's.
    expect(perpsMaxSize(CHARGED, "5600", perpsWorstPrice(CHARGED, "buy", "100110", "0.5"), "buy")).toBe("0.9945");
    expect(perpsMaxMarketSize(CHARGED, "5600", "buy", "0.5", { mode: "cross" }, curve)).toBe("1");
    expect(perpsMaxMarketSize(CHARGED, "5100", "buy", "0.5", { mode: "cross" }, curve)).toBe(perpsMaxSize(CHARGED, "5100", "100510.05", "buy"));
  });

  it("states the isolated size whose margin at the worst price and fee at the quote fit", () => {
    const most = perpsMaxMarketSize(CHARGED, "8000", "sell", "0.5", { mode: "isolated", leverage: "20" }, curve);
    const worst = perpsWorstPrice(CHARGED, "sell", perpsQuotedPrice(CHARGED, "sell", most, curve)!, "0.5");
    expect(atoms(perpsIsolatedMargin(CHARGED, "sell", most, worst, "20")) + atoms(perpsTakerFee(CHARGED, most, perpsQuotedPrice(CHARGED, "sell", most, curve)!)!)).toBeLessThanOrEqual(atoms("8000"));
  });

  it("leaves a later step's size to the earlier step that prices it", () => {
    // Both bids stay above the mark at their worst prices, so a unit asks 5,000 of margin at either. The fee is reserved
    // at 102,510 in the first step (20.502) and 101,505 in the second (20.301): 5,020.35 fits 1 BTC at the second, which
    // the first prices, and a fill at its 102,000 bid asks 5,020.40.
    const sellingCurve = stepped(CHARGED, [{ maxSize: "1", bid: "102000", ask: "102010" }, { maxSize: "10", bid: "101000", ask: "101010" }]);
    const isolated = { mode: "isolated", leverage: "20" } as const;
    expect(perpsMaxIsolatedSize(CHARGED, "5020.35", "sell", perpsWorstPrice(CHARGED, "sell", "101000", "0.5"), "20", "101505")).toBe("1");
    expect(perpsMaxMarketSize(CHARGED, "5020.35", "sell", "0.5", isolated, sellingCurve)).toBe("0.9999");
    expect(perpsMaxMarketSize(CHARGED, "5020.60", "sell", "0.5", isolated, sellingCurve)).toBe("1");
    expect(perpsMaxMarketSize(CHARGED, "5020.92", "sell", "0.5", isolated, sellingCurve)).toBe("1.0001");
  });

  it("reserves an isolated sell's fee at a fill as far above its quote as the tolerance", () => {
    const flatCurve = stepped(CHARGED, [{ maxSize: "10", bid: "100000", ask: "100000" }]);
    // 5,500 of margin at the 99,500 worst price, and 20.10 of fee at 100,500: a fill at 100,100 pays 20.02.
    expect(perpsMaxMarketSize(CHARGED, "5520.10", "sell", "0.5", { mode: "isolated", leverage: "20" }, flatCurve)).toBe("1");
    expect(perpsMaxMarketSize(CHARGED, "5520.02", "sell", "0.5", { mode: "isolated", leverage: "20" }, flatCurve)).toBe("0.9999");
    expect(perpsMaxMarketSize(CHARGED, "8000", "buy", "0.5", { mode: "cross" })).toBe("0");
    expect(perpsMaxMarketSize(CHARGED, "1000000", "buy", "0.5", { mode: "cross", leverage: "2" }, curve)).toBe("10");
  });
});

describe("perpsSpreadPercent", () => {
  it("states the $1,000 ask less its bid in percent of the index, to four places and rounded up", () => {
    // 20 across a 100,000 index is two basis points.
    expect(perpsSpreadPercent(MARKET)).toBe("0.02");
    // 12.78 across 63,874.06 is 0.02000812…%: the fifth place rounds up.
    expect(perpsSpreadPercent({ ...MARKET, indexPrice: "63874.06", bid: "63867.67", ask: "63880.45" })).toBe("0.0201");
    expect(perpsSpreadPercent({ ...MARKET, bid: "100000", ask: "100000" })).toBe("0");
  });

  it("has nothing to state while the maker is not quoting, or with no index", () => {
    expect(perpsSpreadPercent({ ...MARKET, bid: null, ask: null })).toBeNull();
    expect(perpsSpreadPercent({ ...MARKET, ask: null })).toBeNull();
    expect(perpsSpreadPercent({ ...MARKET, indexPrice: "0" })).toBeNull();
    // A crossed quote is no spread.
    expect(perpsSpreadPercent({ ...MARKET, bid: "100010", ask: "99990" })).toBeNull();
  });
});

describe("perpsOpenInterestShare", () => {
  it("states each side's share of the open interest in whole percent, the longs' rounded to the nearest and the two summing to 100", () => {
    expect(perpsOpenInterestShare({ ...MARKET, longOpenInterest: "12.5", shortOpenInterest: "9.25" })).toEqual({ longPercent: "57", shortPercent: "43" });
    expect(perpsOpenInterestShare({ ...MARKET, longOpenInterest: "57.99", shortOpenInterest: "42.01" })).toEqual({ longPercent: "58", shortPercent: "42" });
    expect(perpsOpenInterestShare({ ...MARKET, longOpenInterest: "1", shortOpenInterest: "0" })).toEqual({ longPercent: "100", shortPercent: "0" });
    expect(perpsOpenInterestShare({ ...MARKET, longOpenInterest: "0", shortOpenInterest: "0.0003" })).toEqual({ longPercent: "0", shortPercent: "100" });
    // A held side never reads as empty.
    expect(perpsOpenInterestShare({ ...MARKET, longOpenInterest: "0.4", shortOpenInterest: "99.6" })).toEqual({ longPercent: "1", shortPercent: "99" });
    expect(perpsOpenInterestShare({ ...MARKET, longOpenInterest: "99.6", shortOpenInterest: "0.4" })).toEqual({ longPercent: "99", shortPercent: "1" });
  });

  it("has nothing to state while nothing is held, and refuses a side that is no amount", () => {
    expect(perpsOpenInterestShare(MARKET)).toBeNull();
    expect(() => perpsOpenInterestShare({ ...MARKET, longOpenInterest: "-1" })).toThrow(InvalidArgumentError);
    expect(() => perpsOpenInterestShare({ ...MARKET, shortOpenInterest: "abc" })).toThrow(InvalidArgumentError);
  });
});

describe("perpsLimitPrice", () => {
  it("states the limit an order carries for a typed price: on the grid, a buy's down and a sell's up", () => {
    // A lot is 0.0001 BTC and an atom a millionth of a dollar, so the grid is a cent a unit.
    expect([perpsLimitPrice(MARKET, "buy", "100000.019"), perpsLimitPrice(MARKET, "sell", "100000.011"), perpsLimitPrice(MARKET, "sell", " 100000 ")]).toEqual(["100000.01", "100000.02", "100000"]);
    // A buy under a cent rounds to nothing; text that is no price is none either.
    expect([perpsLimitPrice(MARKET, "buy", "0.001"), perpsLimitPrice(MARKET, "sell", "0"), perpsLimitPrice(MARKET, "buy", "abc"), perpsLimitPrice(MARKET, "buy", "-5")]).toEqual([null, null, null, null]);
    expect(perpsLimitPrice(MARKET, "sell", "0.001")).toBe("0.01");
  });
});

describe("perpsMidPrice and perpsSlippagePercent", () => {
  const curve = stepped(MARKET, [{ maxSize: "1", bid: "99990", ask: "100010" }, { maxSize: "5", bid: "99900", ask: "100100" }]);

  it("states the middle of the smallest size's bid and ask, on the market's price grid", () => {
    expect(perpsMidPrice(MARKET)).toBe("100000");
    // 9,999,001 and 10,001,000 atoms a lot: half a lot's atom over, rounded half up.
    expect(perpsMidPrice({ ...MARKET, bid: "99990.01" })).toBe("100000.01");
    expect([perpsMidPrice({ ...MARKET, bid: null }), perpsMidPrice({ ...MARKET, ask: null }), perpsMidPrice({ ...MARKET, bid: "100010", ask: "99990" })]).toEqual([null, null, null]);
  });

  it("states how far the maker's price for a size is from the middle, past it on the order's side", () => {
    expect([perpsSlippagePercent(MARKET, "buy", "0.5", curve), perpsSlippagePercent(MARKET, "sell", "0.5", curve)]).toEqual(["0.01", "0.01"]);
    expect([perpsSlippagePercent(MARKET, "buy", "2", curve), perpsSlippagePercent(MARKET, "sell", "5", curve)]).toEqual(["0.1", "0.1"]);
    // One atom a lot past the middle is a millionth of it, rounded up to the fourth place.
    expect(perpsSlippagePercent(MARKET, "buy", "1", stepped(MARKET, [{ maxSize: "1", bid: "99999.99", ask: "100000.01" }]))).toBe("0.0001");
    // A price on the good side of the middle gives nothing up.
    expect(perpsSlippagePercent(MARKET, "buy", "1", stepped(MARKET, [{ maxSize: "1", bid: "100005", ask: "99995" }]))).toBe("0");
  });

  it("states none past the curve's largest size, or without a curve", () => {
    expect([perpsSlippagePercent(MARKET, "buy", "6", curve), perpsSlippagePercent(MARKET, "buy", "0.5")]).toEqual([null, null]);
  });
});

describe("perpsCrossLiquidationPrice", () => {
  const position = (overrides: Partial<PerpsPosition>): PerpsPosition => ({
    market: 0,
    symbol: "BTC-PERP",
    baseSymbol: "BTC",
    side: "long",
    size: "1",
    entryPrice: "100000",
    markPrice: "100000",
    unrealizedPnl: "0",
    returnOnMarginPercent: "0",
    marginBehind: "5000",
    notional: "100000",
    marginMode: "cross",
    margin: "0",
    leverage: null,
    liquidationPrice: null,
    removableMargin: "0",
    trade: null,
    ...overrides,
  });
  // $10,000 behind one cross BTC at $100,000: $5,000 of initial margin at 5%, $2,500 of maintenance at 2.5%.
  const account = (positions: readonly PerpsPosition[], overrides: Partial<PerpsTradingAccount> = {}): PerpsTradingAccount => ({
    equity: "10000",
    freeCollateral: "5000",
    initialMargin: "5000",
    maintenanceMargin: "2500",
    isolatedMargin: "0",
    unrealizedPnl: "0",
    marginRatio: "25",
    unsettled: "0",
    positions,
    orders: [],
    leverage: {},
    ...overrides,
  });

  it("states where the account's cross position is liquidated, as an isolated one on the same backing", () => {
    // 10,000 + (p - 100,000) = 0.025 p: 92,307.69, rounded up for a long.
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})]))).toEqual({ kind: "price", price: "92307.7" });
    expect(perpsLiquidationPrice(MARKET, "buy", "1", "100000", "10000")).toBe("92307.7");
    // 10,000 + (100,000 - p) = 0.025 p: 107,317.07, rounded down for a short.
    expect(perpsCrossLiquidationPrice(MARKET, account([position({ side: "short" })]))).toEqual({ kind: "price", price: "107317.07" });
  });

  it("holds the other cross positions' maintenance out of what backs this one", () => {
    const eth = position({ market: 1, symbol: "ETH-PERP", baseSymbol: "ETH", size: "10", entryPrice: "2000", markPrice: "2000", notional: "20000" });
    // $500 more maintenance in ETH: 9,500 + (p - 100,000) = 0.025 p.
    expect(perpsCrossLiquidationPrice(MARKET, account([position({}), eth], { maintenanceMargin: "3000" }))).toEqual({ kind: "price", price: "92820.52" });
  });

  it("states the position an order would leave, the fill's price against the mark included", () => {
    const flat = account([], { freeCollateral: "10000", initialMargin: "0", maintenanceMargin: "0" });
    // A buy of 1 at the maker's 100,010: 10,000 + (p - 100,010) = 0.025 p.
    expect(perpsCrossLiquidationPrice(MARKET, flat, { side: "buy", size: "1", price: "100010" })).toEqual({ kind: "price", price: "92317.95" });
    // Selling 2 against the long at 99,990 leaves a short of 1: 10,000 + (p - 100,000) - 2 (p - 99,990) = 0.025 p.
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})]), { side: "sell", size: "2", price: "99990" })).toEqual({ kind: "price", price: "107297.56" });
    // Adding 1 to the long at the mark doubles the lots on the same backing: 10,000 + 2 (p - 100,000) = 0.05 p.
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})]), { side: "buy", size: "1", price: "100000" })).toEqual({ kind: "price", price: "97435.9" });
  });

  it("takes a reduce-only order only where the engine does: against the position, for no more than it holds", () => {
    const none = { kind: "none" };
    // Half the long sold at 99,990: 10,000 + (p - 100,000) - 0.5 (p - 99,990) = 0.0125 p, 82,061.538…, up.
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})]), { side: "sell", size: "0.5", price: "99990", reduceOnly: true })).toEqual({ kind: "price", price: "82061.54" });
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})]), { side: "sell", size: "1", price: "99990", reduceOnly: true })).toEqual(none);
    // More than it holds, its own side, or nothing held: refused, so nothing to state.
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})]), { side: "sell", size: "2", price: "99990", reduceOnly: true })).toEqual(none);
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})]), { side: "buy", size: "0.5", price: "100010", reduceOnly: true })).toEqual(none);
    expect(perpsCrossLiquidationPrice(MARKET, account([]), { side: "sell", size: "0.5", price: "99990", reduceOnly: true })).toEqual(none);
  });

  it("states none with no cross position, for an isolated one, and that a long the account covers has none to reach", () => {
    const none = { kind: "none" };
    expect(perpsCrossLiquidationPrice(MARKET, account([]))).toEqual(none);
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})]), { side: "sell", size: "1", price: "99990" })).toEqual(none);
    expect(perpsCrossLiquidationPrice(MARKET, account([position({ marginMode: "isolated", margin: "10000", liquidationPrice: "92307.7" })]))).toEqual(none);
    expect(perpsCrossLiquidationPrice(MARKET, account([position({})], { freeCollateral: "200000" }))).toEqual({ kind: "covered" });
    // A short whose backing is gone is liquidated at any price.
    expect(perpsCrossLiquidationPrice(MARKET, account([position({ side: "short" })], { freeCollateral: "-205000" }))).toEqual({ kind: "price", price: "0" });
  });
});

describe("perpsTpSlTrigger", () => {
  // The mark is $100,000 and a price is stated to the cent.
  const long = { side: "long", entryPrice: "100000", leverage: "10" } as const;
  const short = { ...long, side: "short" } as const;

  it("states a price's return on the margin: the move from the entry times the leverage", () => {
    expect(perpsTpSlTrigger(MARKET, long, "take-profit", { price: "105000" })).toEqual({ ok: true, triggerPrice: "105000", percent: "50", pastLiquidation: false });
    expect(perpsTpSlTrigger(MARKET, long, "stop-loss", { price: "98000" })).toEqual({ ok: true, triggerPrice: "98000", percent: "20", pastLiquidation: false });
    expect(perpsTpSlTrigger(MARKET, short, "take-profit", { price: "95000" })).toEqual({ ok: true, triggerPrice: "95000", percent: "50", pastLiquidation: false });
    expect(perpsTpSlTrigger(MARKET, short, "stop-loss", { price: "102000" })).toEqual({ ok: true, triggerPrice: "102000", percent: "20", pastLiquidation: false });
    expect(perpsTpSlTrigger(MARKET, { ...long, leverage: "2.5" }, "take-profit", { price: "104000.004" })).toEqual({ ok: true, triggerPrice: "104000", percent: "10", pastLiquidation: false });
  });

  it("states a percent's price: in profit for a take-profit, in loss for a stop-loss, on the price grid", () => {
    expect(perpsTpSlTrigger(MARKET, long, "take-profit", { percent: "50" })).toMatchObject({ ok: true, triggerPrice: "105000" });
    expect(perpsTpSlTrigger(MARKET, long, "stop-loss", { percent: "20" })).toMatchObject({ ok: true, triggerPrice: "98000" });
    expect(perpsTpSlTrigger(MARKET, short, "take-profit", { percent: "50" })).toMatchObject({ ok: true, triggerPrice: "95000" });
    expect(perpsTpSlTrigger(MARKET, short, "stop-loss", { percent: "20" })).toMatchObject({ ok: true, triggerPrice: "102000" });
    // 3.33333% of $100,000 is no whole cent: the nearest one, and the percent that comes to.
    expect(perpsTpSlTrigger(MARKET, long, "take-profit", { percent: "33.3333" })).toEqual({ ok: true, triggerPrice: "103333.33", percent: "33.33", pastLiquidation: false });
  });

  it("states a take-profit short of the entry, or a stop-loss past it, as a negative percent", () => {
    expect(perpsTpSlTrigger(MARKET, { ...long, entryPrice: "110000" }, "take-profit", { price: "105000" })).toEqual({ ok: true, triggerPrice: "105000", percent: "-45.45", pastLiquidation: false });
    expect(perpsTpSlTrigger(MARKET, { ...long, entryPrice: "90000" }, "stop-loss", { price: "95000" })).toEqual({ ok: true, triggerPrice: "95000", percent: "-55.56", pastLiquidation: false });
  });

  it("refuses a trigger the mark has already reached: it would fire at once", () => {
    for (const [basis, kind, price] of [[long, "take-profit", "100000"], [long, "take-profit", "99000"], [long, "stop-loss", "100000"], [long, "stop-loss", "100000.01"], [short, "take-profit", "100500"], [short, "stop-loss", "99999.99"]] as const) {
      expect(perpsTpSlTrigger(MARKET, basis, kind, { price })).toEqual({ ok: false, reason: "would-trigger", fires: (kind === "take-profit") === (basis.side === "long") ? "above" : "below" });
    }
    expect(perpsTpSlTrigger(MARKET, long, "take-profit", { percent: "0" })).toEqual({ ok: false, reason: "would-trigger", fires: "above" });
    expect(perpsTpSlTrigger(MARKET, short, "take-profit", { price: "100500" })).toMatchObject({ fires: "below" });
    expect(perpsTpSlTrigger(MARKET, long, "take-profit", { price: "100000.01" })).toMatchObject({ ok: true });
    expect(perpsTpSlTrigger(MARKET, short, "stop-loss", { price: "100000.01" })).toMatchObject({ ok: true });
  });

  it("holds an order's exits clear of the order's own price, not the mark, when it names one", () => {
    // A buy limit at $90,000 under a $100,000 mark: its take-profit may sit under the mark, its stop-loss not over the limit.
    const resting = { ...long, entryPrice: "90000", reference: "90000" } as const;
    expect(perpsTpSlTrigger(MARKET, resting, "take-profit", { price: "95000" })).toEqual({ ok: true, triggerPrice: "95000", percent: "55.56", pastLiquidation: false });
    expect(perpsTpSlTrigger(MARKET, resting, "stop-loss", { price: "90000" })).toEqual({ ok: false, reason: "would-trigger", fires: "below" });
    expect(perpsTpSlTrigger(MARKET, resting, "stop-loss", { price: "89000" })).toMatchObject({ ok: true, triggerPrice: "89000" });
    // A sell stop at $110,000 over the mark: its stop-loss may sit over the mark, under the stop it may not.
    const stop = { ...short, entryPrice: "110000", reference: "110000" } as const;
    expect(perpsTpSlTrigger(MARKET, stop, "stop-loss", { price: "112000" })).toMatchObject({ ok: true });
    expect(perpsTpSlTrigger(MARKET, stop, "stop-loss", { price: "105000" })).toEqual({ ok: false, reason: "would-trigger", fires: "above" });
    expect(perpsTpSlTrigger(MARKET, stop, "take-profit", { price: "105000" })).toMatchObject({ ok: true });
  });

  it("marks a stop-loss at or past the liquidation price, which the position does not live to reach", () => {
    const held = { ...long, liquidationPrice: "92000" } as const;
    expect(perpsTpSlTrigger(MARKET, held, "stop-loss", { price: "92000.01" })).toMatchObject({ ok: true, pastLiquidation: false });
    expect(perpsTpSlTrigger(MARKET, held, "stop-loss", { price: "92000" })).toMatchObject({ ok: true, pastLiquidation: true });
    expect(perpsTpSlTrigger(MARKET, held, "stop-loss", { percent: "90" })).toMatchObject({ ok: true, triggerPrice: "91000", pastLiquidation: true });
    expect(perpsTpSlTrigger(MARKET, held, "take-profit", { price: "105000" })).toMatchObject({ ok: true, pastLiquidation: false });
    const over = { ...short, liquidationPrice: "108000" } as const;
    expect(perpsTpSlTrigger(MARKET, over, "stop-loss", { price: "107999.99" })).toMatchObject({ pastLiquidation: false });
    expect(perpsTpSlTrigger(MARKET, over, "stop-loss", { price: "108000" })).toMatchObject({ pastLiquidation: true });
    expect(perpsTpSlTrigger(MARKET, { ...long, liquidationPrice: null }, "stop-loss", { price: "1" })).toMatchObject({ pastLiquidation: false });
  });

  it("refuses what is no price or percent, and a loss the price cannot fall far enough to take", () => {
    for (const typed of [{ price: "abc" }, { price: "-1" }, { percent: "ten" }, { percent: "-5" }]) expect(perpsTpSlTrigger(MARKET, long, "stop-loss", typed)).toEqual({ ok: false, reason: "malformed" });
    for (const typed of [{ price: "0" }, { price: "0.004" }, { percent: "1000" }, { percent: "2500" }]) expect(perpsTpSlTrigger(MARKET, long, "stop-loss", typed)).toEqual({ ok: false, reason: "zero" });
    expect(() => perpsTpSlTrigger(MARKET, { ...long, leverage: "0" }, "stop-loss", { price: "98000" })).toThrow(InvalidArgumentError);
    expect(() => perpsTpSlTrigger(MARKET, { ...long, entryPrice: "none" }, "stop-loss", { price: "98000" })).toThrow(InvalidArgumentError);
  });
});

describe("perpsTpSlPnl", () => {
  it("states what the size has made at a price, rounded down to the atom", () => {
    expect(perpsTpSlPnl(MARKET, "long", "0.5", "100000", "105000")).toBe("2500");
    expect(perpsTpSlPnl(MARKET, "long", "0.5", "100000", "98000")).toBe("-1000");
    expect(perpsTpSlPnl(MARKET, "short", "0.5", "100000", "95000")).toBe("2500");
    expect(perpsTpSlPnl(MARKET, "short", "0.5", "100000", "102000")).toBe("-1000");
    // An average entry half a cent off the grid: half an atom a lot, never rounded in the position's favour.
    expect(perpsTpSlPnl(MARKET, "long", "0.0001", "100000.005", "100000.01")).toBe("0");
    expect(perpsTpSlPnl(MARKET, "short", "0.0001", "100000.005", "100000.01")).toBe("-0.000001");
  });
});

describe("perpsTpSlOrders", () => {
  const order = (id: string, overrides: Partial<PerpsOpenOrder>): PerpsOpenOrder => ({
    id,
    market: 0,
    symbol: "BTC-PERP",
    side: "sell",
    type: "stop",
    size: "1",
    remaining: "1",
    limitPrice: null,
    triggerPrice: "100000",
    triggerDirection: "above",
    reduceOnly: true,
    triggered: false,
    placedAt: "2026-11-19T00:00:00.000Z",
    expiresAt: "2026-12-19T00:00:00.000Z",
    takeProfit: null,
    stopLoss: null,
    bracketed: false,
    ...overrides,
  });
  const orders = [
    order("1", { triggerDirection: "above" }),
    order("2", { triggerDirection: "below" }),
    order("3", { triggerDirection: "below", reduceOnly: false }),
    order("4", { side: "buy", triggerDirection: "above" }),
    order("5", { side: "buy", triggerDirection: "below" }),
    order("6", { type: "limit", limitPrice: "100000", triggerPrice: null, triggerDirection: null }),
    order("7", { market: 1, triggerDirection: "above" }),
    order("8", { triggerDirection: "above" }),
  ];
  const ids = (found: ReturnType<typeof perpsTpSlOrders>): readonly (readonly string[])[] => [found.takeProfit.map((held) => held.id), found.stopLoss.map((held) => held.id)];

  it("reads a position's reduce-only stops on its closing side by the way each fires", () => {
    expect(ids(perpsTpSlOrders({ market: 0, side: "long" }, orders))).toEqual([["1", "8"], ["2"]]);
    expect(ids(perpsTpSlOrders({ market: 0, side: "short" }, orders))).toEqual([["5"], ["4"]]);
    expect(ids(perpsTpSlOrders({ market: 1, side: "long" }, orders))).toEqual([["7"], []]);
    expect(ids(perpsTpSlOrders({ market: 2, side: "long" }, orders))).toEqual([[], []]);
  });
});

describe("perpsTpSlBasis and perpsTpSlCloseSize", () => {
  const held: PerpsPosition = { market: 0, symbol: "BTC-PERP", baseSymbol: "BTC", side: "long", size: "1", entryPrice: "100000", markPrice: "100000", unrealizedPnl: "0", returnOnMarginPercent: "0", marginBehind: "5000", notional: "100000", marginMode: "cross", margin: "0", leverage: null, liquidationPrice: null, removableMargin: "0", trade: null };
  // $10,000 behind one cross BTC at $100,000, as `perpsCrossLiquidationPrice`'s own tests hold it.
  const account: PerpsTradingAccount = { equity: "10000", freeCollateral: "5000", initialMargin: "5000", maintenanceMargin: "2500", isolatedMargin: "0", unrealizedPnl: "0", marginRatio: "25", unsettled: "0", positions: [held], orders: [], leverage: {} };

  it("counts a cross position at the leverage the account set for its market, the market's largest with none, to its cross liquidation price", () => {
    const liquidation = perpsCrossLiquidationPrice(MARKET, account);
    if (liquidation.kind !== "price") throw new Error("expected a price");
    expect(perpsTpSlBasis(MARKET, held, account)).toEqual({ side: "long", entryPrice: "100000", leverage: "20", liquidationPrice: liquidation.price });
    expect(perpsTpSlBasis(MARKET, held, { ...account, leverage: { 0: "4" } })).toMatchObject({ leverage: "4" });
    // A long the account covers at any price has none to be past.
    expect(perpsTpSlBasis(MARKET, held, { ...account, freeCollateral: "500000" })).toMatchObject({ liquidationPrice: null });
  });

  it("counts an isolated position at its value at the entry over the margin it holds, to the engine's liquidation price", () => {
    const isolated: PerpsPosition = { ...held, side: "short", size: "0.5", entryPrice: "64000", marginMode: "isolated", margin: "3300", leverage: "9.85", liquidationPrice: "68000" };
    // $32,000 at the entry over $3,300: a percent of that margin, whatever the mark has done to the stated leverage.
    expect(perpsTpSlBasis(MARKET, isolated, account)).toEqual({ side: "short", entryPrice: "64000", leverage: "9.697", liquidationPrice: "68000" });
    expect(perpsTpSlBasis(MARKET, { ...isolated, margin: "3200" }, account)).toMatchObject({ leverage: "10" });
    expect(perpsTpSlBasis(MARKET, { ...isolated, margin: "0" }, account)).toBeNull();
    expect(perpsTpSlBasis(MARKET, { ...isolated, margin: "-12.5" }, account)).toBeNull();
  });

  it("closes what remains of the order, and no more than the position holds", () => {
    expect(perpsTpSlCloseSize({ size: "0.5" }, { remaining: "0.25" })).toBe("0.25");
    expect(perpsTpSlCloseSize({ size: "0.5" }, { remaining: "0.5" })).toBe("0.5");
    expect(perpsTpSlCloseSize({ size: "0.5" }, { remaining: "1" })).toBe("0.5");
  });
});

describe("perpsTpSlMovable", () => {
  const whole = { remaining: "0.5", triggered: false, limitPrice: null, bracketed: false } as const;
  const long = { market: 0, side: "long", size: "0.5" } as const;
  const exit = { market: 0, side: "sell", reduceOnly: true } as const;

  it("moves an untriggered stop at the market that closes the whole position, and no other", () => {
    expect(perpsTpSlMovable(long, whole, [exit])).toBe(true);
    expect(perpsTpSlMovable({ ...long, size: "0.4" }, whole, [exit])).toBe(true);
    expect(perpsTpSlMovable(long, { ...whole, remaining: "0.25" }, [exit])).toBe(false);
    expect(perpsTpSlMovable(long, { ...whole, triggered: true }, [exit])).toBe(false);
    expect(perpsTpSlMovable(long, { ...whole, limitPrice: "66000" }, [exit])).toBe(false);
    // Placed with the order that opened the position: its replacement would leave the pair it closes lots with.
    expect(perpsTpSlMovable(long, { ...whole, bracketed: true }, [exit])).toBe(false);
  });

  it("moves none while a resting order could grow the position: one on its opening side, in its market, not reduce-only", () => {
    expect(perpsTpSlMovable(long, whole, [exit, { market: 0, side: "buy", reduceOnly: false }])).toBe(false);
    expect(perpsTpSlMovable(long, whole, [exit, { market: 0, side: "buy", reduceOnly: true }])).toBe(true);
    expect(perpsTpSlMovable(long, whole, [exit, { market: 0, side: "sell", reduceOnly: false }])).toBe(true);
    expect(perpsTpSlMovable(long, whole, [exit, { market: 1, side: "buy", reduceOnly: false }])).toBe(true);
    expect(perpsTpSlMovable({ ...long, side: "short" }, whole, [{ market: 0, side: "sell", reduceOnly: false }])).toBe(false);
  });
});

describe("breakeven", () => {
  // 0.1% taker fee: 1,000 parts per million.
  const FEE = { ...MARKET, takerFeePercent: "0.1" };
  const trade = { openedAt: "2026-11-24T00:00:00.000Z", openedFillId: "1", lastFillId: "1", realizedPnl: "0", feesPaid: "100", fundingReceived: "-10" };
  const held: PerpsPosition = { market: 0, symbol: "BTC-PERP", baseSymbol: "BTC", side: "long", size: "1", entryPrice: "100000", markPrice: "100000", unrealizedPnl: "0", returnOnMarginPercent: "0", marginBehind: "5000", notional: "100000", marginMode: "cross", margin: "0", leverage: null, liquidationPrice: null, removableMargin: "0", trade };

  it("finds the mark where closing all of it, fee included, nets its fees and funding to zero, never short of it", () => {
    // $100,110 to win back over 99.9% of each dollar the close takes in: $100,210.22, rounded up.
    expect(perpsBreakeven(FEE, held)).toEqual({ kind: "price", price: "100210.22", closeFee: "100.21022" });
    // A short wins it back on the way down, rounded down.
    expect(perpsBreakeven(FEE, { ...held, side: "short" })).toEqual({ kind: "price", price: "99790.2", closeFee: "99.7902" });
    // Profit taken on lots already closed moves it toward the mark.
    expect(perpsBreakeven(FEE, { ...held, trade: { ...trade, realizedPnl: "110" } })).toEqual({ kind: "price", price: "100100.11", closeFee: "100.10011" });
  });

  it("says a long is paid for at any price, a short at none, and states nothing it cannot count", () => {
    expect(perpsBreakeven(FEE, { ...held, trade: { ...trade, realizedPnl: "200000" } })).toEqual({ kind: "covered" });
    expect(perpsBreakeven(FEE, { ...held, side: "short", trade: { ...trade, realizedPnl: "-200000" } })).toEqual({ kind: "never" });
    expect(perpsBreakeven({ ...FEE, takerFeePercent: null }, held)).toEqual({ kind: "unstated", reason: "no-fee-rate" });
    expect(perpsBreakeven(FEE, { ...held, trade: null })).toEqual({ kind: "unstated", reason: "no-trade" });
    // With no fee, a fresh position breaks even at its entry.
    expect(perpsBreakeven(MARKET, { ...held, trade: { ...trade, feesPaid: "0", fundingReceived: "0" } })).toEqual({ kind: "price", price: "100000", closeFee: "0" });
  });

  it("counts a position's exact cost, not its entry rounded down to the atom a lot", () => {
    // One lot bought at 100 atoms and one at 101: the engine carries 201 and states the entry as 100 a lot ($1.00). The
    // mark and the profit it states give back 201, so the close must fill at 101 a lot ($1.01), not $1.00, to lose nothing.
    const mixed: PerpsPosition = { ...held, size: "0.0002", entryPrice: "1", markPrice: "1", unrealizedPnl: "-0.000001", trade: { ...trade, feesPaid: "0", fundingReceived: "0" } };
    expect(perpsBreakeven(MARKET, mixed)).toEqual({ kind: "price", price: "1.01", closeFee: "0" });
  });

  it("says a short that only a price of zero would pay for breaks even at none", () => {
    // Two lots of a short with one atom of room left: half an atom a lot rounds down to nothing.
    const short: PerpsPosition = { ...held, side: "short", size: "0.0002", entryPrice: "1", markPrice: "1", unrealizedPnl: "0", trade: { ...trade, realizedPnl: "-0.000199", feesPaid: "0", fundingReceived: "0" } };
    expect(perpsBreakeven(MARKET, short)).toEqual({ kind: "never" });
  });

  it("states where the position an order leaves breaks even: grown, turned around, or none where it only shrinks", () => {
    // Another BTC on the one held: $200,000 carried, $210 to win back with both fees counted.
    expect(perpsOrderBreakeven(FEE, "buy", "1", "100000", held)).toEqual({ kind: "price", price: "100205.21", closeFee: "200.41042" });
    // Three lots sold against two: the short of one it opens carries its third of the fee, as one opened from flat.
    const two: PerpsPosition = { ...held, size: "0.0002", notional: "20" };
    expect(perpsOrderBreakeven(FEE, "sell", "0.0003", "100000", two)).toEqual(perpsOrderBreakeven(FEE, "sell", "0.0001", "100000"));
    expect(perpsOrderBreakeven(FEE, "sell", "0.0002", "100000", two)).toBeNull();
    expect(perpsOrderBreakeven(FEE, "buy", "1", "100000", { ...held, trade: null })).toEqual({ kind: "unstated", reason: "no-trade" });
  });

  it("states an order's fee and where the position it opens breaks even", () => {
    expect(perpsTakerFee(FEE, "0.5", "100000")).toBe("50");
    expect(perpsTakerFee({ ...FEE, takerFeePercent: null }, "0.5", "100000")).toBeNull();
    expect(perpsOrderBreakeven(FEE, "buy", "1", "100000")).toEqual({ kind: "price", price: "100200.21", closeFee: "100.20021" });
    expect(perpsOrderBreakeven(FEE, "sell", "1", "100000")).toEqual({ kind: "price", price: "99800.19", closeFee: "99.80019" });
    expect(perpsOrderBreakeven(MARKET, "buy", "1", "100000")).toEqual({ kind: "price", price: "100000", closeFee: "0" });
  });
});

describe("perpsPositionAt", () => {
  // Half a BTC bought at $64,000 and marked at $65,000: $500 up on the $3,200 behind it.
  const held: PerpsPosition = { market: 0, symbol: "BTC-PERP", baseSymbol: "BTC", side: "long", size: "0.5", entryPrice: "64000", markPrice: "65000", unrealizedPnl: "500", returnOnMarginPercent: "15.63", marginBehind: "3200", notional: "32500", marginMode: "cross", margin: "0", leverage: null, liquidationPrice: null, removableMargin: "0", trade: null };

  it("states the position's own figures at its own mark", () => {
    expect(perpsPositionAt(MARKET, held, held.markPrice)).toEqual({ unrealizedPnl: "500", returnOnMarginPercent: "15.63" });
  });

  it("states the profit of today's size at another price, over today's margin", () => {
    expect(perpsPositionAt(MARKET, held, "64000")).toEqual({ unrealizedPnl: "0", returnOnMarginPercent: "0" });
    expect(perpsPositionAt(MARKET, held, "63000")).toEqual({ unrealizedPnl: "-500", returnOnMarginPercent: "-15.63" });
    expect(perpsPositionAt(MARKET, held, "66280.5")).toEqual({ unrealizedPnl: "1140.25", returnOnMarginPercent: "35.63" });
  });

  it("counts a short the other way", () => {
    const short: PerpsPosition = { ...held, side: "short", unrealizedPnl: "-500", returnOnMarginPercent: "-15.63" };
    expect(perpsPositionAt(MARKET, short, "65000")).toEqual({ unrealizedPnl: "-500", returnOnMarginPercent: "-15.63" });
    expect(perpsPositionAt(MARKET, short, "63000")).toEqual({ unrealizedPnl: "500", returnOnMarginPercent: "15.63" });
  });

  it("counts from the exact cost, so an entry rounded down to the atom a lot still lands on the stated profit", () => {
    // One lot at 100 atoms and one at 101: the entry reads $1.00, and the profit at the mark is the engine's, not the entry's.
    const mixed: PerpsPosition = { ...held, size: "0.0002", entryPrice: "1", markPrice: "1", unrealizedPnl: "-0.000001", marginBehind: "0.00001" };
    expect(perpsPositionAt(MARKET, mixed, "1")).toEqual({ unrealizedPnl: "-0.000001", returnOnMarginPercent: "-10" });
    expect(perpsPositionAt(MARKET, mixed, "1.01")).toEqual({ unrealizedPnl: "0.000001", returnOnMarginPercent: "10" });
  });

  it("states no return without a margin to count it over, and refuses a price that is none", () => {
    expect(perpsPositionAt(MARKET, { ...held, marginBehind: null }, "66000")).toEqual({ unrealizedPnl: "1000", returnOnMarginPercent: null });
    expect(perpsPositionAt(MARKET, { ...held, marginBehind: "0" }, "66000")).toEqual({ unrealizedPnl: "1000", returnOnMarginPercent: null });
    expect(() => perpsPositionAt(MARKET, held, "soon")).toThrow(InvalidArgumentError);
  });
});
