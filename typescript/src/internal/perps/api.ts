import { TransactionError } from "../chain/transaction-error.js";
import { toWireTransaction, type RuntimeTransaction } from "../chain/wire.js";
import { httpAnswer, REQUEST_TIMEOUT_MS, type HttpAnswer } from "../transport/http-answer.js";
import type { Fetch, ReadOptions, UpstreamOptions } from "../transport/http.js";
import { ReadError } from "../transport/read-error.js";
import { ACCOUNT_FILLS_MAX, CANDLES_LIMIT_MAX, FUNDING_LIMIT_MAX, FUNDING_PAYMENTS_MAX, MARKET_TRADES_LIMIT_MAX, MARKETS_MAX, OPEN_ORDERS_MAX, ORDER_EXITS_MAX, ORDER_FILLS_MAX, ORDER_HISTORY_MAX, QUOTE_LEVELS_MAX, WITHDRAW_TIMEOUT_MS, MAX_AGENTS } from "./constants.js";
import { malformed, perpsFailure, perpsStatusFailure, perpsWithdrawFailure } from "./errors.js";
import type { Signed, WireAdjustMargin, WireCancel, WireOrder, WireOrderWithExits, WireRfqRequest, WireSetLeverage } from "./message.js";
import { PERPS_TRADING_SPAN_BUCKETS } from "./trading-summary.js";
import type { PerpsCandleInterval, PerpsSide } from "./core-types.js";

// The perps engine's taker routes (`perps/crates/server/src/api.rs`) and the one parse of their bodies: `Info`
// (`perps/crates/client/src/api.rs:22-33`), `MarketView` and `AccountView` (`perps/crates/engine/src/view.rs`), `Rfq` and
// `OrderOutcome` (`perps/crates/engine/src/engine.rs:33-81`), `Fill` and `RestingOrder`
// (`perps/crates/engine/src/state.rs:276-361`), `Candle` (`perps/crates/client/src/api.rs:79-88`). Every integer is a JSON number, read exactly or refused; a refusal is
// `{ error, message }` under 422, 401, 400, 404 or 502 (`server/src/api.rs:49-68`).

const REASON_LIMIT = 240;
const HEX_64 = /^[0-9a-f]{64}$/;

export interface WireAgents {
  readonly account: string;
  readonly agents: readonly { readonly publicKey: string; readonly legacy: { readonly expiresAt: bigint; readonly expired: boolean } | null; readonly additional: { readonly expiresAt: bigint; readonly expired: boolean } | null; readonly authorized: boolean }[];
  readonly observation: { readonly before: bigint; readonly after: bigint; readonly atMs: bigint } | null;
  readonly checkedAtMs: bigint;
  readonly ready: boolean;
  readonly legacyObserved: boolean;
  readonly registry: "unobserved" | "absent" | "present";
  readonly conflictHeight: bigint | null;
}

export interface WireInfo {
  readonly exchange: string;
  readonly program: string;
  readonly mint: string;
  readonly operator: string;
  readonly collateralDecimals: number;
}

export interface WireLevel {
  readonly maxLots: bigint;
  readonly bid: bigint;
  readonly ask: bigint;
}

export interface WireMarket {
  readonly market: number;
  readonly symbol: string;
  readonly lotsPerUnit: bigint;
  readonly indexPrice: bigint;
  readonly markPrice: bigint;
  readonly markAtMs: number;
  readonly levels: readonly WireLevel[];
  readonly fundingRatePpmPerHour: bigint;
  readonly longLots: bigint;
  readonly shortLots: bigint;
  readonly initialMarginPpm: bigint;
  readonly maintenanceMarginPpm: bigint;
  readonly maxOrderLots: bigint;
  readonly maxPositionLots: bigint;
  /** Collateral atoms traded over the last 24 hours; `null` from an engine that does not state it, or has not counted a whole day. */
  readonly volume24h: bigint | null;
  /** The index over the last day; `null` from an engine that does not state it, or holds no candle a day back. */
  readonly day: WireDay | null;
  /** `null` from an engine that does not state them. */
  readonly takerFeePpm: bigint | null;
  readonly liquidationFeePpm: bigint | null;
  /** The share split the market closes for; `null` where none is declared, or from an engine before it stated one. */
  readonly split: WireSplit | null;
}

/** `split` (`perps/crates/engine/src/view.rs`, `SplitView`): when the market closes and reopens, and the ratio. */
export interface WireSplit {
  readonly closeAtMs: number;
  readonly reopenAtMs: number;
  readonly sharesAfter: bigint;
  readonly sharesBefore: bigint;
  readonly closed: boolean;
}

/** `open_24h`, `open_24h_at_ms`, `high_24h`, `low_24h` (`perps/crates/server/src/api.rs`, `MarketAnswer`): stated together or not at all. */
export interface WireDay {
  /** The open of the first minute candle at or after the minute a day before the engine's current one, in atoms per lot, and that candle's start. */
  readonly open: bigint;
  readonly openAtMs: number;
  /** The index's extremes from that minute through the forming one. */
  readonly high: bigint;
  readonly low: bigint;
}

export interface WirePosition {
  readonly market: number;
  /** Lots: positive long, negative short. */
  readonly size: bigint;
  readonly entryPrice: bigint;
  readonly markPrice: bigint;
  readonly unrealizedPnl: bigint;
  /** The part of `unrealizedPnl` settlements have paid already, an isolated position's into its `margin`; `null` from an engine that does not state it. */
  readonly settledPnl: bigint | null;
  /** Margined on its own `margin`, not on the account. */
  readonly isolated: boolean;
  /** What the position has set aside; zero for a cross position. */
  readonly margin: bigint;
  /** What can be taken out of `margin` now; zero for a cross position. */
  readonly removableMargin: bigint;
  /** Atoms per lot; `null` for a cross position, and for a long its margin covers at any price. */
  readonly liquidationPrice: bigint | null;
  /** What it made, paid and was paid since it was opened; `null` from an engine that does not state it, and for a position opened before the engine kept it. */
  readonly trade: WirePositionTrade | null;
}

export interface WirePositionTrade {
  readonly openedMs: number;
  /** The fill that opened it, which names its trade, and the latest fill that changed it. */
  readonly openedFillId: bigint;
  readonly lastFillId: bigint;
  readonly realizedPnl: bigint;
  readonly feesPaid: bigint;
  readonly fundingReceived: bigint;
}

export interface WireRestingOrder {
  readonly id: bigint;
  readonly market: number;
  readonly side: PerpsSide;
  readonly lots: bigint;
  readonly remaining: bigint;
  /** Zero means no limit. */
  readonly limitPrice: bigint;
  /** `null` for a limit order. */
  readonly triggerPrice: bigint | null;
  /** A trigger order fires once the mark is at or above its trigger, or at or below it; `null` for a limit order. */
  readonly triggerAbove: boolean | null;
  readonly reduceOnly: boolean;
  readonly triggered: boolean;
  readonly placedAtMs: number;
  readonly expiresAtMs: number;
  /** The reduce-only stops signed with the order, placed as it fills; empty from an engine before exits. */
  readonly exits: readonly WireExit[];
  /** For an exit the engine placed, the bracket it closes lots of with its sibling; `null` for any other order. */
  readonly bracket: bigint | null;
}

export interface WireExit {
  readonly triggerPrice: bigint;
  readonly triggerAbove: boolean;
}

export interface WireAccount {
  readonly equity: bigint;
  readonly initialMargin: bigint;
  readonly maintenanceMargin: bigint;
  readonly freeCollateral: bigint;
  readonly pending: bigint;
  readonly positions: readonly WirePosition[];
  readonly orders: readonly WireRestingOrder[];
  /** The leverage the account has set for its cross position, in hundredths, by market; none for a market it has set none for. */
  readonly leverage: readonly WireLeverage[];
}

export interface WireLeverage {
  readonly market: number;
  readonly hundredths: bigint;
}

export interface WireFill {
  readonly id: bigint;
  readonly timeMs: number;
  readonly market: number;
  /** Positive when the account buys. */
  readonly lots: bigint;
  readonly price: bigint;
  readonly kind: "maker" | "cross" | "liquidation";
  readonly orderId: bigint | null;
  readonly indexPrice: bigint;
  /** `Fill::isolated_margin` (`perps/crates/engine/src/state.rs`): collateral atoms the fill moved into an isolated position's bucket; zero for a cross position's. */
  readonly isolatedMargin: bigint;
  /** `FillOutcome`: what the fill did to the account's position; `null` on a fill from before the engine stated it. */
  readonly outcome: WireFillOutcome | null;
}

export interface WireFillOutcome {
  /** Lots before the fill: positive long. */
  readonly positionBefore: bigint;
  /** `null` from flat. */
  readonly entryPrice: bigint | null;
  readonly closedPnl: bigint;
  /** The taker fee, or a liquidation's fee. */
  readonly fee: bigint;
  /** Funding paid to the position before the fill since it was opened, up to the fill; negative when it paid. */
  readonly funding: bigint;
  /** The fill that opened the position before it; `null` from flat, and for a position opened before the engine kept it. */
  readonly openedFillId: bigint | null;
}

/** `OrderRecord` (`perps/crates/engine/src/history.rs`): an order as its account's history keeps it. */
/** One line of an account's funding log (`perps/crates/engine/src/state.rs` `FundingPayment`). */
export interface WireFundingPayment {
  readonly atMs: number;
  readonly market: number;
  readonly symbol: string;
  /** The lot `lots` is counted in, as the market is kept now. */
  readonly lotsPerUnit: bigint;
  /** The position it was paid on: positive long, negative short. */
  readonly lots: bigint;
  /** Atoms paid to the account; negative when the position paid. */
  readonly amount: bigint;
  /** What longs paid shorts, in parts per billion of a lot's value at the index. */
  readonly ratePpb: bigint;
}

/** `Period` (`perps/crates/server/src/account_stats.rs`): an account's fills over a period, amounts in collateral atoms. */
export interface WireTradingPeriod {
  readonly startMs: number;
  readonly fills: number;
  readonly unstated: number;
  readonly volume: bigint;
  readonly fees: bigint;
  readonly closedPnl: bigint;
  readonly funding: bigint;
}

/** `AccountStatsView` (`perps/crates/server/src/api.rs`). */
export interface WireAccountStats {
  readonly nowMs: number;
  readonly wholeSinceMs: number | null;
  /** Each oldest first, and bounded (`Trading`): `HOURS_KEPT`, `DAYS_KEPT` and `SPAN_BUCKETS` at most. */
  readonly hours: readonly WireTradingPeriod[];
  readonly days: readonly WireTradingPeriod[];
  /** `null` where `span` is empty. */
  readonly spanOriginMs: number | null;
  readonly spanWidthMs: number;
  readonly span: readonly WireTradingPeriod[];
}

export interface WireOrderRecord {
  readonly seq: bigint;
  /** `null` for an order that filled as it arrived. */
  readonly id: bigint | null;
  readonly market: number;
  readonly side: PerpsSide;
  readonly type: "market" | "rfq" | "limit" | "trigger";
  readonly lots: bigint;
  /** Zero means no limit. */
  readonly limitPrice: bigint;
  readonly triggerPrice: bigint | null;
  readonly triggerAbove: boolean | null;
  readonly reduceOnly: boolean;
  readonly placedAtMs: number;
  readonly closedAtMs: number | null;
  readonly filled: bigint;
  /** What the lots filled are worth in collateral atoms. */
  readonly value: bigint;
  /** Some lots filled before the history kept the order, so `value` leaves them out. */
  readonly valueMissing: boolean;
  readonly state: "open" | "triggered" | "filled" | "cancelled" | "expired" | "insufficient_margin" | "reduce_only" | "liquidated";
}

export interface WireRfq {
  readonly id: bigint;
  /** The owner's key the request was made for. */
  readonly account: string;
  readonly market: number;
  readonly lots: bigint;
  /** Both `null` until the maker has priced the request. */
  readonly bid: bigint | null;
  readonly ask: bigint | null;
  readonly priced: boolean;
  readonly expiresAtMs: number;
}

/** One candle of a market's index price, in atoms per lot. */
export interface WireCandle {
  /** The candle's start. */
  readonly timeMs: number;
  readonly open: bigint;
  readonly high: bigint;
  readonly low: bigint;
  readonly close: bigint;
  /** `v`, the collateral atoms traded in the candle; `null` where the engine states none. */
  readonly volume: bigint | null;
}

export interface WireFundingReading {
  /** When its five minutes start. */
  readonly timeMs: number;
  readonly ratePpmPerHour: bigint;
}

/** A trade as the engine states it to anyone: no account, and a cross once, on its taker's side. */
export interface WirePrint {
  readonly id: bigint;
  readonly market: number;
  readonly timeMs: number;
  readonly lots: bigint;
  readonly price: bigint;
  readonly side: "buy" | "sell";
}

/** A market's latest prints, newest first, and the lot their sizes and prices are in, read together. */
export interface WireTape {
  readonly lotsPerUnit: bigint;
  readonly prints: readonly WirePrint[];
}

/** `account`: the account after the order, read under the lock that took it (`perps/crates/server/src/api.rs`, `OrderAnswer`); `null` from an engine before it sent one. */
export type WireOrderOutcome = ({ readonly status: "filled"; readonly fills: readonly WireFill[] } | { readonly status: "resting"; readonly orderId: bigint }) & { readonly account: WireAccount | null };

/**
 * One action of `POST /v1/batch` (`perps/crates/engine/src/actions.rs` `TakerAction`): each signed as it would be alone,
 * or an unsigned check, refused `position_changed` or `market_changed`: that the account holds `lots` in `market`
 * (negative for a short), or that `market` is counted in `lots_per_unit` lots a unit with its mark strictly between the
 * bounds given.
 */
export type WireBatchAction =
  | { readonly order: Signed<WireOrder> }
  | { readonly order_with_exits: Signed<WireOrderWithExits> }
  | { readonly cancel: Signed<WireCancel> }
  | { readonly holds: { readonly market: number; readonly lots: number } }
  | { readonly market: { readonly market: number; readonly lots_per_unit: number; readonly mark_above: number | null; readonly mark_below: number | null } };

export interface WireBatch {
  /** In order; a refused action marked `stop_if_refused` leaves the rest untaken. */
  readonly actions: readonly { readonly action: WireBatchAction; readonly stop_if_refused: boolean }[];
}

/** What became of one action: an order's outcome, a cancel or a check taken, the engine's refusal as a 422 would carry it, or none behind a refusal that stopped the batch. */
export type WireBatchOutcome = { readonly kind: "order"; readonly outcome: WireOrderOutcome } | { readonly kind: "done" } | { readonly kind: "refused"; readonly error: ReadError } | { readonly kind: "skipped" };

export interface WireBatchAnswer {
  readonly outcomes: readonly WireBatchOutcome[];
  /** The account after the batch, read under its lock; `null` for one the engine does not hold. */
  readonly account: WireAccount | null;
}

export interface PerpsApi {
  info(options: ReadOptions): Promise<WireInfo>;
  markets(options: ReadOptions): Promise<readonly WireMarket[]>;
  /** Oldest first: the latest `limit`, the last still forming, or the latest `limit` that start before `beforeMs`. `limit` absent is the engine's 300. */
  candles(market: number, interval: PerpsCandleInterval, page: { readonly limit: number | undefined; readonly beforeMs: number | undefined }, options: ReadOptions): Promise<readonly WireCandle[]>;
  /** Oldest first: the latest `limit`, the last still open. `limit` absent is the engine's 288, a day. */
  funding(market: number, limit: number | undefined, options: ReadOptions): Promise<readonly WireFundingReading[]>;
  /** Newest first: the market's latest `limit` trades. `limit` absent is the engine's 50. */
  trades(market: number, limit: number | undefined, options: ReadOptions): Promise<WireTape>;
  /** The account reads take the owner's key, 64 hex characters, and no signature: anyone may read an account. */
  account(account: string, options: ReadOptions): Promise<WireAccount>;
  agents(account: string, options: ReadOptions): Promise<WireAgents>;
  /** Newest first. */
  fills(account: string, options: ReadOptions): Promise<readonly WireFill[]>;
  /** The last placed first. */
  orderHistory(account: string, options: ReadOptions): Promise<readonly WireOrderRecord[]>;
  /** Newest first. */
  fundingPayments(account: string, options: ReadOptions): Promise<readonly WireFundingPayment[]>;
  /** `account`: the owner's key, 64 hex characters. */
  accountStats(account: string, options: ReadOptions): Promise<WireAccountStats>;
  requestQuote(request: Signed<WireRfqRequest>, options: ReadOptions): Promise<WireRfq>;
  quote(id: bigint, options: ReadOptions): Promise<WireRfq>;
  order(order: Signed<WireOrder>, options: ReadOptions): Promise<WireOrderOutcome>;
  /** Each answers the account after it (`null` from an engine before it sent one). */
  cancel(cancel: Signed<WireCancel>, options: ReadOptions): Promise<WireAccount | null>;
  adjustMargin(adjust: Signed<WireAdjustMargin>, options: ReadOptions): Promise<WireAccount | null>;
  setLeverage(set: Signed<WireSetLeverage>, options: ReadOptions): Promise<WireAccount | null>;
  /** `POST /v1/batch`: one account's actions under one lock. */
  batch(batch: WireBatch, options: ReadOptions): Promise<WireBatchAnswer>;
  /** `POST v1/withdraw` with the owner-signed transaction; resolves with the txid once the chain has processed it, rejects with a `TransactionError` carrying `outcome` and `serverCode`. */
  withdraw(transaction: RuntimeTransaction): Promise<string>;
}

type Row = Record<string, unknown>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown, field: string): string | undefined {
  const found: unknown = isRow(value) ? value[field] : undefined;
  return typeof found === "string" && found.length > 0 ? found : undefined;
}

/** One route's body, read field by field: a shape it does not hold is `malformed-response` naming the field. */
function reader(route: string) {
  const bad = (field: string, expectation: string): ReadError => malformed(route, field, expectation);
  const row = (value: unknown, field: string): Row => {
    if (!isRow(value)) throw bad(field, "is not an object");
    return value;
  };
  /** `most` is the engine's own cap on the list: a longer one is no answer of its, and is refused before a row is read. */
  const rows = (value: unknown, field: string, most: number): readonly unknown[] => {
    if (!Array.isArray(value)) throw bad(field, "is not an array");
    if (value.length > most) throw bad(field, `holds more than ${String(most)} entries`);
    return value as readonly unknown[];
  };
  const int = (from: Row, field: string): bigint => {
    const value = from[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value)) throw bad(field, "is not a whole number a JSON number carries exactly");
    return BigInt(value);
  };
  const natural = (from: Row, field: string): bigint => {
    const value = int(from, field);
    if (value < 0n) throw bad(field, "is negative");
    return value;
  };
  const optional = (from: Row, field: string): bigint | null => (from[field] === null || from[field] === undefined ? null : natural(from, field));
  const optionalInt = (from: Row, field: string): bigint | null => (from[field] === null || from[field] === undefined ? null : int(from, field));
  const index = (from: Row, field: string): number => Number(natural(from, field));
  const market = (from: Row): number => {
    const value = index(from, "market");
    if (value >= MARKETS_MAX) throw bad("market", "is past the engine's last market");
    return value;
  };
  const text = (from: Row, field: string): string => {
    const value = from[field];
    if (typeof value !== "string" || value.length === 0) throw bad(field, "is not a string");
    return value;
  };
  const flag = (from: Row, field: string): boolean => {
    const value = from[field];
    if (typeof value !== "boolean") throw bad(field, "is not a boolean");
    return value;
  };
  const key = (from: Row, field: string): string => {
    const value = text(from, field);
    if (!HEX_64.test(value)) throw bad(field, "is not a 64-character hex key");
    return value;
  };
  const oneOf = <T extends string>(from: Row, field: string, values: readonly T[]): T => {
    const value = from[field];
    const found = values.find((candidate) => candidate === value);
    if (found === undefined) throw bad(field, `is none of ${values.join(", ")}`);
    return found;
  };
  return { bad, row, rows, int, natural, optional, optionalInt, index, market, text, flag, key, oneOf };
}

/** One market's prices on the engine's `prices` stream (`perps/crates/server/src/app.rs`, `MarketPrices`), per lot of `lotsPerUnit`. */
export interface WirePrice {
  readonly market: number;
  readonly lotsPerUnit: bigint;
  readonly indexPrice: bigint;
  readonly markPrice: bigint;
  readonly markAtMs: number;
  readonly fundingRatePpmPerHour: bigint;
}

export const PRICES_STREAM = "v1/ws prices";

/**
 * A message on the `prices` stream: its markets for `{"type":"prices"}`, and `null` for any other type, such as the
 * `error` that precedes a refusal's close frame. Anything else is `malformed-response`.
 */
export function parsePricesMessage(data: unknown): readonly WirePrice[] | null {
  const read = reader(PRICES_STREAM);
  const message = read.row(typeof data === "string" ? parseJson(data) : undefined, "message");
  if (message["type"] !== "prices") return null;
  return read.rows(message["markets"], "markets", MARKETS_MAX).map((raw) => {
    const market = read.row(raw, "markets[]");
    return {
      market: read.market(market),
      lotsPerUnit: read.natural(market, "lots_per_unit"),
      indexPrice: read.natural(market, "index_price"),
      markPrice: read.natural(market, "mark_price"),
      markAtMs: read.index(market, "mark_at_ms"),
      fundingRatePpmPerHour: read.int(market, "funding_rate_ppm_per_hour"),
    };
  });
}

function parseInfo(route: string, body: unknown): WireInfo {
  const read = reader(route);
  const info = read.row(body, "body");
  return { exchange: read.key(info, "exchange"), program: read.key(info, "program"), mint: read.key(info, "mint"), operator: read.key(info, "operator"), collateralDecimals: read.index(info, "collateral_decimals") };
}

function parseMarkets(route: string, body: unknown): readonly WireMarket[] {
  const read = reader(route);
  return read.rows(body, "body", MARKETS_MAX).map((raw) => {
    const market = read.row(raw, "market");
    return {
      market: read.market(market),
      symbol: read.text(market, "symbol"),
      lotsPerUnit: read.natural(market, "lots_per_unit"),
      indexPrice: read.natural(market, "index_price"),
      markPrice: read.natural(market, "mark_price"),
      markAtMs: read.index(market, "mark_at_ms"),
      levels: read.rows(market["levels"], "levels", QUOTE_LEVELS_MAX).map((rawLevel) => {
        const level = read.row(rawLevel, "levels[]");
        return { maxLots: read.natural(level, "max_lots"), bid: read.natural(level, "bid"), ask: read.natural(level, "ask") };
      }),
      fundingRatePpmPerHour: read.int(market, "funding_rate_ppm_per_hour"),
      longLots: read.natural(market, "long_lots"),
      shortLots: read.natural(market, "short_lots"),
      initialMarginPpm: read.natural(market, "initial_margin_ppm"),
      maintenanceMarginPpm: read.natural(market, "maintenance_margin_ppm"),
      maxOrderLots: read.natural(market, "max_order_lots"),
      maxPositionLots: read.natural(market, "max_position_lots"),
      volume24h: read.optional(market, "volume_24h"),
      day: parseDay(read, market),
      takerFeePpm: read.optional(market, "taker_fee_ppm"),
      liquidationFeePpm: read.optional(market, "liquidation_fee_ppm"),
      split: parseSplit(read, market),
    };
  });
}

function parseSplit(read: ReturnType<typeof reader>, market: Row): WireSplit | null {
  const raw = market["split"];
  if (raw === null || raw === undefined) return null;
  const split = read.row(raw, "split");
  const sharesAfter = read.natural(split, "shares_after");
  const sharesBefore = read.natural(split, "shares_before");
  if (sharesAfter === 0n || sharesBefore === 0n) throw read.bad("split", "states zero shares");
  return { closeAtMs: read.index(split, "close_at_ms"), reopenAtMs: read.index(split, "reopen_at_ms"), sharesAfter, sharesBefore, closed: read.flag(split, "closed") };
}

function parseDay(read: ReturnType<typeof reader>, market: Row): WireDay | null {
  const open = read.optional(market, "open_24h");
  const openAtMs = read.optional(market, "open_24h_at_ms");
  const high = read.optional(market, "high_24h");
  const low = read.optional(market, "low_24h");
  if (open === null && openAtMs === null && high === null && low === null) return null;
  if (open === null || openAtMs === null || high === null || low === null) throw read.bad("open_24h", "is not stated with open_24h_at_ms, high_24h and low_24h, all or none");
  return { open, openAtMs: Number(openAtMs), high, low };
}

function parseFunding(route: string, body: unknown): readonly WireFundingReading[] {
  const read = reader(route);
  return read.rows(body, "body", FUNDING_LIMIT_MAX).map((raw) => {
    const reading = read.row(raw, "funding[]");
    return { timeMs: read.index(reading, "t"), ratePpmPerHour: read.int(reading, "r") };
  });
}

function parseTrades(route: string, body: unknown): WireTape {
  const read = reader(route);
  const tape = read.row(body, "body");
  return {
    lotsPerUnit: read.natural(tape, "lots_per_unit"),
    prints: read.rows(tape["trades"], "trades", MARKET_TRADES_LIMIT_MAX).map((raw) => {
      const print = read.row(raw, "trades[]");
      return { id: read.natural(print, "id"), market: read.market(print), timeMs: read.index(print, "time_ms"), lots: read.natural(print, "lots"), price: read.natural(print, "price"), side: read.oneOf(print, "side", ["buy", "sell"] as const) };
    }),
  };
}

function parseCandles(route: string, body: unknown): readonly WireCandle[] {
  const read = reader(route);
  return read.rows(body, "body", CANDLES_LIMIT_MAX).map((raw) => {
    const candle = read.row(raw, "candles[]");
    return { timeMs: read.index(candle, "t"), open: read.natural(candle, "o"), high: read.natural(candle, "h"), low: read.natural(candle, "l"), close: read.natural(candle, "c"), volume: read.optional(candle, "v") };
  });
}

function parseRestingOrder(read: ReturnType<typeof reader>, raw: unknown): WireRestingOrder {
  const resting = read.row(raw, "orders[]");
  const order = read.row(resting["order"], "order");
  const kind = read.row(order["kind"], "kind");
  const type = read.oneOf(kind, "type", ["limit", "trigger"] as const);
  return {
    id: read.natural(resting, "id"),
    market: read.market(order),
    side: read.oneOf(order, "side", ["buy", "sell"] as const),
    lots: read.natural(order, "lots"),
    remaining: read.natural(resting, "remaining"),
    limitPrice: read.natural(order, "limit_price"),
    triggerPrice: type === "trigger" ? read.natural(kind, "trigger_price") : null,
    triggerAbove: type === "trigger" ? read.flag(kind, "above") : null,
    reduceOnly: read.flag(order, "reduce_only"),
    triggered: read.flag(resting, "triggered"),
    placedAtMs: read.index(resting, "placed_at_ms"),
    expiresAtMs: read.index(order, "expires_at_ms"),
    exits: resting["exits"] === undefined ? [] : read.rows(resting["exits"], "exits", ORDER_EXITS_MAX).map((raw) => parseExit(read, raw)),
    bracket: resting["bracket"] === undefined || resting["bracket"] === null ? null : read.natural(resting, "bracket"),
  };
}

function parseExit(read: ReturnType<typeof reader>, raw: unknown): WireExit {
  const exit = read.row(raw, "exits[]");
  const kind = read.row(exit["kind"], "kind");
  read.oneOf(kind, "type", ["trigger"] as const);
  return { triggerPrice: read.natural(kind, "trigger_price"), triggerAbove: read.flag(kind, "above") };
}

/** `AccountView.leverage`: a map from the market's index, a JSON object's key, to hundredths. An engine from before the field states none. */
function parseLeverage(read: ReturnType<typeof reader>, raw: unknown): readonly WireLeverage[] {
  if (raw === undefined || raw === null) return [];
  const byMarket = read.row(raw, "leverage");
  return Object.keys(byMarket).map((market) => {
    if (!/^(?:0|[1-9]\d{0,4})$/.test(market) || Number(market) > 0xffff) throw read.bad("leverage", "is keyed by something that is no market's index");
    const hundredths = byMarket[market];
    if (typeof hundredths !== "number" || !Number.isSafeInteger(hundredths) || hundredths <= 0) throw read.bad(`leverage.${market}`, "is not a leverage in whole hundredths");
    return { market: Number(market), hundredths: BigInt(hundredths) };
  });
}

function parseAccount(route: string, body: unknown): WireAccount {
  const read = reader(route);
  const account = read.row(body, "body");
  return {
    equity: read.int(account, "equity"),
    initialMargin: read.int(account, "initial_margin"),
    maintenanceMargin: read.int(account, "maintenance_margin"),
    freeCollateral: read.int(account, "free_collateral"),
    pending: read.int(account, "pending"),
    positions: read.rows(account["positions"], "positions", MARKETS_MAX).map((raw) => {
      const position = read.row(raw, "positions[]");
      return {
        market: read.market(position),
        size: read.int(position, "size"),
        entryPrice: read.natural(position, "entry_price"),
        markPrice: read.natural(position, "mark_price"),
        unrealizedPnl: read.int(position, "unrealized_pnl"),
        settledPnl: read.optionalInt(position, "settled_pnl"),
        isolated: read.flag(position, "isolated"),
        margin: read.int(position, "margin"),
        removableMargin: read.natural(position, "removable_margin"),
        liquidationPrice: read.optional(position, "liquidation_price"),
        trade: parsePositionTrade(read, position),
      };
    }),
    orders: read.rows(account["orders"], "orders", OPEN_ORDERS_MAX).map((raw) => parseRestingOrder(read, raw)),
    leverage: parseLeverage(read, account["leverage"]),
  };
}

/** An engine before the trade figures states none of the four; one that does states `opened_ms` zero for a position opened before it kept them. */
function parsePositionTrade(read: ReturnType<typeof reader>, position: Row): WirePositionTrade | null {
  if (position["opened_ms"] === undefined) return null;
  const openedMs = read.index(position, "opened_ms");
  const openedFillId = read.optional(position, "opened_fill_id");
  const lastFillId = read.optional(position, "last_fill_id");
  if (openedMs === 0 || openedFillId === null || lastFillId === null) return null;
  return { openedMs, openedFillId, lastFillId, realizedPnl: read.int(position, "realized_pnl"), feesPaid: read.int(position, "fees_paid"), fundingReceived: read.int(position, "funding_received") };
}

function parseFillOutcome(read: ReturnType<typeof reader>, raw: unknown): WireFillOutcome | null {
  if (raw === null || raw === undefined) return null;
  const outcome = read.row(raw, "outcome");
  return {
    positionBefore: read.int(outcome, "position_before"),
    entryPrice: read.optional(outcome, "entry_price"),
    closedPnl: read.int(outcome, "closed_pnl"),
    fee: read.natural(outcome, "fee"),
    funding: read.int(outcome, "funding"),
    openedFillId: read.optional(outcome, "opened_fill"),
  };
}

function parseFill(read: ReturnType<typeof reader>, raw: unknown): WireFill {
  const fill = read.row(raw, "fills[]");
  return {
    id: read.natural(fill, "id"),
    timeMs: read.index(fill, "time_ms"),
    market: read.market(fill),
    lots: read.int(fill, "lots"),
    price: read.natural(fill, "price"),
    kind: read.oneOf(fill, "kind", ["maker", "cross", "liquidation"] as const),
    orderId: read.optional(fill, "order_id"),
    indexPrice: read.natural(fill, "index_price"),
    // Absent from an engine before isolated positions, whose fills set none aside.
    isolatedMargin: read.optional(fill, "isolated_margin") ?? 0n,
    outcome: parseFillOutcome(read, fill["outcome"]),
  };
}

function parseOrderHistory(route: string, body: unknown): readonly WireOrderRecord[] {
  const read = reader(route);
  return read.rows(body, "body", ORDER_HISTORY_MAX).map((raw) => {
    const record = read.row(raw, "orders[]");
    const kind = read.row(record["kind"], "kind");
    const type = read.oneOf(kind, "type", ["market", "rfq", "limit", "trigger"] as const);
    const value = record["value"];
    if (typeof value !== "string" || !/^-?\d+$/.test(value)) throw read.bad("value", "is not a whole number as a string");
    return {
      seq: read.natural(record, "seq"),
      id: read.optional(record, "id"),
      market: read.market(record),
      side: read.oneOf(record, "side", ["buy", "sell"] as const),
      type,
      lots: read.natural(record, "lots"),
      limitPrice: read.natural(record, "limit_price"),
      triggerPrice: type === "trigger" ? read.natural(kind, "trigger_price") : null,
      triggerAbove: type === "trigger" ? read.flag(kind, "above") : null,
      reduceOnly: read.flag(record, "reduce_only"),
      placedAtMs: read.index(record, "placed_at_ms"),
      closedAtMs: record["closed_at_ms"] === null || record["closed_at_ms"] === undefined ? null : read.index(record, "closed_at_ms"),
      filled: read.natural(record, "filled"),
      value: BigInt(value),
      valueMissing: record["value_missing"] === undefined ? false : read.flag(record, "value_missing"),
      state: read.oneOf(record, "state", ["open", "triggered", "filled", "cancelled", "expired", "insufficient_margin", "reduce_only", "liquidated"] as const),
    };
  });
}

function parseFundingPayments(route: string, body: unknown): readonly WireFundingPayment[] {
  const read = reader(route);
  return read.rows(body, "body", FUNDING_PAYMENTS_MAX).map((raw) => {
    const line = read.row(raw, "payments[]");
    const lots = read.int(line, "lots");
    if (lots === 0n) throw read.bad("lots", "is zero: funding is paid on a position");
    return { atMs: read.index(line, "at_ms"), market: read.market(line), symbol: read.text(line, "symbol"), lotsPerUnit: read.natural(line, "lots_per_unit"), lots, amount: read.int(line, "amount"), ratePpb: read.int(line, "rate_ppb") };
  });
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** `account_stats.rs`: `HOURS_KEPT`, `DAYS_KEPT`; its `SPAN_BUCKETS` is `PERPS_TRADING_SPAN_BUCKETS`. */
const HOURS_KEPT = 172;
const I128_MAX = (1n << 127n) - 1n;
const I128_MIN = -(1n << 127n);
const DAYS_KEPT = 366;

function parseAccountStats(route: string, body: unknown): WireAccountStats {
  const read = reader(route);
  const root = read.row(body, "body");
  // `i128_str`: 39 digits at most, and a sign.
  const whole = (from: Row, field: string): bigint => {
    const value = from[field];
    if (typeof value !== "string" || value.length > 40 || !/^-?\d+$/.test(value)) throw read.bad(field, "is not a whole number as a string");
    const atoms = BigInt(value);
    if (atoms < I128_MIN || atoms > I128_MAX) throw read.bad(field, "is outside an i128");
    return atoms;
  };
  const periods = (field: string, most: number, placed: (startMs: number) => boolean): readonly WireTradingPeriod[] => {
    // The engine bounds each list, whatever the account's age.
    const rows = read.rows(root[field], field, most);
    let previous = -1;
    return rows.map((raw) => {
      const period = read.row(raw, `${field}[]`);
      const startMs = read.index(period, "start_ms");
      if (!placed(startMs)) throw read.bad("start_ms", `is not the start of a period of ${field}`);
      if (startMs <= previous) throw read.bad("start_ms", "is not after the period before it");
      previous = startMs;
      const fills = read.index(period, "fills");
      const unstated = read.index(period, "unstated");
      if (fills === 0 || unstated > fills) throw read.bad("fills", "is no count of fills a period the account traded in holds");
      const volume = whole(period, "volume");
      if (volume < 0n) throw read.bad("volume", "is negative");
      return { startMs, fills, unstated, volume, fees: whole(period, "fees"), closedPnl: whole(period, "closed_pnl"), funding: whole(period, "funding") };
    });
  };
  const nowMs = read.index(root, "now_ms");
  // Nullable fields the engine always serves: a rename fails here rather than reading as a whole record or no trading.
  for (const field of ["whole_since_ms", "span_origin_ms"]) if (!(field in root)) throw read.bad(field, "is absent");
  const wholeSince = read.optional(root, "whole_since_ms");
  if (wholeSince !== null && wholeSince > BigInt(nowMs)) throw read.bad("whole_since_ms", "is after now_ms");
  const spanWidthMs = read.index(root, "span_width_ms");
  const days = spanWidthMs / DAY_MS;
  if (!Number.isInteger(days) || days < 1 || (days & (days - 1)) !== 0) throw read.bad("span_width_ms", "is no day doubled a whole number of times");
  const origin = read.optional(root, "span_origin_ms");
  const spanOriginMs = origin === null ? null : Number(origin);
  if (spanOriginMs !== null && (spanOriginMs % spanWidthMs !== 0 || spanOriginMs > nowMs)) throw read.bad("span_origin_ms", "is not the start of a span bucket by now_ms");
  // Every bucket a multiple of the width from the epoch, the first at the origin and none further on than the engine keeps.
  const span = periods("span", PERPS_TRADING_SPAN_BUCKETS, (startMs) => spanOriginMs !== null && startMs >= spanOriginMs && startMs % spanWidthMs === 0 && (startMs - spanOriginMs) / spanWidthMs < PERPS_TRADING_SPAN_BUCKETS);
  if (spanOriginMs !== null && span[0]?.startMs !== spanOriginMs) throw read.bad("span_origin_ms", "is not the first bucket's start");
  // A window's periods start on its length, from the one holding now_ms back to the oldest it keeps.
  const within = (lengthMs: number, kept: number) => (startMs: number): boolean => {
    const current = nowMs - (nowMs % lengthMs);
    return startMs % lengthMs === 0 && startMs <= current && current - startMs < kept * lengthMs;
  };
  return {
    nowMs,
    wholeSinceMs: wholeSince === null ? null : Number(wholeSince),
    hours: periods("hours", HOURS_KEPT, within(HOUR_MS, HOURS_KEPT)),
    days: periods("days", DAYS_KEPT, within(DAY_MS, DAYS_KEPT)),
    spanOriginMs,
    spanWidthMs,
    span,
  };
}

function parseFills(route: string, body: unknown): readonly WireFill[] {
  const read = reader(route);
  return read.rows(body, "body", ACCOUNT_FILLS_MAX).map((raw) => parseFill(read, raw));
}

function parseRfq(route: string, body: unknown): WireRfq {
  const read = reader(route);
  const rfq = read.row(body, "body");
  const quote = { id: read.natural(rfq, "id"), account: read.key(rfq, "account"), market: read.market(rfq), lots: read.natural(rfq, "lots"), bid: read.optional(rfq, "bid"), ask: read.optional(rfq, "ask"), priced: read.flag(rfq, "priced"), expiresAtMs: read.index(rfq, "expires_at_ms") };
  if (quote.priced && (quote.bid === null || quote.ask === null)) throw read.bad("priced", "is set on a request that carries no price");
  return quote;
}

/** The account an answer carries beside what it answers: one it cannot be read as is dropped, never the answer with it. */
function optionalAccount(route: string, raw: unknown): WireAccount | null {
  if (raw === undefined || raw === null) return null;
  try {
    return parseAccount(route, raw);
  } catch {
    return null;
  }
}

function parseOutcome(route: string, body: unknown): WireOrderOutcome {
  const read = reader(route);
  const outcome = read.row(body, "body");
  const status = read.oneOf(outcome, "status", ["filled", "resting"] as const);
  const account = optionalAccount(route, outcome["account"]);
  if (status === "filled") return { status, fills: read.rows(outcome["fills"], "fills", ORDER_FILLS_MAX).map((raw) => parseFill(read, raw)), account };
  const orderId = read.optional(outcome, "order_id");
  if (orderId === null) throw read.bad("order_id", "is missing from a resting order");
  return { status, orderId, account };
}

/** A write's answer is the write taken: the account beside it is optional, and one the SDK cannot read is none. */
function parseAccountAfter(route: string, body: unknown): WireAccount | null {
  return typeof body === "object" && body !== null ? optionalAccount(route, (body as Record<string, unknown>)["account"]) : null;
}

/**
 * The batch's answer, held to the engine's (`perps/crates/server/src/api.rs` `BatchOutcome`): one outcome for each
 * action sent, in order, each exactly one of a skip (`{"skipped":true}`), a refusal (`{"error","message"}`), an order's
 * outcome for an order and `{}` for a cancel or a check; every one after a refusal of an action that stops the batch
 * skipped, and none before it. An answer that states anything else is no engine's, and says nothing of what was taken.
 */
function parseBatch(actions: WireBatch["actions"]): (route: string, body: unknown) => WireBatchAnswer {
  return (route, body) => {
    const read = reader(route);
    const answer = read.row(body, "body");
    const rows = read.rows(answer["outcomes"], "outcomes", actions.length);
    if (rows.length !== actions.length) throw read.bad("outcomes", `answers ${String(rows.length)} actions, not the ${String(actions.length)} sent`);
    let stopped = false;
    const outcomes = rows.map((raw, at): WireBatchOutcome => {
      const outcome = read.row(raw, "outcomes[]");
      const keys = Object.keys(outcome);
      const sent = actions[at];
      const ordered = sent !== undefined && ("order" in sent.action || "order_with_exits" in sent.action);
      let parsed: WireBatchOutcome;
      if ("skipped" in outcome) {
        if (outcome["skipped"] !== true || keys.length !== 1) throw read.bad("outcomes", "holds a skip with more than the skip");
        parsed = { kind: "skipped" };
      } else if ("error" in outcome) {
        const error = textOf(outcome, "error");
        const message = textOf(outcome, "message");
        if (error === undefined || message === undefined || keys.length !== 2) throw read.bad("outcomes", "holds a refusal that is not exactly its code and its message");
        parsed = { kind: "refused", error: perpsStatusFailure(route, 422, error, message) };
      } else if (ordered) {
        // `OrderOutcome`: a fill states no order and at least the taker's own fill, a resting order no fill.
        const status = outcome["status"];
        const fills = outcome["fills"];
        const consistent = keys.length === 3 && "order_id" in outcome && Array.isArray(fills) && (status === "filled" ? outcome["order_id"] === null && fills.length > 0 : status === "resting" && typeof outcome["order_id"] === "number" && fills.length === 0);
        if (!consistent) throw read.bad("outcomes", "holds an order's outcome that is not the engine's: a fill with an order, a resting order with fills, or another field");
        parsed = { kind: "order", outcome: parseOutcome(route, outcome) };
      } else {
        if (keys.length > 0) throw read.bad("outcomes", "answers a cancel or a check with more than {}");
        parsed = { kind: "done" };
      }
      if ((parsed.kind === "skipped") !== stopped) throw read.bad("outcomes", stopped ? "takes an action after a refusal that stops the batch" : "skips an action no refusal stopped");
      if (parsed.kind === "refused" && sent?.stop_if_refused === true) stopped = true;
      return parsed;
    });
    return { outcomes, account: parseAccountAfter(route, body) };
  };
}

function parseAgents(route: string, body: unknown): WireAgents {
  const read = reader(route);
  const row = read.row(body, "body");
  const integer = (from: Row, field: string, signed = false): bigint => {
    const text = read.text(from, field);
    if (text.length > 20 || !(signed ? /^(?:0|-?[1-9]\d*)$/ : /^(?:0|[1-9]\d*)$/).test(text)) throw read.bad(field, "is not canonical integer text");
    const value = BigInt(text);
    if (value < (signed ? -(1n << 63n) : 0n) || value > (signed ? (1n << 63n) - 1n : (1n << 64n) - 1n)) throw read.bad(field, "is out of range");
    return value;
  };
  const account = read.key(row, "account");
  const checkedAtMs = integer(row, "checked_at_ms");
  const ready = read.flag(row, "ready");
  const legacyObserved = read.flag(row, "legacy_observed");
  const registry = read.oneOf(row, "registry", ["unobserved", "absent", "present"]);
  const conflictHeight = row["conflict_height"] === null ? null : integer(row, "conflict_height");
  const observation = row["observation"] === null ? null : (() => {
    const observed = read.row(row["observation"], "observation");
    const before = integer(observed, "before");
    const after = integer(observed, "after");
    const atMs = integer(observed, "at_ms");
    if (before > after || atMs > checkedAtMs) throw read.bad("observation", "has inconsistent bounds");
    return { before, after, atMs };
  })();
  if (ready && (observation === null || !legacyObserved || registry === "unobserved" || conflictHeight !== null)) throw read.bad("ready", "has no complete confirmed observation");
  if ((observation === null) !== (registry === "unobserved")) throw read.bad("registry", "disagrees with the observation");
  const seen = new Set<string>();
  let legacyCount = 0;
  let additionalCount = 0;
  const source = (from: Row, field: string): { readonly expiresAt: bigint; readonly expired: boolean } | null => {
    if (from[field] === null) return null;
    const grant = read.row(from[field], field);
    const expiresAt = integer(grant, "expires_at", true);
    const expired = read.flag(grant, "expired");
    if (expired !== (expiresAt * 1000n <= checkedAtMs)) throw read.bad(field, "has inconsistent expiry");
    return { expiresAt, expired };
  };
  const agents = read.rows(row["agents"], "agents", MAX_AGENTS + 1).map((value) => {
    const agent = read.row(value, "agent");
    const publicKey = read.key(agent, "public_key");
    if (/^0+$/.test(publicKey) || seen.has(publicKey)) throw read.bad("public_key", "is zero or duplicated");
    seen.add(publicKey);
    const legacy = source(agent, "legacy");
    const additional = source(agent, "additional");
    const authorized = read.flag(agent, "authorized");
    if (legacy === null && additional === null) throw read.bad("agent", "has no grant source");
    if (legacy !== null) legacyCount += 1;
    if (additional !== null) additionalCount += 1;
    if (legacyCount > 1 || additionalCount > MAX_AGENTS) throw read.bad("agents", "exceeds the grant-source capacity");
    if (legacy !== null && !legacyObserved || additional !== null && registry !== "present") throw read.bad("agent", "has an unobserved source");
    const live = legacy !== null && !legacy.expired || ready && additional !== null && !additional.expired;
    if (authorized && publicKey !== account && (conflictHeight !== null || !live)) throw read.bad("authorized", "contradicts adoption or expiry state");
    return { publicKey, legacy, additional, authorized };
  });
  return { account, agents, observation, checkedAtMs, ready, legacyObserved, registry, conflictHeight };
}

export function createPerpsApi(fetch: Fetch, upstream: UpstreamOptions): PerpsApi {
  const base = upstream.baseUrl.replace(/\/+$/, "");

  function send(route: string, body: unknown, signal: ReadOptions["signal"], timeoutError: () => Error, timeoutMs?: number): Promise<HttpAnswer> {
    const request = body === undefined ? { method: "GET" as const, headers: { ...upstream.headers?.() } } : { method: "POST" as const, headers: { "Content-Type": "application/json", ...upstream.headers?.() }, body: JSON.stringify(body) };
    return httpAnswer(fetch, `${base}${route}`, request, timeoutError, signal, timeoutMs);
  }

  /** One exchange read as JSON; every failure is a `ReadError` for upstream `perps`. */
  async function exchange<T>(route: string, body: unknown, options: ReadOptions, parse: (route: string, body: unknown) => T): Promise<T> {
    let answer: HttpAnswer;
    try {
      answer = await send(route, body, options.signal, () => perpsFailure("unavailable", { reason: `${route} timed out after ${String(REQUEST_TIMEOUT_MS)}ms` }, `${route} timed out`));
    } catch (error) {
      if (error instanceof ReadError) throw error;
      const reason = (textOf(error, "message") ?? String(error)).slice(0, REASON_LIMIT);
      if (options.signal?.aborted === true || textOf(error, "name") === "AbortError") throw perpsFailure("aborted", { reason }, `${route} aborted`);
      throw perpsFailure("network", { reason }, `${route}: no response (${reason})`);
    }
    const parsed = parseJson(answer.body);
    if (answer.status < 200 || answer.status >= 300) throw perpsStatusFailure(route, answer.status, textOf(parsed, "error"), textOf(parsed, "message") ?? answer.body.trim(), textOf(parsed, "cause"));
    if (parsed === undefined) throw malformed(route, "body", "is not JSON");
    return parse(route, parsed);
  }

  return {
    info: (options) => exchange("/v1/info", undefined, options, parseInfo),
    markets: (options) => exchange("/v1/markets", undefined, options, parseMarkets),
    candles: (market, interval, { limit, beforeMs }, options) =>
      exchange(`/v1/candles?market=${String(market)}&interval=${interval}${limit === undefined ? "" : `&limit=${String(limit)}`}${beforeMs === undefined ? "" : `&before=${String(beforeMs)}`}`, undefined, options, parseCandles),
    account: (account, options) => exchange(`/v1/account?account=${account}`, undefined, options, parseAccount),
    agents: (account, options) => exchange(`/v1/agents?account=${account}`, undefined, options, parseAgents),
    fills: (account, options) => exchange(`/v1/fills?account=${account}`, undefined, options, parseFills),
    orderHistory: (account, options) => exchange(`/v1/orders/history?account=${account}`, undefined, options, parseOrderHistory),
    fundingPayments: (account, options) => exchange(`/v1/funding/payments?account=${account}`, undefined, options, parseFundingPayments),
    accountStats: (account, options) => exchange(`/v1/account/stats?account=${account}`, undefined, options, parseAccountStats),
    funding: (market, limit, options) => exchange(`/v1/funding?market=${String(market)}${limit === undefined ? "" : `&limit=${String(limit)}`}`, undefined, options, parseFunding),
    trades: (market, limit, options) => exchange(`/v1/trades?market=${String(market)}${limit === undefined ? "" : `&limit=${String(limit)}`}`, undefined, options, parseTrades),
    requestQuote: (request, options) => exchange("/v1/rfq", request, options, parseRfq),
    quote: (id, options) => exchange(`/v1/rfq/${id.toString()}`, undefined, options, parseRfq),
    order: (order, options) => exchange("/v1/orders", order, options, parseOutcome),
    cancel: (cancel, options) => exchange("/v1/orders/cancel", cancel, options, parseAccountAfter),
    adjustMargin: (adjust, options) => exchange("/v1/margin", adjust, options, parseAccountAfter),
    setLeverage: (set, options) => exchange("/v1/leverage", set, options, parseAccountAfter),
    batch: (batch, options) => exchange("/v1/batch", batch, options, parseBatch(batch.actions)),

    async withdraw(transaction) {
      let answer: HttpAnswer;
      try {
        answer = await send("/v1/withdraw", { transaction: toWireTransaction(transaction) }, undefined, () => perpsWithdrawFailure(null, undefined, `timed out after ${String(WITHDRAW_TIMEOUT_MS)}ms`), WITHDRAW_TIMEOUT_MS);
      } catch (error) {
        if (error instanceof TransactionError) throw error;
        throw perpsWithdrawFailure(null, undefined, `no response (${(textOf(error, "message") ?? String(error)).slice(0, REASON_LIMIT)})`);
      }
      const body = parseJson(answer.body);
      if (answer.status < 200 || answer.status >= 300) {
        const said = (textOf(body, "message") ?? "").slice(0, REASON_LIMIT);
        throw perpsWithdrawFailure(answer.status, textOf(body, "error"), `HTTP ${String(answer.status)}${said.length === 0 ? "" : `: ${said}`}`);
      }
      const txid = textOf(body, "txid");
      if (txid === undefined || !HEX_64.test(txid)) throw perpsWithdrawFailure(null, undefined, "the response carries no transaction id");
      return txid;
    },
  };
}
