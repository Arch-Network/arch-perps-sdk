import { compareDecimals } from "../domain/decimal.js";
import { atomsOfPrice, lotsOfSize, priceOfAtoms, sizeOfLots, unitsOfMarket, type PerpsOrderPrices } from "./math.js";
import type { PerpsMakerQuotes, PerpsMarket, PerpsSide } from "./core-types.js";

interface MakerQuotePoint {
  readonly size: number;
  readonly notional: number;
  readonly buy: number;
  readonly sell: number;
  readonly buyPrice: string;
  readonly sellPrice: string;
}

/** Display only: the maker curve from one lot to its largest size, each side in basis points from its mid. */
function perpsMakerQuoteCurve(market: Pick<PerpsMarket, "lotSize">, snapshot: PerpsMakerQuotes | null): { readonly at: (fraction: number) => MakerQuotePoint; readonly midpoint: string } | null {
  const model = snapshot?.model ?? null;
  if (snapshot === null || model === null || snapshot.maxSize === null || snapshot.lotSize !== market.lotSize) return null;
  const midpoint = model.mid;
  const min = Number(snapshot.lotSize);
  const max = Number(snapshot.maxSize);
  if (!Number.isFinite(midpoint) || midpoint <= 0 || !Number.isFinite(min) || min <= 0 || !Number.isFinite(max) || max < min) return null;
  const at = (fraction: number): MakerQuotePoint => {
    const size = fraction <= 0 ? min : fraction >= 1 ? max : min + fraction * (max - min);
    const { buy, sell } = curvePrices(model, size);
    return {
      size,
      notional: size * midpoint,
      buy: (buy - midpoint) / midpoint * 10_000,
      sell: (sell - midpoint) / midpoint * 10_000,
      buyPrice: buy.toFixed(12),
      sellPrice: sell.toFixed(12),
    };
  };
  const boundaries = [at(0), at(1)];
  if (model.bpsPer100k * model.impactK < 0) {
    const rootNotional = -model.impactK / (2 * model.bpsPer100k / 100_000);
    const turnSize = rootNotional ** 2 / model.mid;
    if (turnSize > min && turnSize < max) boundaries.push(at((turnSize - min) / (max - min)));
  }
  if (!boundaries.every(({ buy, sell }) => Number.isFinite(buy) && Number.isFinite(sell) && buy >= sell && sell > -10_000)) return null;
  return { at, midpoint: midpoint.toFixed(12) };
}

function curvePrices(model: NonNullable<PerpsMakerQuotes["model"]>, size: number): { readonly buy: number; readonly sell: number } {
  const notional = size * model.mid;
  const impact = model.bpsPer100k * notional / 100_000 + model.impactK * Math.sqrt(notional);
  return {
    buy: model.mid * (1 + (model.buyBps + impact) / 10_000),
    sell: model.mid * (1 - (model.sellBps + impact) / 10_000),
  };
}

/** Prices at whole lots for the ticket, rounded to the venue's price grid. */
export function perpsMakerOrderPrices(market: PerpsMarket, snapshot: PerpsMakerQuotes): PerpsOrderPrices | null {
  const { maxSize, model } = snapshot;
  if (maxSize === null || model === null || snapshot.market !== market.id || perpsMakerQuoteCurve(market, snapshot) === null) return null;
  const units = unitsOfMarket(market);
  const maxLots = lotsOfSize(maxSize, units);
  if (maxLots === null || maxLots === 0n) return null;
  const priceOf = (side: PerpsSide, lots: bigint | null): string | null => {
    if (lots === null || lots === 0n || lots > maxLots) return null;
    const point = curvePrices(model, Number(sizeOfLots(lots, units)));
    const price = side === "buy" ? point.buy : point.sell;
    const atoms = atomsOfPrice(price.toFixed(12), units, side === "buy" ? "ceil" : "floor");
    return atoms === null || atoms <= 0n ? null : priceOfAtoms(atoms, units);
  };
  const turning = model.bpsPer100k * model.impactK < 0
    ? (-model.impactK / (2 * model.bpsPer100k / 100_000)) ** 2 / model.mid * Number(units.lotsPerUnit)
    : 0;
  return {
    maxSize,
    midpoint: model.mid.toFixed(12),
    priceAt: (side, size) => priceOf(side, lotsOfSize(size, units)),
    bounds(side, from, to) {
      const first = priceOf(side, from);
      const last = priceOf(side, to);
      if (first === null || last === null) return null;
      let low = compareDecimals(first, last) <= 0 ? first : last;
      let high = low === first ? last : first;
      // The linear and square-root terms can turn once. Rounding is monotone in the price, so the extrema on the
      // lot grid are at an endpoint or at one of the whole lots on either side of the turn.
      if (turning > Number(from) && turning < Number(to)) {
        for (const lots of [Math.floor(turning), Math.ceil(turning)]) {
          const price = priceOf(side, BigInt(lots));
          if (price === null) continue;
          if (compareDecimals(price, low) < 0) low = price;
          if (compareDecimals(price, high) > 0) high = price;
        }
      }
      return { low, high };
    },
  };
}
