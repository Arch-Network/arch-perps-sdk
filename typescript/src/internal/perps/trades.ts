import { formatScaled } from "../domain/decimal.js";
import { divRound } from "../domain/rounding.js";
import { atomsOfMoney, atomsOfPrice, lotsOfSize, moneyOfAtoms, returnOnMarginHundredths, sizeOfLots, tradeMargin, unitsOfMarket, type MarketUnits } from "./math.js";
import type { PerpsFill, PerpsMarket, PerpsPosition } from "./core-types.js";

/** A position from the fill that opened it, from flat or by turning one around, to the fill that left it flat or turned it. */
export interface PerpsTrade {
  /** Unique among the trades: its first kept fill's id and its side, or for an open position no kept fill tells, its market's. */
  readonly id: string;
  readonly market: number;
  readonly symbol: string;
  readonly side: "long" | "short";
  /** `liquidated` where a liquidation closed it. */
  readonly status: "open" | "closed" | "liquidated";
  /** `null` where it opened before the fills the engine keeps for the account and no open position states when. */
  readonly openedAt: string | null;
  readonly closedAt: string | null;
  /** The most it held. */
  readonly size: string;
  /**
   * The average price of the lots it opened, open or closed. Where it opened before the fills kept, the lots it held
   * then count at their average entry; for an open position no kept fill tells, its entry is the position's.
   */
  readonly entryPrice: string;
  /** The average price of the lots it closed; `null` where it has closed none. */
  readonly exitPrice: string | null;
  readonly closedSize: string;
  /** What the lots it closed made against their entry, before fees and funding; negative for a loss. */
  readonly realizedPnl: string;
  /** What the lots it holds have made since they were opened, at the mark; `null` for a closed trade, and where its position is not read. */
  readonly unrealizedPnl: string | null;
  /** The taker and builder fees and a liquidation's fee its fills paid. */
  readonly fees: string;
  /** Funding paid to it; negative when it paid. */
  readonly funding: string;
  /** `realizedPnl` and `unrealizedPnl` with the funding, less the fees; `null` for an open trade whose mark's profit is not read, and for one whose close is not read. */
  readonly netPnl: string | null;
  /** The mode the fill that opened it set, which its position kept until it closed; `null` where it opened before the fills kept. */
  readonly marginMode: "cross" | "isolated" | null;
  /**
   * A closed trade's `netPnl` over the margin behind it, as a percent to two places, half-up: `"24"` is 24%, negative
   * for a loss, counted as a held position's is (`PerpsPosition.returnOnMarginPercent`). A cross trade set nothing
   * aside, so its margin is what the lots it opened, at the prices they filled at, needed to open at the leverage the
   * account has set for the market now (the market's largest with none set): the figure moves when that leverage is
   * changed, and is not what the account held against the trade where it was changed since. An isolated trade's is
   * what its fills set aside (`PerpsFill.isolatedMargin`), never counted as less than those lots need at the market's
   * largest leverage; margin the owner added or took out between fills is on no fill, and is not counted. `null` for an
   * open trade, whose position states its own; for one not `complete`, or whose close is not read; and for a cross
   * trade where no `leverage` is given, or the market's is no leverage an account read states. Across a share split
   * the engine restates a kept fill in the new lot, its price to the nearest atom a lot (`Fill::rescale`,
   * `perps/crates/engine/src/state.rs`), so the cost of a trade opened before one, its average entry and this return
   * are off by up to half an atom a lot.
   */
  readonly returnOnMarginPercent: string | null;
  /**
   * The leverage a cross trade's `returnOnMarginPercent` is counted at: the account's for the market, no more than the
   * market's largest, which it is with none set. `null` wherever that return is, and for an isolated trade, whose
   * margin is its fills' and states no leverage.
   */
  readonly returnLeverage: string | null;
  /**
   * Its fills are kept from its open to now: false where it opened before them, so its size, exit and closed size count
   * only the fills kept, and for one a newer position proves closed by a fill not yet read (`closedAt` then `null`).
   */
  readonly complete: boolean;
  /**
   * Its profit, fees and funding count it from its open: its fills are, or the engine states its open position's since
   * it opened. False where neither: what it paid and closed before the fills kept is missing.
   */
  readonly countsFromOpen: boolean;
  /** Oldest first. */
  readonly fills: readonly PerpsFill[];
}

export interface PerpsTradeHistory {
  /** The latest activity first: every open trade, then the closed ones by the fill that closed them. */
  readonly trades: readonly PerpsTrade[];
  /** Newest first: fills from before the engine stated what each did to the position, which no trade can be told from. */
  readonly unplaced: readonly PerpsFill[];
}

interface Building {
  readonly market: PerpsMarket;
  readonly units: MarketUnits;
  readonly side: "long" | "short";
  readonly complete: boolean;
  readonly openedAt: string | null;
  /** The fill that opened it, which names it (`PerpsFillOutcome.openedFillId`); `null` for one opened before the engine kept it. */
  readonly opening: string | null;
  readonly fills: PerpsFill[];
  /** Whether the fill that opened it brought margin (`Position::trade`, `perps/crates/engine/src/state.rs`); `null` for one opened before the fills kept. */
  readonly isolated: boolean | null;
  /** What the fills that opened and grew an isolated one moved into its margin. */
  aside: bigint;
  /** The latest of its fills. */
  lastFill: bigint;
  /** Lots held now, signed. */
  held: bigint;
  most: bigint;
  openLots: bigint;
  openCost: bigint;
  closedLots: bigint;
  closedValue: bigint;
  realized: bigint;
  fees: bigint;
  funding: bigint;
  status: PerpsTrade["status"];
  closedAt: string | null;
  /** Ended by a fill no longer kept, which a newer position proves: what it closed then is missing. */
  closeLost: boolean;
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function signum(value: bigint): bigint {
  return value < 0n ? -1n : value > 0n ? 1n : 0n;
}

function lotsOrZero(size: string, units: MarketUnits): bigint {
  return lotsOfSize(size, units) ?? 0n;
}

function priceAtoms(price: string, units: MarketUnits): bigint {
  return atomsOfPrice(price, units, "half-up") ?? 0n;
}

function start(market: PerpsMarket, units: MarketUnits, side: "long" | "short", complete: boolean, openedAt: string | null, opening: string | null, isolated: boolean | null): Building {
  return { market, units, side, complete, openedAt, opening, isolated, aside: 0n, fills: [], lastFill: -1n, held: 0n, most: 0n, openLots: 0n, openCost: 0n, closedLots: 0n, closedValue: 0n, realized: 0n, fees: 0n, funding: 0n, status: "open", closedAt: null, closeLost: false };
}

/** `margin` is what the fill brought: a cross position that grows keeps none of it. */
function grow(trade: Building, lots: bigint, price: bigint, margin: bigint): void {
  trade.held += trade.side === "long" ? lots : -lots;
  trade.openLots += lots;
  trade.openCost += lots * price;
  if (trade.isolated === true) trade.aside += margin;
  trade.most = abs(trade.held) > trade.most ? abs(trade.held) : trade.most;
}

/**
 * Whether `position` is the open trade the fills tell: the engine names a trade by the fill that opened it, which the
 * trade's own fills name too. A position the engine states no trade for, opened before it kept them, is matched only to
 * a trade that also names none, on its side and at its size: nothing else tells the two apart.
 */
function sameTrade(trade: Building, position: PerpsPosition): boolean {
  if (trade.status !== "open" || position.side !== trade.side) return false;
  if (position.trade === null) return trade.opening === null && lotsOrZero(position.size, trade.units) === abs(trade.held);
  return trade.opening !== null && position.trade.openedFillId === trade.opening;
}

/** A position read from before the trade's latest kept fill: its figures and its mark trail the fills. */
function trails(trade: Building, position: PerpsPosition): boolean {
  return position.trade !== null && BigInt(position.trade.lastFillId) < trade.lastFill;
}

/**
 * An average price, `value` atoms over `lots`, per unit to the nearest atom: a lot can be a millionth of a unit, so a
 * price per lot in whole atoms would round a unit's price to whole dollars.
 */
function perUnit(value: bigint, lots: bigint, units: MarketUnits): string {
  return lots === 0n ? "0" : formatScaled(divRound(value * units.lotsPerUnit, lots, "half-up"), units.decimals);
}

/** `leverage` is the one the account has set for the trade's market, `null` for none; `undefined` where the account's are not given. */
function finish(trade: Building, live: PerpsPosition | undefined, leverage: string | null | undefined): PerpsTrade {
  const open = trade.status === "open";
  const { units } = trade;
  const engine = live?.trade ?? null;
  const realized = engine === null ? trade.realized : atomsOfMoney(engine.realizedPnl, units);
  const fees = engine === null ? trade.fees : atomsOfMoney(engine.feesPaid, units);
  const funding = engine === null ? trade.funding : atomsOfMoney(engine.fundingReceived, units);
  const unrealized = live === undefined ? null : atomsOfMoney(live.unrealizedPnl, units);
  const first = trade.fills[0];
  const whole = trade.complete && !trade.closeLost;
  const margin = open || !whole || trade.isolated === null || (!trade.isolated && leverage === undefined) ? null : tradeMargin(trade.market, trade.openCost, trade.isolated ? trade.aside : null, leverage ?? null);
  const returned = margin === null ? null : returnOnMarginHundredths(realized + funding - fees, margin.atoms);
  return {
    id: `${first === undefined ? "" : first.id}:${trade.side}`,
    market: trade.market.id,
    symbol: trade.market.symbol,
    side: trade.side,
    status: trade.status,
    openedAt: engine?.openedAt ?? trade.openedAt,
    closedAt: trade.closedAt,
    size: sizeOfLots(trade.most, units),
    entryPrice: perUnit(trade.openCost, trade.openLots, units),
    exitPrice: trade.closedLots === 0n ? null : perUnit(trade.closedValue, trade.closedLots, units),
    closedSize: sizeOfLots(trade.closedLots, units),
    realizedPnl: moneyOfAtoms(realized, units),
    unrealizedPnl: unrealized === null ? null : moneyOfAtoms(unrealized, units),
    fees: moneyOfAtoms(fees, units),
    funding: moneyOfAtoms(funding, units),
    netPnl: (open && unrealized === null) || trade.closeLost ? null : moneyOfAtoms(realized + (unrealized ?? 0n) + funding - fees, units),
    marginMode: trade.isolated === null ? null : trade.isolated ? "isolated" : "cross",
    returnOnMarginPercent: returned === null ? null : formatScaled(returned, 2),
    returnLeverage: returned === null || margin === null ? null : margin.leverage,
    complete: whole,
    countsFromOpen: (trade.complete || engine !== null) && !trade.closeLost,
    fills: trade.fills,
  };
}

/** An open position no kept fill tells: the engine's figures for it, and nothing of its fills. */
function fromPosition(market: PerpsMarket, position: PerpsPosition): PerpsTrade {
  const units = unitsOfMarket(market);
  const engine = position.trade;
  const realized = engine === null ? 0n : atomsOfMoney(engine.realizedPnl, units);
  const fees = engine === null ? 0n : atomsOfMoney(engine.feesPaid, units);
  const funding = engine === null ? 0n : atomsOfMoney(engine.fundingReceived, units);
  const unrealized = atomsOfMoney(position.unrealizedPnl, units);
  return {
    id: `position:${String(market.id)}`,
    market: market.id,
    symbol: market.symbol,
    side: position.side,
    status: "open",
    openedAt: engine?.openedAt ?? null,
    closedAt: null,
    size: position.size,
    entryPrice: position.entryPrice,
    exitPrice: null,
    closedSize: "0",
    realizedPnl: moneyOfAtoms(realized, units),
    unrealizedPnl: moneyOfAtoms(unrealized, units),
    fees: moneyOfAtoms(fees, units),
    funding: moneyOfAtoms(funding, units),
    netPnl: moneyOfAtoms(realized + unrealized + funding - fees, units),
    marginMode: position.marginMode,
    returnOnMarginPercent: null,
    returnLeverage: null,
    complete: false,
    countsFromOpen: engine !== null,
    fills: [],
  };
}

/**
 * The account's fills told apart into trades, market by market, by what each fill states it did to the position it
 * met: a fill from flat opens one, a fill that leaves the position flat closes it, and one that turns it around closes
 * one and opens the next, its fee shared between the two by their lots. A trade's realized profit and fees are its
 * fills'; its funding is what its closing fill states the position was paid. An open trade that is the position
 * `positions` lists in its market (`sameTrade`, by the fill that opened it) takes the engine's own figures for it,
 * which count from its open whatever fills are kept, and its mark's profit, unless that read trails the trade's latest
 * fill, when the fills' figures stand and the mark's profit is not stated. A position no kept fill tells is a trade of
 * its own; one the fills show closed is not listed again. `leverage` is what the account has set by market
 * (`PerpsTradingAccount.leverage`), which a closed cross trade's return on margin is counted at; without it such a
 * trade states none.
 *
 * The engine keeps an account's latest fills only, so the oldest trade in a market can have opened before them: it
 * starts from the position its first kept fill met, and is not `complete`.
 */
export function perpsTrades(markets: readonly PerpsMarket[], fills: readonly PerpsFill[], positions: readonly PerpsPosition[] | null, leverage: Readonly<Record<number, string>> | null = null): PerpsTradeHistory {
  const unplaced: PerpsFill[] = [];
  const byMarket = new Map<number, { readonly market: PerpsMarket; readonly kept: PerpsFill[] }>();
  for (const fill of fills) {
    const market = markets.find((listed) => listed.id === fill.market);
    if (fill.outcome === null || market === undefined) {
      unplaced.push(fill);
      continue;
    }
    const entry = byMarket.get(fill.market) ?? { market, kept: [] };
    entry.kept.push(fill);
    byMarket.set(fill.market, entry);
  }
  const done: { readonly open: boolean; readonly last: bigint; readonly trade: PerpsTrade }[] = [];
  const told = new Set<number>();
  const ended = new Set<string>();
  /** The latest opening fill among the trades the fills tell, by market: a position opened before it has ended. */
  const latest = new Map<number, bigint>();
  for (const [id, { market, kept }] of byMarket) {
    const units = unitsOfMarket(market);
    const set = leverage === null ? undefined : (leverage[id] ?? null);
    const position = positions?.find((held) => held.market === id);
    const liveOf = (trade: Building): PerpsPosition | undefined => {
      if (position === undefined || !sameTrade(trade, position)) return undefined;
      told.add(id);
      // A position with no fill to name says nothing of when it was read, so its mark is never taken as current.
      return position.trade === null || trails(trade, position) ? undefined : position;
    };
    const opened = (trade: Building): void => {
      if (trade.opening !== null && BigInt(trade.opening) > (latest.get(id) ?? -1n)) latest.set(id, BigInt(trade.opening));
    };
    const ordered = [...kept].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    let current: Building | null = null;
    let lastId = 0n;
    for (const fill of ordered) {
      const outcome = fill.outcome;
      if (outcome === null) continue;
      lastId = BigInt(fill.id);
      const lots = lotsOrZero(fill.size, units);
      const price = priceAtoms(fill.price, units);
      const signed = fill.side === "buy" ? lots : -lots;
      const before = outcome.before === null ? 0n : (outcome.before.side === "long" ? 1n : -1n) * lotsOrZero(outcome.before.size, units);
      const after = before + signed;
      const fee = atomsOfMoney(outcome.fee, units) + (outcome.builderFee === undefined ? 0n : atomsOfMoney(outcome.builderFee, units));
      const margin = atomsOfMoney(fill.isolatedMargin, units);
      if (before === 0n) {
        current = start(market, units, signed > 0n ? "long" : "short", true, fill.time, fill.id, margin > 0n);
      } else if (current === null) {
        current = start(market, units, before > 0n ? "long" : "short", false, null, outcome.openedFillId, null);
        grow(current, abs(before), priceAtoms(outcome.before?.entryPrice ?? "0", units), 0n);
      }
      const trade: Building = current;
      trade.fills.push(fill);
      trade.lastFill = lastId;
      opened(trade);
      // Funding is the position's since its open, so a fill that opens one states none of it.
      if (before !== 0n) trade.funding = atomsOfMoney(outcome.funding, units);
      if (before === 0n || signum(before) === signum(signed)) {
        grow(trade, lots, price, margin);
        trade.fees += fee;
        continue;
      }
      const closing = abs(after) === 0n || signum(after) !== signum(before) ? abs(before) : lots;
      const closingFee = (fee * closing) / lots;
      trade.held -= trade.side === "long" ? closing : -closing;
      trade.closedLots += closing;
      trade.closedValue += closing * price;
      trade.realized += atomsOfMoney(outcome.closedPnl, units);
      trade.fees += closingFee;
      if (closing < abs(before)) continue;
      trade.status = fill.kind === "liquidation" ? "liquidated" : "closed";
      trade.closedAt = fill.time;
      done.push({ open: false, last: lastId, trade: finish(trade, undefined, set) });
      if (trade.opening !== null) ended.add(trade.opening);
      current = null;
      if (after !== 0n) {
        // A position a fill starts by turning one around takes all the margin the fill brought.
        current = start(market, units, after > 0n ? "long" : "short", true, fill.time, fill.id, margin > 0n);
        current.fills.push(fill);
        current.lastFill = lastId;
        opened(current);
        grow(current, abs(after), price, margin);
        current.fees += fee - closingFee;
      }
    }
    if (current !== null) {
      const live = liveOf(current);
      // A position opened after this trade proves it ended, by a fill the fills read has not caught up with.
      const newer = position?.trade ?? null;
      if (!told.has(id) && newer !== null && (current.opening === null || BigInt(newer.openedFillId) > BigInt(current.opening))) {
        current.status = "closed";
        current.closeLost = true;
        done.push({ open: false, last: lastId, trade: finish(current, undefined, set) });
      } else {
        done.push({ open: true, last: lastId, trade: finish(current, live, set) });
      }
    }
  }
  for (const position of positions ?? []) {
    const market = markets.find((listed) => listed.id === position.market);
    if (market === undefined || told.has(position.market)) continue;
    // A read from before the fills that closed it or opened a later trade, or, with no trade to name it, from before any
    // fill kept in its market.
    const named = position.trade;
    const closed = named === null ? byMarket.has(position.market) : ended.has(named.openedFillId) || BigInt(named.openedFillId) < (latest.get(position.market) ?? -1n);
    if (!closed) done.push({ open: true, last: -1n, trade: fromPosition(market, position) });
  }
  done.sort((a, b) => (a.open !== b.open ? (a.open ? -1 : 1) : a.last > b.last ? -1 : a.last < b.last ? 1 : 0));
  return { trades: done.map((entry) => entry.trade), unplaced };
}
