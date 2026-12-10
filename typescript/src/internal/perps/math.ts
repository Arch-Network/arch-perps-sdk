import { compareDecimals, formatScaled, ratioOf, type Ratio } from "../domain/decimal.js";
import { InvalidArgumentError } from "../domain/errors.js";
import { divRound, pow10, type Rounding } from "../domain/rounding.js";
import { PPM } from "./constants.js";
import type { PerpsMarket, PerpsOpenOrder, PerpsPosition, PerpsSide, PerpsTradingAccount } from "./core-types.js";

// The engine's units (`perps/crates/core/src/lib.rs:4-12`): a market trades whole lots, `lots_per_unit` of them to one
// unit of the underlying; a price is collateral atoms per lot, so `lots × price` is a notional in atoms with no
// rounding; a rate is parts per million. Everything that crosses the public entry is a decimal string in units and in
// the collateral, converted here and nowhere else.

const MAX_SIZE_DECIMALS = 18;

export interface MarketUnits {
  readonly lotsPerUnit: bigint;
  /** The collateral's decimals: a price or an amount is stated at this many places. */
  readonly decimals: number;
  /** The places a size needs to state one lot exactly. */
  readonly sizeDecimals: number;
}

/** `null` where one lot is no terminating decimal of a unit, which no size string could state exactly. */
export function marketUnits(lotsPerUnit: bigint, decimals: number): MarketUnits | null {
  if (lotsPerUnit <= 0n) return null;
  for (let sizeDecimals = 0; sizeDecimals <= MAX_SIZE_DECIMALS; sizeDecimals += 1) {
    if (pow10(sizeDecimals) % lotsPerUnit === 0n) return { lotsPerUnit, decimals, sizeDecimals };
  }
  return null;
}

export function sizeOfLots(lots: bigint, units: MarketUnits): string {
  return formatScaled((lots * pow10(units.sizeDecimals)) / units.lotsPerUnit, units.sizeDecimals);
}

function ratioOrNull(literal: string): Ratio | null {
  try {
    return ratioOf(literal.trim());
  } catch {
    return null;
  }
}

/** The lots in one unit, read back from a lot's size as `sizeOfLots(1n, …)` states it; `null` where that is no whole number of lots. */
export function lotsPerUnitOf(lotSize: string): bigint | null {
  const ratio = ratioOrNull(lotSize);
  return ratio === null || ratio.n <= 0n || ratio.d % ratio.n !== 0n ? null : ratio.d / ratio.n;
}

/** Whole lots in `size`, rounded down; `null` for text that is no non-negative decimal. */
export function lotsOfSize(size: string, units: MarketUnits): bigint | null {
  const ratio = ratioOrNull(size);
  return ratio === null || ratio.n < 0n ? null : (ratio.n * units.lotsPerUnit) / ratio.d;
}

/** `price_to_decimal` (`lib.rs:50-53`), exact: atoms per lot as collateral per unit. */
export function priceOfAtoms(atomsPerLot: bigint, units: MarketUnits): string {
  return formatScaled(atomsPerLot * units.lotsPerUnit, units.decimals);
}

/** `price_from_decimal` (`lib.rs:44-48`), exact until the one named rounding; `null` for text that is no non-negative decimal. */
export function atomsOfPrice(price: string, units: MarketUnits, rounding: Rounding): bigint | null {
  const ratio = ratioOrNull(price);
  return ratio === null || ratio.n < 0n ? null : divRound(ratio.n * pow10(units.decimals), ratio.d * units.lotsPerUnit, rounding);
}

export function moneyOfAtoms(atoms: bigint, units: MarketUnits): string {
  return formatScaled(atoms, units.decimals);
}

/** `ppm_ceil` (`lib.rs:31-40`) of a non-negative amount: a requirement is never rounded in the payer's favour. */
export function ppmCeil(amount: bigint, ppm: bigint): bigint {
  return divRound(amount * ppm, PPM, "ceil");
}

/** The volume-weighted price of fills as collateral per unit, to the nearest atom per unit. */
export function averagePrice(fills: readonly { readonly lots: bigint; readonly price: bigint }[], units: MarketUnits): string {
  const lots = fills.reduce((sum, fill) => sum + fill.lots, 0n);
  const notional = fills.reduce((sum, fill) => sum + fill.lots * fill.price, 0n);
  return lots === 0n ? "0" : formatScaled(divRound(notional * units.lotsPerUnit, lots, "half-up"), units.decimals);
}

/** The worst price atoms a fill may take past `reference`: no more than the bound for a buy, no less for a sell. */
export function worstPriceAtoms(side: PerpsSide, reference: Ratio, slippagePercent: Ratio, units: MarketUnits): bigint {
  const tolerance = side === "buy" ? slippagePercent.d * 100n + slippagePercent.n : slippagePercent.d * 100n - slippagePercent.n;
  const numerator = reference.n * pow10(units.decimals) * (tolerance < 0n ? 0n : tolerance);
  return divRound(numerator, reference.d * units.lotsPerUnit * slippagePercent.d * 100n, side === "buy" ? "floor" : "ceil");
}

/** A market's largest leverage in hundredths: one over the initial margin rate, rounded down to two places. */
export function maxLeverageHundredths(initialMarginPpm: bigint): bigint {
  return initialMarginPpm <= 0n ? 0n : divRound(PPM * 100n, initialMarginPpm, "floor");
}

/** A leverage as a ratio: `malformed` where it is no positive decimal, `above-max` past the market's largest. */
function leverageRatio(leverage: unknown, initialMarginPpm: bigint): { readonly ok: true; readonly ratio: Ratio } | { readonly ok: false; readonly reason: "malformed" | "above-max" } {
  const ratio = typeof leverage === "string" ? ratioOrNull(leverage) : null;
  if (ratio === null || ratio.n <= 0n) return { ok: false, reason: "malformed" };
  return ratio.n * 100n > maxLeverageHundredths(initialMarginPpm) * ratio.d ? { ok: false, reason: "above-max" } : { ok: true, ratio };
}

/** A leverage in whole hundredths, as the engine holds one; `null` where it is no positive decimal of at most two places. */
function hundredthsOf(leverage: unknown): bigint | null {
  const ratio = typeof leverage === "string" ? ratioOrNull(leverage) : null;
  return ratio === null || ratio.n <= 0n || (ratio.n * 100n) % ratio.d !== 0n ? null : (ratio.n * 100n) / ratio.d;
}

/**
 * The leverage a `SetLeverage` carries (`perps/crates/core/src/message.rs:220-229`): `malformed` where it is no positive
 * decimal of at most two places, `below-min` under 1x, `above-max` past the market's largest.
 */
export function leverageHundredths(leverage: unknown, initialMarginPpm: bigint): { readonly ok: true; readonly hundredths: bigint } | { readonly ok: false; readonly reason: "malformed" | "below-min" | "above-max" } {
  const hundredths = hundredthsOf(leverage);
  if (hundredths === null) return { ok: false, reason: "malformed" };
  if (hundredths < 100n) return { ok: false, reason: "below-min" };
  return hundredths > maxLeverageHundredths(initialMarginPpm) ? { ok: false, reason: "above-max" } : { ok: true, hundredths };
}

/** `leverage_ppm` (`perps/crates/engine/src/risk.rs:84-89`): the rate a leverage in hundredths asks for, rounded up to a whole part per million. 5x is 200 000. */
export function leveragePpm(hundredths: bigint): bigint {
  return divRound(100n * PPM, hundredths, "ceil");
}

/** What one lot filled at `price` gives up against `mark`: a buy above it, a sell under it; nothing on the mark's good side. */
function givenUpPerLot(side: PerpsSide, price: bigint, mark: bigint): bigint {
  const past = side === "buy" ? price - mark : mark - price;
  return past > 0n ? past : 0n;
}

/**
 * The margin an order of `lots` sets aside at `leverage` when it may fill as far as `price`: the lots' value at `mark`
 * over the leverage, rounded up to the atom, and what a fill at `price` gives up against the mark (`slippageAtoms`). It
 * is what the engine's test for an isolated fill needs (`perps/crates/engine/src/engine.rs`, `check_fill`) but for the
 * hour's pending funding, which the market read does not serve (AGENTS.md question 68): the position's equity after the
 * fill, margin less what the fill gave up, at least its initial margin at the mark. An order bounded at `price` states
 * `slippageAtoms` as its `slippage_margin`, and a fill at a better price has the engine keep back what it saved, up to
 * that.
 */
export function isolatedMarginAtoms(side: PerpsSide, lots: bigint, price: bigint, mark: bigint, leverage: unknown, initialMarginPpm: bigint): { readonly ok: true; readonly atoms: bigint; readonly slippageAtoms: bigint } | { readonly ok: false; readonly reason: "malformed" | "above-max" } {
  const checked = leverageRatio(leverage, initialMarginPpm);
  if (!checked.ok) return checked;
  const slippageAtoms = lots * givenUpPerLot(side, price, mark);
  return { ok: true, atoms: divRound(lots * mark * checked.ratio.d, checked.ratio.n, "ceil") + slippageAtoms, slippageAtoms };
}

/**
 * The most lots whose isolated margin at `leverage` (counted at `price`, the worst the fill may take) and taker fee at
 * `feePpm` on `feePrice` fit in `free` atoms, the engine's `margin + fee <= free`
 * (`perps/crates/engine/src/engine.rs:944`). Two amounts rounded up apart can come to one atom past their unrounded
 * sum, so where the estimate misses by that, it is taken again over one atom less.
 */
export function maxIsolatedLots(side: PerpsSide, free: bigint, price: bigint, mark: bigint, leverage: unknown, initialMarginPpm: bigint, feePpm: bigint, feePrice: bigint): { readonly ok: true; readonly lots: bigint } | { readonly ok: false; readonly reason: "malformed" | "above-max" } {
  const checked = leverageRatio(leverage, initialMarginPpm);
  if (!checked.ok) return checked;
  const { n, d } = checked.ratio;
  const givenUp = givenUpPerLot(side, price, mark);
  const perLot = (mark * d + givenUp * n) * PPM + feePrice * feePpm * n;
  const fits = (atoms: bigint): bigint => (atoms <= 0n || perLot <= 0n ? 0n : (atoms * n * PPM) / perLot);
  const cost = (lots: bigint): bigint => divRound(lots * mark * d, n, "ceil") + lots * givenUp + ppmCeil(lots * feePrice, feePpm);
  const lots = fits(free);
  return { ok: true, lots: cost(lots) <= free ? lots : fits(free - 1n) };
}

/**
 * `liquidation_price` (`perps/crates/engine/src/risk.rs:192-223`) for a position of `lots` that cost `cost` atoms and
 * holds `margin`: the mark at which the margin plus what the position has made is its maintenance margin, a long's
 * rounded up and a short's down. `null` for a long its margin covers at any price.
 */
export function liquidationPriceAtoms(side: PerpsSide, lots: bigint, cost: bigint, margin: bigint, maintenanceMarginPpm: bigint): bigint | null {
  if (lots <= 0n) return null;
  return side === "buy" ? markAtMaintenanceAtoms(lots, margin - cost, maintenanceMarginPpm) : markAtMaintenanceAtoms(-lots, margin + cost, maintenanceMarginPpm);
}

/**
 * The mark at which `held + lots × mark` (`lots` signed, a long's positive) equals the maintenance margin of `lots` at
 * that mark: the engine's equation for an isolated bucket (`perps/crates/engine/src/risk.rs:192-223`), a long's rounded
 * up and a short's down. `null` with no lots, and for a long `held` covers at any price.
 */
function markAtMaintenanceAtoms(lots: bigint, held: bigint, maintenanceMarginPpm: bigint): bigint | null {
  if (lots > 0n) {
    const owed = -held * PPM;
    return owed <= 0n ? null : divRound(owed, lots * (PPM - maintenanceMarginPpm), "ceil");
  }
  if (lots < 0n) return held <= 0n ? 0n : divRound(held * PPM, -lots * (PPM + maintenanceMarginPpm), "floor");
  return null;
}

interface MarketFigures {
  readonly units: MarketUnits;
  readonly maxOrderLots: bigint;
  readonly initialMarginPpm: bigint;
}

function bad(what: string): InvalidArgumentError {
  return new InvalidArgumentError(`perps: ${what}`);
}

/** The integers a market read states as decimal strings, read back exactly. */
function figuresOf(market: PerpsMarket): MarketFigures {
  const lot = ratioOrNull(market.lotSize);
  if (lot === null || lot.n <= 0n || lot.d % lot.n !== 0n) throw bad("the market's lot size is not one a market read states");
  const units = marketUnits(lot.d / lot.n, market.collateral.decimals);
  const maxOrderLots = units === null ? null : lotsOfSize(market.maxOrderSize, units);
  if (units === null || maxOrderLots === null) throw bad("the market's sizes are not ones a market read states");
  return { units, maxOrderLots, initialMarginPpm: ppmOfPercent(market.initialMarginPercent, "initial margin") };
}

/** A market's units, read back from what its read states. */
export function unitsOfMarket(market: PerpsMarket): MarketUnits {
  return figuresOf(market).units;
}

/** An amount of the collateral a read states, back to atoms exactly; signed. */
export function atomsOfMoney(amount: string, units: MarketUnits): bigint {
  const ratio = ratioOrNull(amount);
  const scaled = ratio === null ? null : ratio.n * pow10(units.decimals);
  if (ratio === null || scaled === null || scaled % ratio.d !== 0n) throw bad(`amount ${JSON.stringify(amount)} is not one a read states`);
  return scaled / ratio.d;
}

function ppmOfPercent(percent: string, what: string): bigint {
  const rate = ratioOrNull(percent);
  if (rate === null || rate.n < 0n || (rate.n * 10_000n) % rate.d !== 0n) throw bad(`the market's ${what} is not one a market read states`);
  return (rate.n * 10_000n) / rate.d;
}

function moneyOrThrow(amount: string, units: MarketUnits, what: string): bigint {
  const ratio = ratioOrNull(amount);
  if (ratio === null) throw bad(`${what} ${JSON.stringify(amount)} is not a decimal`);
  return divRound(ratio.n * pow10(units.decimals), ratio.d, "floor");
}

function lotsOrThrow(size: string, units: MarketUnits): bigint {
  const lots = lotsOfSize(size, units);
  if (lots === null) throw bad(`size ${JSON.stringify(size)} is not a non-negative decimal`);
  return lots;
}

function priceOrThrow(price: string, units: MarketUnits): bigint {
  const atoms = atomsOfPrice(price, units, "half-up");
  if (atoms === null) throw bad(`price ${JSON.stringify(price)} is not a non-negative decimal`);
  return atoms;
}

export type PerpsSizeCheck =
  /** `size` is the typed size rounded down to whole lots, as an order would carry it. */
  | { readonly ok: true; readonly size: string }
  /** `malformed`: no non-negative decimal. `zero`: under one lot. `above-max`: over the market's largest order. */
  | { readonly ok: false; readonly reason: "malformed" | "zero" | "above-max" };

export function orderLots(size: string, units: MarketUnits, maxOrderLots: bigint): { readonly ok: true; readonly lots: bigint } | { readonly ok: false; readonly reason: "malformed" | "zero" | "above-max" } {
  const lots = lotsOfSize(size, units);
  if (lots === null) return { ok: false, reason: "malformed" };
  if (lots === 0n) return { ok: false, reason: "zero" };
  return lots > maxOrderLots ? { ok: false, reason: "above-max" } : { ok: true, lots };
}

/** The size an order for `typed` would carry: rounded down to whole lots, refused under one lot or over the market's largest order. */
export function perpsOrderSize(market: PerpsMarket, typed: string): PerpsSizeCheck {
  const { units, maxOrderLots } = figuresOf(market);
  const checked = orderLots(typed, units, maxOrderLots);
  return checked.ok ? { ok: true, size: sizeOfLots(checked.lots, units) } : checked;
}

export type PerpsNotionalSizeCheck =
  /**
   * `size` is the most whole lots the notional buys at `price`, the price it was counted at. `bound` is what kept it
   * from more: the `lot`, or a maker `tier` it fills whole because the next tier's price buys no more.
   */
  | { readonly ok: true; readonly size: string; readonly price: string; readonly bound: "lot" | "tier" }
  /**
   * `malformed`: no non-negative decimal. `zero`: under one atom of the collateral. `below-lot`: under one lot's value.
   * `above-max`: more than the market's largest order. `no-price`: no price to count it at.
   */
  | { readonly ok: false; readonly reason: "malformed" | "zero" | "below-lot" | "above-max" | "no-price" };

function notionalAtoms(notional: string, units: MarketUnits): { readonly ok: true; readonly atoms: bigint } | { readonly ok: false; readonly reason: "malformed" | "zero" } {
  const ratio = ratioOrNull(notional);
  if (ratio === null || ratio.n < 0n) return { ok: false, reason: "malformed" };
  const atoms = divRound(ratio.n * pow10(units.decimals), ratio.d, "floor");
  return atoms === 0n ? { ok: false, reason: "zero" } : { ok: true, atoms };
}

function notionalSize(lots: bigint, price: string, units: MarketUnits, maxOrderLots: bigint, bound: "lot" | "tier"): PerpsNotionalSizeCheck {
  if (lots === 0n) return { ok: false, reason: "below-lot" };
  return lots > maxOrderLots ? { ok: false, reason: "above-max" } : { ok: true, size: sizeOfLots(lots, units), price, bound };
}

/**
 * The size an order worth `notional` of the collateral carries at `price`: the most whole lots whose value there
 * (`perpsNotional`) does not exceed it, rounded down and never up. Refused under one lot's value, over the market's
 * largest order, and with no price, `null` or zero, to count it at.
 */
export function perpsSizeForNotional(market: PerpsMarket, notional: string, price: string | null): PerpsNotionalSizeCheck {
  const { units, maxOrderLots } = figuresOf(market);
  const typed = notionalAtoms(notional, units);
  if (!typed.ok) return typed;
  const perLot = price === null ? 0n : priceOrThrow(price, units);
  return price === null || perLot <= 0n ? { ok: false, reason: "no-price" } : notionalSize(typed.atoms / perLot, price, units, maxOrderLots, "lot");
}

/**
 * `perpsSizeForNotional` at the maker's standing price for the size it comes to (`perpsQuotedPrice`): the most whole
 * lots on `side` whose value at their own tier's price does not exceed `notional`. A notional that fills one tier and
 * buys no more than that at the next tier's price is that tier, whole, and says so (`bound`). `no-price` where the
 * maker is not quoting, or quotes no tier that takes it all.
 */
export function perpsQuotedSizeForNotional(market: PerpsMarket, side: PerpsSide, notional: string): PerpsNotionalSizeCheck {
  const { units, maxOrderLots } = figuresOf(market);
  const typed = notionalAtoms(notional, units);
  if (!typed.ok) return typed;
  let filled: { readonly lots: bigint; readonly price: string } | null = null;
  let wanted: bigint | null = null;
  for (const tier of market.tiers) {
    const price = side === "buy" ? tier.ask : tier.bid;
    const perLot = priceOrThrow(price, units);
    if (perLot <= 0n) continue;
    const lots = typed.atoms / perLot;
    const takes = lotsOrThrow(tier.maxSize, units);
    if (lots <= takes) {
      return filled !== null && lots <= filled.lots ? notionalSize(filled.lots, filled.price, units, maxOrderLots, "tier") : notionalSize(lots, price, units, maxOrderLots, "lot");
    }
    filled = { lots: takes, price };
    wanted = lots;
  }
  return { ok: false, reason: wanted !== null && wanted > maxOrderLots ? "above-max" : "no-price" };
}

/** `size` at `price` in the collateral: whole lots times the price per lot, as the engine values it. */
export function perpsNotional(market: PerpsMarket, size: string, price: string): string {
  const { units } = figuresOf(market);
  return moneyOfAtoms(lotsOrThrow(size, units) * priceOrThrow(price, units), units);
}

/**
 * `cross_initial_ppm` (`perps/crates/engine/src/risk.rs:91-100`): the rate an account opens and grows its cross
 * position at. The market's own with no `leverage`, which is the market's largest; else what the leverage asks for
 * where that is more, so a leverage above the market's largest changes nothing.
 */
function crossInitialPpm(initialMarginPpm: bigint, leverage: string | null | undefined): bigint {
  if (leverage === undefined || leverage === null) return initialMarginPpm;
  const hundredths = hundredthsOf(leverage);
  if (hundredths === null) throw bad(`leverage ${JSON.stringify(leverage)} is not a positive decimal of at most two places`);
  return crossInitialPpmOf(initialMarginPpm, hundredths);
}

/** The same rate from a leverage in hundredths, as the engine's account read carries one; `null` where none is set. */
export function crossInitialPpmOf(initialMarginPpm: bigint, setHundredths: bigint | null): bigint {
  if (setHundredths === null) return initialMarginPpm;
  const asked = leveragePpm(setHundredths);
  return asked > initialMarginPpm ? asked : initialMarginPpm;
}

/**
 * The margin a position's profit is measured against (`PerpsPosition.returnOnMarginPercent`). A cross position sets
 * nothing aside, so it is what its cost needed to open: `cost` at the account's rate for the market, rounded up to
 * the atom as `cross_margin` rounds a requirement (`perps/crates/engine/src/risk.rs:104-117`), over the cost in place
 * of the value at the mark. An isolated position's is its bucket before its own profit: settlement pays the profit
 * into the bucket (`perps/crates/engine/src/state.rs:777-794`), so `margin` less `settledPnl`, which leaves what the
 * orders set aside, what the owner added or took out, and the funding paid on it. The owner can take settled profit
 * out, down to the initial margin at the mark, which would leave that difference near nothing or under it, so it is
 * never counted as less than the cost needs at the market's own rate: the return then reads as a position at the
 * market's largest leverage would, which is what the bucket was stripped to. `null` for an isolated position the
 * engine states no `settledPnl` for.
 */
export function marginBehindAtoms(position: { readonly isolated: boolean; readonly margin: bigint; readonly settledPnl: bigint | null }, cost: bigint, initialMarginPpm: bigint, setHundredths: bigint | null): bigint | null {
  if (!position.isolated) return ppmCeil(cost, crossInitialPpmOf(initialMarginPpm, setHundredths));
  if (position.settledPnl === null) return null;
  const aside = position.margin - position.settledPnl;
  const least = ppmCeil(cost, initialMarginPpm);
  return aside > least ? aside : least;
}

/**
 * The margin a closed trade's profit is measured against (`PerpsTrade.returnOnMarginPercent`), counted as a held
 * position's is (`marginBehindAtoms`) from what its fills state. `cost` is the lots it opened at the prices they filled
 * at. A cross trade (`aside` `null`) set nothing aside, so it is what that cost needs to open at `leverage`, the one
 * the account has set for the market now, the market's largest for `null`. An isolated trade's is `aside`, what its
 * fills moved into its margin, never counted as less than the cost needs at the market's own rate; what the owner
 * added to the margin or took out of it between fills is on no fill, and is not counted. With a cross trade's margin,
 * the leverage it is counted at: the account's where that asks more than the market's own rate, else the market's
 * largest. `null` for a cross trade at a leverage that is no positive decimal of at most two places: nothing then
 * says what the cost needed.
 */
export function tradeMargin(market: PerpsMarket, cost: bigint, aside: bigint | null, leverage: string | null): { readonly atoms: bigint; readonly leverage: string | null } | null {
  const { initialMarginPpm } = figuresOf(market);
  const least = ppmCeil(cost, initialMarginPpm);
  if (aside !== null) return { atoms: aside > least ? aside : least, leverage: null };
  if (leverage === null) return { atoms: least, leverage: market.maxLeverage };
  const hundredths = hundredthsOf(leverage);
  if (hundredths === null) return null;
  const asked = leveragePpm(hundredths);
  return asked > initialMarginPpm ? { atoms: ppmCeil(cost, asked), leverage: formatScaled(hundredths, 2) } : { atoms: least, leverage: market.maxLeverage };
}

/** `pnl` over `margin` as a percent in hundredths, half-up: 2 400 is 24%. `null` where the margin is not positive. */
export function returnOnMarginHundredths(pnl: bigint, margin: bigint): bigint | null {
  return margin <= 0n ? null : divRound(pnl * 10_000n, margin, "half-up");
}

/**
 * What a cross position of `size` valued at `price` must hold to open, rounded up to the collateral's atom: at the
 * market's initial rate, or at `leverage`, the one the account has set for the market (`PerpsTradingAccount.leverage`),
 * one part in that many where that is more. The rate is rounded up to a whole part per million first, as the engine
 * holds it, so 3x asks 33.3334% and not a third. Throws on a leverage that is no positive decimal of at most two places.
 */
export function perpsInitialMargin(market: PerpsMarket, size: string, price: string, leverage?: string | null): string {
  const { units, initialMarginPpm } = figuresOf(market);
  return moneyOfAtoms(ppmCeil(lotsOrThrow(size, units) * priceOrThrow(price, units), crossInitialPpm(initialMarginPpm, leverage)), units);
}

/**
 * The maker's price for one order of `size` on `side`: the ask (a buy) or the bid (a sell) of the first of its tiers
 * that covers the size. `null` where it is not quoting, or quotes no tier that large: such a size is priced by asking.
 */
export function perpsQuotedPrice(market: PerpsMarket, side: PerpsSide, size: string): string | null {
  const tier = market.tiers.find((listed) => compareDecimals(size, listed.maxSize) <= 0);
  return tier === undefined ? null : side === "buy" ? tier.ask : tier.bid;
}

/** The maker's tiers up to the one that covers a size, together. */
export interface PerpsTiersUpTo {
  /** Their largest orders summed. */
  readonly size: string;
  /** Each tier's largest order at its own price, summed, in the collateral. */
  readonly notional: string;
}

/**
 * Every tier up to the first that covers an order of `size` on `side` (`perpsQuotedPrice`'s tier), together: their
 * sizes summed, and each at its own price summed. What one order per tier would take up to that size, not one order's
 * fill, which the one tier prices whole. `null` while the maker is not quoting, or quotes no tier that large.
 */
export function perpsTiersUpTo(market: PerpsMarket, side: PerpsSide, size: string): PerpsTiersUpTo | null {
  const { units } = figuresOf(market);
  let sizeLots = 0n;
  let notional = 0n;
  for (const tier of market.tiers) {
    const tierLots = lotsOrThrow(tier.maxSize, units);
    sizeLots += tierLots;
    notional += tierLots * priceOrThrow(side === "buy" ? tier.ask : tier.bid, units);
    if (compareDecimals(size, tier.maxSize) <= 0) return { size: sizeOfLots(sizeLots, units), notional: moneyOfAtoms(notional, units) };
  }
  return null;
}

const HOUR_MS = 3_600_000;

/**
 * Whole seconds from `atMs` (Unix milliseconds) until the engine next charges funding, which it does to every market as
 * the UTC hour turns (`charge_funding`, `perps/crates/engine/src/engine.rs`): rounded down, so 3600 at the turn itself
 * and 0 under a second before the next. Throws for a time that is no finite number.
 */
export function perpsFundingSecondsLeft(atMs: number): number {
  if (!Number.isFinite(atMs)) throw new InvalidArgumentError("A funding countdown needs a time");
  const intoHour = ((atMs % HOUR_MS) + HOUR_MS) % HOUR_MS;
  return Math.floor((HOUR_MS - intoHour) / 1000);
}

/**
 * `size` as a share of `largest`, in whole percent rounded down and at most 100: where a slider over the largest size
 * stands for a size typed, so it reads full only at the largest or past it. `null` where either is no non-negative
 * decimal, or `largest` is zero.
 */
export function perpsSizeSharePercent(size: string, largest: string): number | null {
  const part = ratioOrNull(size);
  const whole = ratioOrNull(largest);
  if (part === null || whole === null || part.n < 0n || whole.n <= 0n) return null;
  const share = (part.n * whole.d * 100n) / (part.d * whole.n);
  return share > 100n ? 100 : Number(share);
}

/** The maker's spread on the smallest size: its ask less its bid, as a price. `null` while the maker is not quoting, or its quote is crossed. */
export function perpsSpread(market: PerpsMarket): string | null {
  if (market.bid === null || market.ask === null) return null;
  const { units } = figuresOf(market);
  const [bid, ask] = [priceOrThrow(market.bid, units), priceOrThrow(market.ask, units)];
  return ask < bid ? null : priceOfAtoms(ask - bid, units);
}

/**
 * The maker's spread on the smallest size: its ask less its bid, in percent of the index, to four places at most and rounded
 * up. `null` while the maker is not quoting, or the market has no index to count it against.
 */
export function perpsSpreadPercent(market: PerpsMarket): string | null {
  if (market.bid === null || market.ask === null) return null;
  const { units } = figuresOf(market);
  const [bid, ask, index] = [priceOrThrow(market.bid, units), priceOrThrow(market.ask, units), priceOrThrow(market.indexPrice, units)];
  if (index <= 0n || ask < bid) return null;
  return formatScaled(divRound((ask - bid) * 1_000_000n, index, "ceil"), 4);
}

/** Each side's share of a market's open interest, in whole percent of both sides together. */
export interface PerpsOpenInterestShare {
  /** The longs' share, rounded to the nearest whole percent; never 0 while longs are held, nor 100 while shorts are. */
  readonly longPercent: string;
  /** The rest: the two sum to 100 exactly. */
  readonly shortPercent: string;
}

/**
 * How the market's open interest splits between longs and shorts (`longOpenInterest`, `shortOpenInterest`), in whole
 * percent of the two together, rounded to the nearest, a held side kept off 0 and 100 so neither reads as empty.
 * `null` while nothing is held on either side.
 */
export function perpsOpenInterestShare(market: PerpsMarket): PerpsOpenInterestShare | null {
  const long = ratioOrNull(market.longOpenInterest);
  const short = ratioOrNull(market.shortOpenInterest);
  if (long === null || short === null || long.n < 0n || short.n < 0n) throw bad("the market's open interest is not one a market read states");
  // long / (long + short), in percent: long.n·short.d over long.n·short.d + short.n·long.d.
  const longScaled = long.n * short.d;
  const total = longScaled + short.n * long.d;
  if (total === 0n) return null;
  const nearest = divRound(longScaled * 100n, total, "half-up");
  const least = long.n > 0n ? 1n : 0n;
  const most = short.n > 0n ? 99n : 100n;
  const share = nearest < least ? least : nearest > most ? most : nearest;
  return { longPercent: share.toString(), shortPercent: (100n - share).toString() };
}

/** How much of a position of `size` one order closes: all of it, or the market's largest order where it is larger. */
export function perpsCloseSize(market: PerpsMarket, size: string): string {
  return compareDecimals(size, market.maxOrderSize) > 0 ? market.maxOrderSize : size;
}

/** The two orders that turn a position around; why `reverse` takes none for it. */
export type PerpsReverseCheck =
  /** Two market orders on `side`, each for `size`, the position's own: the first closes it, the second opens as much on the other side. */
  | { readonly ok: true; readonly side: PerpsSide; readonly size: string }
  /**
   * `isolated`: the position has a margin of its own, and the one `reverse` opens is cross. `above-max`: the position
   * is over the market's largest order, so no one order closes it. `flat`: no size to turn.
   */
  | { readonly ok: false; readonly reason: "isolated" | "above-max" | "flat" };

/**
 * What `sdk.perps.reverse` sends for `position`: its closing side, twice, each order for the position's whole size.
 * The position the second opens is a cross one, at the leverage the account has set for the market, on the margin the
 * close released: whether that covers it is the engine's to say (`insufficient_margin`), and nothing here weighs it.
 */
export function perpsReverse(market: PerpsMarket, position: Pick<PerpsPosition, "side" | "size" | "marginMode">): PerpsReverseCheck {
  const { units, maxOrderLots } = figuresOf(market);
  const lots = lotsOrThrow(position.size, units);
  if (lots === 0n) return { ok: false, reason: "flat" };
  if (position.marginMode === "isolated") return { ok: false, reason: "isolated" };
  if (lots > maxOrderLots) return { ok: false, reason: "above-max" };
  return { ok: true, side: position.side === "long" ? "sell" : "buy", size: sizeOfLots(lots, units) };
}

export type PerpsOrderFit =
  | { readonly ok: true }
  /**
   * `isolated-flip`: an order that fills as it arrives, against an isolated position for more than it holds, which
   * would turn it around. `reduce-only-above`: a reduce-only market or limit order for more than the position holds. `held` is the
   * position's size, the most either may be for.
   */
  | { readonly ok: false; readonly reason: "isolated-flip" | "reduce-only-above"; readonly held: string }
  /** A reduce-only order with no position on the other side for it to shrink. */
  | { readonly ok: false; readonly reason: "reduce-only-nothing" };

/**
 * Whether the engine takes an order of this type, side and size against the position the account holds in its market
 * (`perps/crates/engine/src/engine.rs`). A reduce-only order needs a position on its other side (`reducible`); a
 * market one, and a limit one, which the engine tests for a fill as it arrives before it rests, may be for no more
 * than that position holds (`reduce_only_ok`), while a stop rests at any size and fills for what the position holds
 * when it fires. An order that is not reduce-only may not take an isolated position through zero (`check_fill`,
 * `Reject::MarginMode`), and the engine tests that at a fill, never as an order comes to rest: a market order is held
 * to it, and a limit order whose `limitPrice` the maker's standing price for its size already meets (one named with no
 * price is weighed as that), while a stop, and a limit order that rests, are taken at any size and weighed against the
 * position held when they fill. Another taker's resting order can fill a limit order the maker's price does not, which
 * nothing here reads. Weighed against `position` as it was read: the engine's verdict is on the one it holds.
 */
export function perpsOrderFit(
  market: PerpsMarket,
  order: { readonly type: "market" | "limit" | "stop"; readonly side: PerpsSide; readonly size: string; readonly reduceOnly: boolean; readonly limitPrice?: string | null },
  position: Pick<PerpsPosition, "side" | "size" | "marginMode"> | null,
): PerpsOrderFit {
  const { units } = figuresOf(market);
  const lots = lotsOrThrow(order.size, units);
  const against = position !== null && (position.side === "long") === (order.side === "sell") ? lotsOrThrow(position.size, units) : 0n;
  if (order.reduceOnly) {
    if (against === 0n) return { ok: false, reason: "reduce-only-nothing" };
    return order.type !== "stop" && lots > against ? { ok: false, reason: "reduce-only-above", held: sizeOfLots(against, units) } : { ok: true };
  }
  if (position?.marginMode !== "isolated" || against === 0n || lots <= against || !fillsOnArrival(market, order, units)) return { ok: true };
  return { ok: false, reason: "isolated-flip", held: sizeOfLots(against, units) };
}

/** Whether the engine fills the order against the maker as it arrives, as far as the market read says (`execute`: `NoQuote`, `PriceLimit` rest a limit order). */
function fillsOnArrival(market: PerpsMarket, order: { readonly type: "market" | "limit" | "stop"; readonly side: PerpsSide; readonly size: string; readonly limitPrice?: string | null }, units: MarketUnits): boolean {
  if (order.type !== "limit") return order.type === "market";
  if (order.limitPrice === undefined || order.limitPrice === null) return true;
  const standing = perpsQuotedPrice(market, order.side, order.size);
  if (standing === null) return false;
  // The limit as an order carries it: the most a buy pays rounded down to the grid, the least a sell takes rounded up.
  const limit = atomsOfPrice(order.limitPrice, units, order.side === "buy" ? "floor" : "ceil");
  if (limit === null) throw bad(`price ${JSON.stringify(order.limitPrice)} is not a non-negative decimal`);
  const price = priceOrThrow(standing, units);
  return order.side === "buy" ? price <= limit : price >= limit;
}

/**
 * The largest cross order `freeCollateral` opens at `price`, capped at the market's largest order. With `side` the order
 * fills now, and the engine's test for a fill is the rule (`perps/crates/engine/src/engine.rs:1105-1187`): the position's
 * initial margin at the mark, and out of the account's equity what the fill gives up against the mark, a buy above it
 * or a sell under it; the engine also takes out what the hour's funding would charge the lots added, which nothing here
 * counts (AGENTS.md question 68). Without `side` the order rests, and its margin is counted at its own price. `leverage` is the one
 * the account has set for the market, as `perpsInitialMargin` takes it: the margin is then counted at the rate it asks.
 * The taker fee at `price` (`takerFeePercent`) comes out of the same equity, each amount rounded up as the engine rounds
 * it. An upper bound, not a promise: both the mark and the maker's price move before the fill, so an order of exactly
 * this size can still be refused `insufficient_margin`.
 */
export function perpsMaxSize(market: PerpsMarket, freeCollateral: string, price: string, side?: PerpsSide, leverage?: string | null): string {
  const { units, maxOrderLots, initialMarginPpm: own } = figuresOf(market);
  const initialMarginPpm = crossInitialPpm(own, leverage);
  const feePpm = takerFeePpm(market) ?? 0n;
  const free = ratioOrNull(freeCollateral);
  if (free === null) throw bad(`free collateral ${JSON.stringify(freeCollateral)} is not a decimal`);
  const atoms = divRound(free.n * pow10(units.decimals), free.d, "floor");
  const priceAtoms = priceOrThrow(price, units);
  const mark = side === undefined ? priceAtoms : priceOrThrow(market.markPrice, units);
  const givenUp = side === undefined ? 0n : side === "buy" ? priceAtoms - mark : mark - priceAtoms;
  // One lot's cost in millionths of an atom; a fill far enough on the mark's good side costs nothing.
  const perLot = mark * initialMarginPpm + givenUp * PPM + priceAtoms * feePpm;
  const fits = (budget: bigint): bigint => {
    const lots = budget <= 0n ? 0n : perLot <= 0n ? maxOrderLots : (budget * PPM) / perLot;
    return lots > maxOrderLots ? maxOrderLots : lots;
  };
  const cost = (lots: bigint): bigint => ppmCeil(lots * mark, initialMarginPpm) + lots * givenUp + ppmCeil(lots * priceAtoms, feePpm);
  // The margin and the fee are rounded up apart, which can come to one atom past the unrounded estimate.
  const lots = fits(atoms);
  return sizeOfLots(cost(lots) <= atoms ? lots : fits(atoms - 1n), units);
}

/**
 * The worst price a fill may take when the user was shown `referencePrice` and allows `slippagePercent`: the most a
 * buy pays, rounded down to the price grid, or the least a sell takes, rounded up. An order's `limitPrice`.
 */
export function perpsWorstPrice(market: PerpsMarket, side: PerpsSide, referencePrice: string, slippagePercent: string): string {
  const { units } = figuresOf(market);
  const reference = ratioOrNull(referencePrice);
  const slippage = ratioOrNull(slippagePercent);
  if (reference === null || reference.n <= 0n) throw bad(`reference price ${JSON.stringify(referencePrice)} is not a positive decimal`);
  if (slippage === null || slippage.n < 0n) throw bad(`slippage ${JSON.stringify(slippagePercent)} is not a non-negative percent`);
  return priceOfAtoms(worstPriceAtoms(side, reference, slippage, units), units);
}

function badLeverage(market: PerpsMarket, leverage: string, reason: "malformed" | "above-max"): InvalidArgumentError {
  return bad(reason === "malformed" ? `leverage ${JSON.stringify(leverage)} is not a positive decimal` : `leverage ${leverage} is above the market's ${market.maxLeverage}`);
}

/**
 * The margin an isolated order of `size` on `side` sets aside at `leverage`, as `placeOrder` and `trade` send it: the
 * size's value at the market's mark over the leverage, rounded up to the collateral's atom, and what a fill at `price`
 * gives up against the mark (a buy above it, a sell under it). `price` is the worst the order may fill at: a limit
 * order's limit, a market order's worst price (`perpsWorstPrice`) or, with none, the maker's standing price. So the
 * position holds its notional over the leverage once filled at `price`, which at the market's largest leverage is the
 * initial margin the engine asks for. An order bounded at `price` states the part given up against the mark as its
 * slippage margin, and a fill at a better price has the engine keep back what it saved against `price`, up to that part
 * and as far as the position's initial margin at the mark allows, so the position reads the leverage picked once
 * settlement has taken what the fill gave up against the mark out of its margin; until then, a little under it. A market
 * order with no worst price states none, and keeps the difference.
 *
 * Refuses a leverage that is no positive decimal or is above the market's `maxLeverage`. Not counted: the engine's
 * taker fee, which comes out of free collateral beside the margin (`takerFeePercent` states its rate), and a mark that moves
 * between this reading and the fill.
 */
export function perpsIsolatedMargin(market: PerpsMarket, side: PerpsSide, size: string, price: string, leverage: string): string {
  const { units, initialMarginPpm } = figuresOf(market);
  const margin = isolatedMarginAtoms(side, lotsOrThrow(size, units), priceOrThrow(price, units), priceOrThrow(market.markPrice, units), leverage, initialMarginPpm);
  if (!margin.ok) throw badLeverage(market, leverage, margin.reason);
  return moneyOfAtoms(margin.atoms, units);
}

/**
 * The largest isolated order `freeCollateral` margins at `leverage` when it may fill as far as `price`: the most whole
 * lots whose `perpsIsolatedMargin` fits beside the taker fee, which the engine takes out of free collateral with it,
 * capped at the market's largest order. The engine charges the fee at the fill's price, so it is reserved at the higher
 * of `price` and `quotedPrice` (the price the user was shown): a buy's worst price is above its quote, a sell's below.
 * An upper bound as `perpsMaxSize` is: the mark moves before the fill, and a sell filled above its quote pays a fee
 * above the one reserved, out of nothing the order's margin holds.
 */
export function perpsMaxIsolatedSize(market: PerpsMarket, freeCollateral: string, side: PerpsSide, price: string, leverage: string, quotedPrice?: string): string {
  const { units, maxOrderLots, initialMarginPpm } = figuresOf(market);
  const worst = priceOrThrow(price, units);
  const quoted = quotedPrice === undefined ? worst : priceOrThrow(quotedPrice, units);
  const most = maxIsolatedLots(side, moneyOrThrow(freeCollateral, units, "free collateral"), worst, priceOrThrow(market.markPrice, units), leverage, initialMarginPpm, takerFeePpm(market) ?? 0n, quoted > worst ? quoted : worst);
  if (!most.ok) throw badLeverage(market, leverage, most.reason);
  return sizeOfLots(most.lots > maxOrderLots ? maxOrderLots : most.lots, units);
}

/**
 * The largest market order on `side` that `freeCollateral` covers wherever inside `slippagePercent` the fill lands: for
 * each of the maker's tiers, the most lots `perpsMaxSize` (cross, at `margin.leverage`) or `perpsMaxIsolatedSize`
 * (isolated) admits at the worst price that tier's quote allows, capped at the tier's size, and the largest of those.
 * `trade` takes the quote for the order's own size as its reference, so a size past the first tier is weighed at the
 * tier it is priced in, never at the best one, and a fill that moves within the tolerance is still admitted. A tier's
 * candidate no larger than the tier before it takes is priced by an earlier tier, which has already weighed it, so it
 * is dropped. An isolated sell's fee comes out of free collateral at the fill's price, which may be above the quote,
 * so it is reserved at the quote moved up by the same tolerance. `"0"` where the maker quotes no tier. Not counted:
 * the hour's pending funding (AGENTS.md question 68), a mark that moves past the tolerance before the fill, and an
 * isolated sell filled further above its quote than the tolerance.
 */
export function perpsMaxMarketSize(market: PerpsMarket, freeCollateral: string, side: PerpsSide, slippagePercent: string, margin: { readonly mode: "cross"; readonly leverage?: string | null } | { readonly mode: "isolated"; readonly leverage: string }): string {
  let most = "0";
  let below: string | null = null;
  for (const tier of market.tiers) {
    const quoted = side === "buy" ? tier.ask : tier.bid;
    const worst = perpsWorstPrice(market, side, quoted, slippagePercent);
    const feeAt = side === "sell" ? perpsWorstPrice(market, "buy", quoted, slippagePercent) : quoted;
    const fits = margin.mode === "cross" ? perpsMaxSize(market, freeCollateral, worst, side, margin.leverage) : perpsMaxIsolatedSize(market, freeCollateral, side, worst, margin.leverage, feeAt);
    const size = compareDecimals(fits, tier.maxSize) > 0 ? tier.maxSize : fits;
    if ((below === null || compareDecimals(size, below) > 0) && compareDecimals(size, most) > 0) most = size;
    below = tier.maxSize;
  }
  return most;
}

/**
 * Where a new isolated position of `size`, opened on `side` at `entryPrice` with `margin`, would be liquidated: the
 * mark at which the margin plus what the position has made is its maintenance margin, by the engine's own formula.
 * `null` for a long whose margin covers it at any price. An estimate, not the engine's price: the fill's price is the
 * entry, and the engine's own (`liquidation_price`, `perps/crates/engine/src/risk.rs`) also counts the funding the
 * position has accrued and not settled (`funding_counted`, `perps/crates/engine/src/state.rs`), none of which is
 * counted here. That is not nothing at the open: the engine counts the hour's funding as it builds, so a position
 * opened on the paying side part-way through an hour already carries a debit, and the engine's price is closer than
 * this one from the first mark on.
 */
export function perpsLiquidationPrice(market: PerpsMarket, side: PerpsSide, size: string, entryPrice: string, margin: string): string | null {
  const { units } = figuresOf(market);
  const lots = lotsOrThrow(size, units);
  const atoms = liquidationPriceAtoms(side, lots, lots * priceOrThrow(entryPrice, units), moneyOrThrow(margin, units, "margin"), ppmOfPercent(market.maintenanceMarginPercent, "maintenance margin"));
  return atoms === null ? null : priceOfAtoms(atoms, units);
}

/**
 * `perpsLiquidationPrice` for the position an isolated order of `size` on `side` at `leverage` opens once it has filled
 * at `fillPrice`. The order sets margin aside for the worst price it may fill at, and the engine keeps back in free
 * collateral what a fill inside that bound saved (`perps/crates/engine/src/engine.rs`, `check_fill`): the margin behind
 * the position is `perpsIsolatedMargin` counted at the fill's own price, never the larger one the press set aside.
 */
export function perpsOpenLiquidationPrice(market: PerpsMarket, side: PerpsSide, size: string, fillPrice: string, leverage: string): string | null {
  return perpsLiquidationPrice(market, side, size, fillPrice, perpsIsolatedMargin(market, side, size, fillPrice, leverage));
}

/**
 * Where an isolated position would be liquidated after `amount` is added to its margin or removed from it, from the
 * liquidation price the engine states for it now: each atom of margin moves the price by one over the position's size,
 * scaled by the maintenance rate. `null` for a cross position, for one the engine states no price for, and for a long
 * the new margin covers at any price. Within an atom per lot of the engine's own figure.
 */
export function perpsAdjustedLiquidationPrice(market: PerpsMarket, position: PerpsPosition, direction: "add" | "remove", amount: string): string | null {
  const { units } = figuresOf(market);
  if (position.marginMode !== "isolated" || position.liquidationPrice === null) return null;
  const rate = ppmOfPercent(market.maintenanceMarginPercent, "maintenance margin");
  const lots = lotsOrThrow(position.size, units);
  const moved = moneyOrThrow(amount, units, "amount");
  if (lots <= 0n || moved < 0n) return null;
  const delta = (direction === "add" ? moved : -moved) * PPM;
  const now = priceOrThrow(position.liquidationPrice, units);
  const long = position.side === "long";
  const perLot = lots * (long ? PPM - rate : PPM + rate);
  const price = long ? divRound(now * perLot - delta, perLot, "ceil") : divRound(now * perLot + delta, perLot, "floor");
  if (long) return price <= 0n ? null : priceOfAtoms(price, units);
  return priceOfAtoms(price < 0n ? 0n : price, units);
}

/** An order a figure is stated after: `size` on `side`, filled at `price`, reduce-only where it says so. */
export interface PerpsOrderFill {
  readonly side: PerpsSide;
  readonly size: string;
  readonly price: string;
  readonly reduceOnly?: boolean;
}

export type PerpsCrossLiquidation =
  | { readonly kind: "price"; readonly price: string }
  /** A long the account covers at any price. */
  | { readonly kind: "covered" }
  /**
   * No cross position to state one for: none held and none the order opens, one the order closes, an isolated position
   * in the market, or a reduce-only order the engine refuses (`reduce_only_ok`, `perps/crates/engine/src/engine.rs:944-954`).
   */
  | { readonly kind: "none" };

/**
 * The mark at which the account's cross margin falls short with its position in `market` as it stands, or as `order`
 * would leave it: where the cross equity is the cross positions' maintenance margin, the engine's test
 * (`perps/crates/engine/src/engine.rs:1288-1316`), with every other market's mark held where `account` read it. Past it
 * the engine closes the account's largest cross position first, one clip a tick, which need not be this one. An order's
 * lots join at its fill price, so what the fill gives up against the mark comes out of the equity. The cross equity,
 * less what an exit holds, is `freeCollateral` plus `initialMargin`, and the other positions' maintenance is
 * `maintenanceMargin` less this one's at the mark it was read at, so the price is the engine's to within an atom a lot.
 *
 * An estimate: funding, the other markets' marks, a fill that differs from `order`, and the engine's taker fee, which
 * comes out of the equity at the fill and which this does not count, all move it.
 */
export function perpsCrossLiquidationPrice(market: PerpsMarket, account: PerpsTradingAccount, order?: PerpsOrderFill): PerpsCrossLiquidation {
  const { units } = figuresOf(market);
  const rate = ppmOfPercent(market.maintenanceMarginPercent, "maintenance margin");
  const held = account.positions.find((position) => position.market === market.id);
  if (held !== undefined && held.marginMode !== "cross") return { kind: "none" };
  const heldLots = held === undefined ? 0n : (held.side === "long" ? 1n : -1n) * lotsOrThrow(held.size, units);
  const mark = held === undefined ? 0n : priceOrThrow(held.markPrice, units);
  const orderLots = order === undefined ? 0n : (order.side === "buy" ? 1n : -1n) * lotsOrThrow(order.size, units);
  const reduces = heldLots !== 0n && (heldLots > 0n) !== (orderLots > 0n) && (orderLots < 0n ? -orderLots : orderLots) <= (heldLots < 0n ? -heldLots : heldLots);
  if (order?.reduceOnly === true && !reduces) return { kind: "none" };
  const fillPrice = order === undefined ? 0n : priceOrThrow(order.price, units);
  const heldMaintenance = ppmCeil((heldLots < 0n ? -heldLots : heldLots) * mark, rate);
  const backing = moneyOrThrow(account.freeCollateral, units, "free collateral") + moneyOrThrow(account.initialMargin, units, "initial margin");
  const otherMaintenance = moneyOrThrow(account.maintenanceMargin, units, "maintenance margin") - heldMaintenance;
  // The equity at a mark of zero, over what the other positions must keep: each lot is worth the mark less its price.
  const atZero = backing - otherMaintenance - heldLots * mark - orderLots * fillPrice;
  const lots = heldLots + orderLots;
  if (lots === 0n) return { kind: "none" };
  const atoms = markAtMaintenanceAtoms(lots, atZero, rate);
  return atoms === null ? { kind: "covered" } : { kind: "price", price: priceOfAtoms(atoms, units) };
}

function quotedAtoms(market: PerpsMarket, units: MarketUnits): { readonly bid: bigint; readonly ask: bigint } | null {
  if (market.bid === null || market.ask === null) return null;
  const bid = priceOrThrow(market.bid, units);
  const ask = priceOrThrow(market.ask, units);
  return bid <= 0n || ask < bid ? null : { bid, ask };
}

/**
 * The limit an order on `side` carries for a typed price, as `placeOrder` signs it: on the market's price grid, a buy's
 * rounded down and a sell's up, so the order never accepts worse than was typed. `null` for text that is no decimal, a
 * price that rounds to zero, and one past what the engine takes.
 */
export function perpsLimitPrice(market: PerpsMarket, side: PerpsSide, typed: string): string | null {
  const { units } = figuresOf(market);
  const atoms = atomsOfPrice(typed.trim(), units, side === "buy" ? "floor" : "ceil");
  return atoms === null || atoms <= 0n || atoms > BigInt(Number.MAX_SAFE_INTEGER) ? null : priceOfAtoms(atoms, units);
}

/** The middle of the maker's bid and ask on the smallest size, to the nearest price the market states. `null` while it is not quoting. */
export function perpsMidPrice(market: PerpsMarket): string | null {
  const { units } = figuresOf(market);
  const quoted = quotedAtoms(market, units);
  return quoted === null ? null : priceOfAtoms(divRound(quoted.bid + quoted.ask, 2n, "half-up"), units);
}

/**
 * How far the maker's price for one order of `size` on `side` (`perpsQuotedPrice`) is from the middle of its bid and
 * ask on the smallest size, in percent of that middle: above it for a buy, under it for a sell, never below zero. To four
 * places at most, rounded up. `null` where the maker is not quoting, or quotes no tier that large.
 */
export function perpsSlippagePercent(market: PerpsMarket, side: PerpsSide, size: string): string | null {
  const { units } = figuresOf(market);
  const quoted = quotedAtoms(market, units);
  const price = perpsQuotedPrice(market, side, size);
  if (quoted === null || price === null) return null;
  const twice = priceOrThrow(price, units) * 2n;
  const mid = quoted.bid + quoted.ask;
  const past = side === "buy" ? twice - mid : mid - twice;
  return formatScaled(past <= 0n ? 0n : divRound(past * 1_000_000n, mid, "ceil"), 4);
}

export type PerpsTpSlKind = "take-profit" | "stop-loss";

/** The position a take-profit or a stop-loss closes: one held (`perpsTpSlBasis`), or the one an order would open. */
export interface PerpsTpSlBasis {
  readonly side: "long" | "short";
  readonly entryPrice: string;
  /** What a return is counted on: the position's value at its entry over its margin, `"5"` for 5x. */
  readonly leverage: string;
  /** Where the position is liquidated, where a price is stated for it: a stop-loss at or past it is never reached. */
  readonly liquidationPrice?: string | null;
  /**
   * The price a trigger must stand clear of, or it would fire as it is placed: the market's mark where absent, and the
   * order's own price for the exits of an order that rests until it fills (`PerpsOrderRequest.takeProfitPrice`).
   */
  readonly reference?: string;
}

export type PerpsTpSlCheck =
  /**
   * `triggerPrice` is on the market's price grid. `percent` is what the position's margin has made there for a
   * take-profit, or lost for a stop-loss, to two places: negative for a take-profit under a long's entry (over a
   * short's), and for a stop-loss past the entry in profit. `pastLiquidation`: a stop-loss at or beyond the basis's
   * `liquidationPrice`, which the position is liquidated before the mark reaches.
   */
  | { readonly ok: true; readonly triggerPrice: string; readonly percent: string; readonly pastLiquidation: boolean }
  /** `malformed`: no non-negative decimal. `zero`: a price the grid reads as zero, or a loss the price cannot fall far enough to take. */
  | { readonly ok: false; readonly reason: "malformed" | "zero" }
  /** The market's mark is already at or past it, so the order would fire at once: it fires from `above` the mark or from `below` it. */
  | { readonly ok: false; readonly reason: "would-trigger"; readonly fires: "above" | "below" };

/** Whether the order fires on a rising mark: a long's take-profit and a short's stop-loss; the other two on a falling one. */
function tpSlRises(side: PerpsTpSlBasis["side"], kind: PerpsTpSlKind): boolean {
  return (kind === "take-profit") === (side === "long");
}

function positiveRatio(literal: string, what: string): Ratio {
  const ratio = ratioOrNull(literal);
  if (ratio === null || ratio.n <= 0n) throw bad(`${what} ${JSON.stringify(literal)} is not a positive decimal`);
  return ratio;
}

/**
 * Where a take-profit or a stop-loss stands, typed as a price or as a percent of the position's margin, each stated
 * from the other. A percent moves the price from the entry by that share of it over the leverage, in profit for a
 * take-profit and in loss for a stop-loss, then to the nearest price the market states. The order rests as a stop on
 * the closing side and fires on the mark: a long's take-profit and a short's stop-loss once it rises to the trigger,
 * the other two once it falls to it, so a trigger the mark has already reached is refused. Not counted in the
 * percent: the fill, a market order at the maker's price once the stop fires, the taker fee, and funding.
 */
export function perpsTpSlTrigger(market: PerpsMarket, basis: PerpsTpSlBasis, kind: PerpsTpSlKind, typed: { readonly price: string } | { readonly percent: string }): PerpsTpSlCheck {
  const { units } = figuresOf(market);
  const entry = positiveRatio(basis.entryPrice, "entry price");
  const leverage = positiveRatio(basis.leverage, "leverage");
  const rises = tpSlRises(basis.side, kind);
  const perUnit = pow10(units.decimals);
  let trigger: bigint | null;
  if ("price" in typed) {
    trigger = atomsOfPrice(typed.price, units, "half-up");
  } else {
    const percent = ratioOrNull(typed.percent);
    if (percent === null || percent.n < 0n) return { ok: false, reason: "malformed" };
    // entry × (1 ± percent / (100 × leverage)), as atoms per lot.
    const whole = 100n * leverage.n * percent.d;
    const moved = rises ? whole + percent.n * leverage.d : whole - percent.n * leverage.d;
    trigger = moved <= 0n ? 0n : divRound(entry.n * moved * perUnit, entry.d * whole * units.lotsPerUnit, "half-up");
  }
  if (trigger === null) return { ok: false, reason: "malformed" };
  if (trigger <= 0n) return { ok: false, reason: "zero" };
  const from = priceOrThrow(basis.reference ?? market.markPrice, units);
  if (rises ? trigger <= from : trigger >= from) return { ok: false, reason: "would-trigger", fires: rises ? "above" : "below" };
  const liquidation = kind === "stop-loss" && typeof basis.liquidationPrice === "string" ? priceOrThrow(basis.liquidationPrice, units) : null;
  const pastLiquidation = liquidation !== null && (rises ? trigger >= liquidation : trigger <= liquidation);
  // The trigger's distance from the entry, in the direction the order is for, over the entry and times the leverage.
  const past = trigger * units.lotsPerUnit * entry.d - entry.n * perUnit;
  const gained = (basis.side === "long" ? past : -past) * (kind === "take-profit" ? 1n : -1n);
  return { ok: true, triggerPrice: priceOfAtoms(trigger, units), percent: formatScaled(divRound(gained * leverage.n * 10_000n, entry.n * perUnit * leverage.d, "half-up"), 2), pastLiquidation };
}

/**
 * What the take-profit and the stop-loss of a held position are counted from. An isolated position's leverage is its
 * value at its entry over the margin it holds now, so a percent is that share of the margin; `null` where the margin
 * is not positive. A cross position's is the one the account set for its market, the market's largest with none set.
 * The liquidation price is the engine's for an isolated position and `perpsCrossLiquidationPrice` for a cross one.
 */
export function perpsTpSlBasis(market: PerpsMarket, position: PerpsPosition, account: PerpsTradingAccount): PerpsTpSlBasis | null {
  const { side, entryPrice } = position;
  if (position.marginMode === "cross") {
    const liquidation = perpsCrossLiquidationPrice(market, account);
    return { side, entryPrice, leverage: account.leverage[market.id] ?? market.maxLeverage, liquidationPrice: liquidation.kind === "price" ? liquidation.price : null };
  }
  const { units } = figuresOf(market);
  const entry = positiveRatio(entryPrice, "entry price");
  const margin = moneyOrThrow(position.margin, units, "margin");
  if (margin <= 0n) return null;
  const leverage = divRound(lotsOrThrow(position.size, units) * entry.n * pow10(units.decimals) * 10_000n, entry.d * units.lotsPerUnit * margin, "half-up");
  return leverage <= 0n ? null : { side, entryPrice, leverage: formatScaled(leverage, 4), liquidationPrice: position.liquidationPrice };
}

/** How much of `position` a resting take-profit or stop-loss closes: what remains of the order, and no more than the position holds. */
export function perpsTpSlCloseSize(position: Pick<PerpsPosition, "size">, order: Pick<PerpsOpenOrder, "remaining">): string {
  return compareDecimals(order.remaining, position.size) > 0 ? position.size : order.remaining;
}

/**
 * What a position of `size` opened at `entryPrice` has made once `size` of it is closed at `price`, in the collateral,
 * rounded down to the atom: negative for a loss. An estimate of a take-profit's or a stop-loss's outcome at its
 * trigger: the fill is a market order at the maker's price once the stop fires, and the taker fee and funding are not
 * counted.
 */
export function perpsTpSlPnl(market: PerpsMarket, side: PerpsTpSlBasis["side"], size: string, entryPrice: string, price: string): string {
  const { units } = figuresOf(market);
  const entry = positiveRatio(entryPrice, "entry price");
  const lots = lotsOrThrow(size, units);
  const exit = priceOrThrow(price, units);
  const perUnit = pow10(units.decimals);
  const made = lots * (exit * units.lotsPerUnit * entry.d - entry.n * perUnit);
  return moneyOfAtoms(divRound(side === "long" ? made : -made, entry.d * units.lotsPerUnit, "floor"), units);
}

/** A position's resting take-profits and stop-losses, each in the order the account lists them. */
export interface PerpsTpSlOrders {
  readonly takeProfit: readonly PerpsOpenOrder[];
  readonly stopLoss: readonly PerpsOpenOrder[];
}

/**
 * Which of an account's resting `orders` stand as the take-profit and the stop-loss of `position`: the reduce-only
 * stops in its market on its closing side, by the way each fires. One the mark rises to takes a long's profit and
 * stops a short's loss; one it falls to, the reverse. A stop that is not reduce-only could open a position, so it is
 * neither.
 */
export function perpsTpSlOrders(position: Pick<PerpsPosition, "market" | "side">, orders: readonly PerpsOpenOrder[]): PerpsTpSlOrders {
  const closing: PerpsSide = position.side === "long" ? "sell" : "buy";
  const own = orders.filter((order) => order.market === position.market && order.type === "stop" && order.reduceOnly && order.side === closing && order.triggerDirection !== null);
  const rising = (kind: PerpsTpSlKind): "above" | "below" => (tpSlRises(position.side, kind) ? "above" : "below");
  return { takeProfit: own.filter((order) => order.triggerDirection === rising("take-profit")), stopLoss: own.filter((order) => order.triggerDirection === rising("stop-loss")) };
}

/**
 * Whether `moveTpSl` moves this take-profit or stop-loss of `position`: one that has not triggered, fills at the
 * market, closes the whole position and is no `bracketed` exit, while none of the account's resting `orders` could grow
 * the position. A move rests the new order before it cancels the old, and two that each close the whole position close
 * it once, as long as it does not grow between the two. A bracketed exit's replacement would be no sibling of the other
 * exit, so a fill of one would no longer take its lots off the other.
 */
export function perpsTpSlMovable(position: Pick<PerpsPosition, "market" | "side" | "size">, order: Pick<PerpsOpenOrder, "remaining" | "triggered" | "limitPrice" | "bracketed">, orders: readonly Pick<PerpsOpenOrder, "market" | "side" | "reduceOnly">[]): boolean {
  const opening: PerpsSide = position.side === "long" ? "buy" : "sell";
  const grows = orders.some((resting) => resting.market === position.market && resting.side === opening && !resting.reduceOnly);
  return !grows && !order.triggered && !order.bracketed && order.limitPrice === null && compareDecimals(order.remaining, position.size) >= 0;
}

/** Where closing a position nets its trade zero; why none is stated. */
export type PerpsBreakeven =
  /**
   * The lowest price a long's close must fill at, or the highest a short's, to leave its profit, fees and funding at
   * zero or better, paying the taker fee on that close (`closeFee`), at the fee rate and funding of now.
   */
  | { readonly kind: "price"; readonly price: string; readonly closeFee: string }
  /** A long whose profit taken and funding already pay for it at any price. */
  | { readonly kind: "covered" }
  /** A short no positive close price pays for. */
  | { readonly kind: "never" }
  /** `no-fee-rate`: the engine states no taker fee, so the close is not counted. `no-trade`: it states nothing of the position since it opened. */
  | { readonly kind: "unstated"; readonly reason: "no-fee-rate" | "no-trade" };

function takerFeePpm(market: PerpsMarket): bigint | null {
  return market.takerFeePercent === null ? null : ppmOfPercent(market.takerFeePercent, "taker fee");
}

/**
 * The price for `lots` carried at `cost` atoms, with `earned` atoms already in hand (profit taken and funding less fees),
 * at which closing them at a taker fee of `feePpm` nets nothing (`ppm_ceil`, `perps/crates/core/src/lib.rs:31-40`): a
 * long's rounded up and a short's down, so a close at the price stated never nets below zero. Below a fee of 100%,
 * a long's proceeds `N` keep `N - ceil(N × rate)`, which is `floor(N × (1 - rate))`, so no further atom is needed.
 */
function breakevenAtoms(side: "long" | "short", lots: bigint, cost: bigint, earned: bigint, feePpm: bigint, units: MarketUnits): PerpsBreakeven {
  const owed = side === "long" ? cost - earned : cost + earned;
  if (side === "long" && owed <= 0n) return { kind: "covered" };
  if (side === "short" && owed <= 0n) return { kind: "never" };
  if (side === "long" && feePpm >= PPM) return { kind: "never" };
  const scale = lots * (side === "long" ? PPM - feePpm : PPM + feePpm);
  const price = divRound(owed * PPM, scale, side === "long" ? "ceil" : "floor");
  if (price <= 0n) return { kind: "never" };
  return { kind: "price", price: priceOfAtoms(price, units), closeFee: moneyOfAtoms(ppmCeil(lots * price, feePpm), units) };
}

/** The taker fee an order of `size` at `price` pays, as the engine charges it; `null` where the market states no rate. */
export function perpsTakerFee(market: PerpsMarket, size: string, price: string): string | null {
  const { units } = figuresOf(market);
  const feePpm = takerFeePpm(market);
  return feePpm === null ? null : moneyOfAtoms(ppmCeil(lotsOrThrow(size, units) * priceOrThrow(price, units), feePpm), units);
}

/**
 * What a held position's lots cost, exactly, from the same read: the engine states its entry as a per-lot average
 * rounded down, but its profit is `size × mark - cost` (`Position::open_pnl`, `perps/crates/engine/src/state.rs`), so
 * the mark and that profit give the cost to the atom.
 */
function heldCost(position: PerpsPosition, lots: bigint, units: MarketUnits): bigint {
  const atMark = lots * priceOrThrow(position.markPrice, units);
  const pnl = moneyOrThrow(position.unrealizedPnl, units, "unrealized PnL");
  return position.side === "long" ? atMark - pnl : atMark + pnl;
}

/**
 * What a held position would state were `price` its mark: its profit against its exact cost (`heldCost`), and that over
 * the margin behind it, as `PerpsPosition.unrealizedPnl` and `returnOnMarginPercent` are counted, so at its own mark it
 * states those two. The size, the cost and the margin are the position's as it stands: at an earlier price this is not
 * what the account showed then where the position has been grown, reduced or its margin changed since. Fees and
 * funding are in neither figure.
 */
export function perpsPositionAt(market: PerpsMarket, position: PerpsPosition, price: string): Pick<PerpsPosition, "unrealizedPnl" | "returnOnMarginPercent"> {
  const { units } = figuresOf(market);
  const lots = lotsOrThrow(position.size, units);
  const worth = lots * priceOrThrow(price, units);
  const cost = heldCost(position, lots, units);
  const pnl = position.side === "long" ? worth - cost : cost - worth;
  const returned = position.marginBehind === null ? null : returnOnMarginHundredths(pnl, moneyOrThrow(position.marginBehind, units, "margin"));
  return { unrealizedPnl: moneyOfAtoms(pnl, units), returnOnMarginPercent: returned === null ? null : formatScaled(returned, 2) };
}

function earnedOf(trade: NonNullable<PerpsPosition["trade"]>, units: MarketUnits): bigint {
  return moneyOrThrow(trade.realizedPnl, units, "realized PnL") - moneyOrThrow(trade.feesPaid, units, "fees") + moneyOrThrow(trade.fundingReceived, units, "funding");
}

/**
 * Where a held position breaks even (`PerpsBreakeven`): its exact cost, what it has closed, paid in fees and been paid
 * in funding since it was opened (`PerpsPosition.trade`), and the taker fee on closing the rest. A price to fill the
 * close at, not a mark: a long closes at the maker's bid, under the mark. Funding to come is not counted.
 */
export function perpsBreakeven(market: PerpsMarket, position: PerpsPosition): PerpsBreakeven {
  const { units } = figuresOf(market);
  const feePpm = takerFeePpm(market);
  if (feePpm === null) return { kind: "unstated", reason: "no-fee-rate" };
  if (position.trade === null) return { kind: "unstated", reason: "no-trade" };
  const lots = lotsOrThrow(position.size, units);
  return breakevenAtoms(position.side, lots, heldCost(position, lots, units), earnedOf(position.trade, units), feePpm, units);
}

/**
 * Where the position an order of `size` at `price` leaves breaks even, its taker fee counted. Against no position, the
 * one it opens. Growing `position`, that position with the order's lots, cost and fee. Turning it around, the new
 * position it opens, with the share of the fee the engine gives it: the fee less the closed lots' share, rounded down
 * (`State::trade`). `null` for an order that only shrinks or closes `position`, which leaves no new position to state.
 */
export function perpsOrderBreakeven(market: PerpsMarket, side: PerpsSide, size: string, price: string, position: PerpsPosition | null = null): PerpsBreakeven | null {
  const { units } = figuresOf(market);
  const feePpm = takerFeePpm(market);
  const lots = lotsOrThrow(size, units);
  const at = priceOrThrow(price, units);
  const opening = side === "buy" ? "long" : "short";
  const held = position === null ? 0n : lotsOrThrow(position.size, units);
  if (position !== null && position.side !== opening && lots <= held) return null;
  if (feePpm === null) return { kind: "unstated", reason: "no-fee-rate" };
  const fee = ppmCeil(lots * at, feePpm);
  if (position === null || held === 0n) return breakevenAtoms(opening, lots, lots * at, -fee, feePpm, units);
  if (position.side === opening) {
    if (position.trade === null) return { kind: "unstated", reason: "no-trade" };
    return breakevenAtoms(opening, held + lots, heldCost(position, held, units) + lots * at, earnedOf(position.trade, units) - fee, feePpm, units);
  }
  const opened = lots - held;
  return breakevenAtoms(opening, opened, opened * at, -(fee - (fee * held) / lots), feePpm, units);
}
