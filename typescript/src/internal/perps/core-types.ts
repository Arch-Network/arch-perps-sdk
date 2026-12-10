import type { TransactionPhase } from "../chain/runner.js";
import type { TransactionSigner } from "../chain/signing.js";
import type { Asset } from "../domain/asset.js";
import type { ReadOptions } from "../transport/http.js";
import type { ReadError, ReadErrorDetail, ReadErrorKind } from "../transport/read-error.js";

// The JSON-safe contract the web holds (ARCHITECTURE.md 6.2). Sizes are in units of the underlying, prices in the
// collateral per unit, money in the collateral: canonical decimal strings, never lots, atoms or parts per million.
// Timestamps are ISO, keys 64 hex characters, and an order's or a quote's id the engine's own number as its digits.

/**
 * A key that signs orders, quote requests, cancels and reads for an account, registered on chain by its owner. It
 * cannot withdraw. The app keeps it: the SDK persists nothing.
 */
export interface PerpsAgent {
  /** 64 hex characters. */
  readonly secretKey: string;
  /** The x-only key the owner registers, 64 hex characters. */
  readonly publicKey: string;
}

/** An agent handed back to sign with. */
export interface PerpsAgentKey {
  readonly secretKey: string;
}

export type PerpsSide = "buy" | "sell";

/**
 * What stands behind a position. `cross`: the whole account, its balance and what its other cross positions have made.
 * `isolated`: a margin of its own, set aside out of the account's free collateral, which is all the position can lose;
 * an order states it as a `leverage`, and sets aside its value at the mark over that leverage and what a fill at its
 * worst price gives up against the mark (`perpsIsolatedMargin`).
 */
export type PerpsMargin = { readonly mode: "cross" } | { readonly mode: "isolated"; readonly leverage: string };

export interface PerpsMarket {
  /** The market's index, which every request names it by. */
  readonly id: number;
  readonly symbol: string;
  /** The underlying: the symbol without its `-PERP` suffix. */
  readonly baseSymbol: string;
  /** The token margin, prices and PnL are counted in. */
  readonly collateral: Asset;
  /** The outside price positions are valued and liquidated at. */
  readonly indexPrice: string;
  readonly markPrice: string;
  /** When the mark was last set. */
  readonly markAt: string;
  /** The engine's price for $1,000 of the market; both `null` while it prices none. A size's own price is the maker curve's (`makerQuotes`). */
  readonly bid: string | null;
  readonly ask: string | null;
  /** What longs pay shorts each hour, in percent of notional; negative when shorts pay. */
  readonly fundingRatePercentPerHour: string;
  /** The hourly rate over eight hours, and over a year of 365 days: multiplied out, never compounded. */
  readonly fundingRatePercentPer8Hours: string;
  readonly fundingRatePercentPerYear: string;
  readonly initialMarginPercent: string;
  readonly maintenanceMarginPercent: string;
  /** One over the initial margin rate, rounded down to two places. */
  readonly maxLeverage: string;
  /** What takers hold on each side, in units. */
  readonly longOpenInterest: string;
  readonly shortOpenInterest: string;
  /** Both sides together at the index price, in the collateral. */
  readonly openInterestValue: string;
  /**
   * The value traded over the last 24 hours, in the collateral, a trade between two takers counted once. `null` where
   * the engine does not state it: one that predates the figure, or has not counted a whole day of fills yet.
   */
  readonly volume24h: string | null;
  /**
   * The index against where it stood a day ago, as `sdk.perps.dayChange` states it, from the price the engine serves
   * beside the market: the open of the first minute candle at or after the minute a day before the engine's current
   * one. `null` without an index, from an engine that does not state the price or holds no candle a day back (one that
   * predates it, or whose minute candles do not reach back a day), and once the index is more than a quarter of an hour
   * behind the SDK's clock, a feed that has stopped.
   */
  readonly change24h: PerpsDayChange | null;
  /**
   * The index's highest and lowest from that minute through the forming one, in the collateral per unit, on the shares
   * of today across a split as the candles are; `null` where the engine does not state them, as for `change24h`, but not
   * for a stopped feed: they are the last day the engine holds candles for.
   */
  readonly high24h: string | null;
  readonly low24h: string | null;
  /**
   * What a taker fill pays on its notional, and what a liquidation pays on what it closes, in percent; `null` from an
   * engine that does not state them.
   */
  readonly takerFeePercent: string | null;
  readonly liquidationFeePercent: string | null;
  readonly maxOrderSize: string;
  readonly maxPositionSize: string;
  /** The smallest size and the step every size is a multiple of. */
  readonly lotSize: string;
  /**
   * A share split of the underlying the market closes for, from when the engine declares it until the market reopens
   * after it; `null` otherwise, and from an engine before it stated one.
   */
  readonly split: PerpsSplit | null;
}

/** What traded across every market over the engine's last 24 hours, in the collateral (`sdk.perps.dayVolume`). */
export interface PerpsDayVolume {
  readonly collateral: Asset;
  /** Every counted market's `volume24h` summed; `null` while the engine has counted none, as in the day after it starts. */
  readonly total: string | null;
  /** The markets that traded, the most first, ties by `id`. */
  readonly markets: readonly PerpsMarketVolume[];
  /** Markets whose day the engine has not counted, so not in `total`: every one in the day after it starts, and one it listed since. */
  readonly uncounted: number;
  /** When the list was read, on the SDK's clock: the day ends here. */
  readonly observedAt: string;
}

export interface PerpsMarketVolume {
  readonly id: number;
  readonly symbol: string;
  readonly volume: string;
}

/**
 * A share split a market closes for. From `closesAt` the market takes no order or request for quote, refused
 * `market_closed`, and its price is not moved; its positions and resting orders are held through it at the mark, the
 * last price on the old shares. The first price on the new shares from `reopensAt` reopens it on them: `lotSize` moves
 * by the split (a lot of 0.001 old shares is 0.008 new ones at an 8-for-1), and every size and price in the market is
 * read in the new shares, so a position is more shares at a lower price each and is worth what it was. Reading the
 * markets again is what sees it.
 */
export interface PerpsSplit {
  readonly closesAt: string;
  readonly reopensAt: string;
  /** `sharesAfter` new shares for every `sharesBefore`: 8 and 1 for an 8-for-1 split, 1 and 10 for a 1-for-10 reverse one. */
  readonly sharesAfter: string;
  readonly sharesBefore: string;
  /** Closed now, on the engine's clock. */
  readonly closed: boolean;
}

/** The time one candle covers. */
export type PerpsCandleInterval = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";

export interface PerpsCandlesRequest {
  /** The market's `id`. */
  readonly market: number;
  readonly interval: PerpsCandleInterval;
  /** How many candles, the latest that fit, 1 to 1000; 300 when absent. */
  readonly limit?: number;
  /** Only candles that start before this instant (RFC 3339): the `time` of the oldest candle held asks for the page behind it. The latest candles when absent. */
  readonly before?: string;
}

/**
 * One candle of a market's index price, the price positions are valued at, with what traded on the exchange in it.
 * Across a share split the engine declares, a candle before it is stated on the shares of today, not at the price
 * positions were valued at then; what traded in it is a value, and is as it was.
 */
export interface PerpsCandle {
  /** The candle's start, on the interval's UTC grid. */
  readonly time: string;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  /**
   * The value traded on the exchange in the candle, in the collateral, a trade between two accounts counted once, as
   * `PerpsMarket.volume24h` counts it; `"0"` where nothing traded. `null` where the engine holds no whole count of the
   * candle's fills (a candle from before the fills it read at its last start, or older than it keeps a count for), where
   * the candle traded more than the engine's route can state exactly, and from an engine that predates the count.
   */
  readonly volume: string | null;
}

export interface PerpsDayChangeRequest {
  /** The market's `id`. */
  readonly market: number;
}

/**
 * One market's prices as the engine's `prices` stream states them, a tick at a time: the figures of `PerpsMarket` that
 * move with the index, in its units. `lotSize` is the lot they were stated in, which `sdk.perps.withPrices` matches
 * against the market's before it takes them.
 */
export interface PerpsMarketPrices {
  readonly market: number;
  readonly lotSize: string;
  readonly indexPrice: string;
  readonly markPrice: string;
  readonly markAt: string;
  readonly fundingRatePercentPerHour: string;
  readonly fundingRatePercentPer8Hours: string;
  readonly fundingRatePercentPerYear: string;
}

/** The latest streamed prices of each market, by its `id` as digits (`mergePerpsPrices`). */
export type PerpsPrices = Readonly<Record<string, PerpsMarketPrices>>;

/**
 * Why a price stream ended. `refused`: the engine closed it with 1008, as one that has no `prices` subscription does.
 * `stopping`: the engine is restarting (1012). `malformed`: a message the SDK could not read, after which it closed the
 * socket. `dropped`: anything else, the connection lost with no close frame (1006) and the engine's 1013 among it, which
 * it sends a stream it had no place for (`busy`) or one that fell behind (`lagged`): open another. A stream the app
 * closed reports nothing.
 */
export type PerpsPriceStreamEnd = { readonly kind: "refused" | "stopping" | "malformed" | "dropped"; readonly code: number; readonly reason: string };

export interface PerpsPriceStreamEvents {
  /** Every listed market the engine has marked, first, and then each tick's. */
  readonly onPrices: (prices: readonly PerpsMarketPrices[]) => void;
  /** Once, unless the app closed it first. Whether and when to open another is the app's (ARCHITECTURE.md 5.5). */
  readonly onEnd: (end: PerpsPriceStreamEnd) => void;
}

export interface PerpsPriceStream {
  /** Ends the stream; `onEnd` is not called. */
  close(): void;
}

/** One selected market's read-only quote display. Model prices are indicative at a specific size. */
export interface PerpsMakerQuotes {
  readonly market: number;
  readonly asOfMs: number;
  readonly validForMs: number;
  readonly lotSize: string | null;
  readonly maxSize: string | null;
  readonly model: {
    readonly mid: number;
    readonly buyBps: number;
    readonly sellBps: number;
    readonly bpsPer100k: number;
    readonly impactK: number;
  } | null;
}

export interface PerpsMakerQuoteStreamEvents {
  readonly onQuotes: (quotes: PerpsMakerQuotes) => void;
  readonly onEnd: (end: PerpsPriceStreamEnd) => void;
}

/** A market's index price against where it stood a day before (`sdk.perps.dayChange`, `PerpsMarket.change24h`). */
export interface PerpsDayChange {
  /**
   * The start of the candle the change is measured from. For `dayChange` the quarter-hour candle a day before the one
   * the index's time falls in; for `change24h` the first minute candle at or after the minute a day before the engine's.
   */
  readonly from: string;
  /** The index a day ago: that quarter-hour candle's close, or that minute candle's open, on the shares of today across a split. */
  readonly price: string;
  /** The index less that price, in the collateral per unit, signed. */
  readonly move: string;
  /** Signed percent of that price, two places, half-up. */
  readonly percent: string;
}

export interface PerpsFundingHistoryRequest {
  /** The market's `id`. */
  readonly market: number;
  /** How many readings, the latest, 1 to 8640; 288, a day of them, when absent. */
  readonly limit?: number;
}

/** A market's funding rate over five minutes: the rate the engine held at their end, what longs pay shorts, negative when shorts pay. */
export interface PerpsFundingRate {
  /** When the five minutes start. */
  readonly time: string;
  readonly percentPerHour: string;
  /** The hourly rate over eight hours, and over a year of 365 days: multiplied out, never compounded. */
  readonly percentPer8Hours: string;
  readonly percentPerYear: string;
}

/**
 * Funding paid to a position, or by it. The engine charges funding on the hour: what accrued in a market over the
 * hour, at the rate it held from moment to moment, is paid at once by every position open in it as the hour turns, so
 * one opened and closed inside an hour has no line. What a position was owed from before the engine charged funding
 * hourly was paid when the engine began to, and is no line.
 */
export interface PerpsFundingPayment {
  /** The turn of the hour it fell due at; where the engine was down as hours turned, the first of them, which is when what had accrued was owed. */
  readonly time: string;
  /** The market's `id`; one the engine has retired since is no longer among `markets`. */
  readonly market: number;
  readonly symbol: string;
  /** The position it was paid on, as it stood then, its size in the shares of now across a split. */
  readonly side: "long" | "short";
  readonly size: string;
  /** In the collateral, signed: negative when the position paid. */
  readonly payment: string;
  /** What longs paid shorts over the time it covers, in percent of the position's value at the index then, to seven places: positive when longs paid. */
  readonly ratePercent: string;
}

/** A period the account traded in, as the engine tallies its fills; every amount in the collateral. */
export interface PerpsTradingPeriod {
  /** The period's start. */
  readonly start: string;
  readonly fills: number;
  /**
   * Fills whose P&L the engine did not state whole: one from before it stated what a fill did, counted in `fills`,
   * `volume` and `fees` alone, and one that closed a position opened before it kept a position's funding, whose closed
   * P&L is counted and its funding is not.
   */
  readonly unstatedFills: number;
  /** The value the account traded: each fill's size at its price. */
  readonly volume: string;
  /** Taker, liquidation and builder fees charged. */
  readonly fees: string;
  /** What the lots closed made against their entry, before fees and funding; negative for a loss. */
  readonly closedPnl: string;
  /** Funding paid to the positions the period's fills closed or turned around, over the whole time each was open; negative when they paid. */
  readonly funding: string;
}

/**
 * What the account has traded since its first fill, bounded whatever its age: the last week by the hour, the last year
 * and a day by the day, and its whole trading in at most `PERPS_TRADING_SPAN_BUCKETS` buckets. Each list is oldest
 * first and leaves out a period without a fill.
 */
export interface PerpsTradingHistory {
  /** The collateral every amount is in. */
  readonly currency: Asset;
  /** When the engine answered: the last period of each list may still be trading. */
  readonly readAt: string;
  /**
   * From when the engine's record holds every fill; `null` where it holds them all. A record begun after the engine's
   * journal was trimmed, or one that lost a fill, leaves the periods before it short.
   */
  readonly wholeSince: string | null;
  /** The hours of the 172 back from `readAt`'s. */
  readonly hours: readonly PerpsTradingPeriod[];
  /** The days of the 366 back from `readAt`'s, aligned in UTC. */
  readonly days: readonly PerpsTradingPeriod[];
  /**
   * Every fill counted, in buckets of `bucketMs`, each starting a multiple of it from the epoch, so in UTC; `from` is the
   * first's start, and the last is fewer than `PERPS_TRADING_SPAN_BUCKETS` buckets on from it. A bucket is a day until the
   * account has traded longer than that many, then twice as long each time it outgrows them. `from` is `null` for an
   * account that never traded.
   */
  readonly span: { readonly from: string | null; readonly bucketMs: number; readonly buckets: readonly PerpsTradingPeriod[] };
}

export interface PerpsMarketTradesRequest {
  /** The market's `id`. */
  readonly market: number;
  /** How many trades, the latest, 1 to 200; 50 when absent. */
  readonly limit?: number;
}

/** A trade in a market as anyone may read it: what changed hands and at what price, and not whose it was. */
export interface PerpsMarketTrade {
  /** Unique among the market's trades, and greater for a later one. */
  readonly id: string;
  readonly time: string;
  /** The side its taker took against the maker; for a liquidation, the side that closed the position. */
  readonly side: PerpsSide;
  readonly size: string;
  readonly price: string;
  /** The size at the trade's price, in the collateral. */
  readonly notional: string;
  /** How long before the read the trade was, in milliseconds on the SDK's clock; 0 for one timed past it. */
  readonly ageMs: number;
}

export interface PerpsAccountRequest {
  /** The owner's wallet identity: 64 hex characters or base58. */
  readonly address: string;
}

/** An owner's collateral account as the chain holds it: its equity as of the last settlement batch. */
export interface PerpsAccount {
  /** The owner's key, 64 hex characters. */
  readonly owner: string;
  /** The collateral account's address, 64 hex characters. */
  readonly address: string;
  readonly exists: boolean;
  /** Collateral in the vault that belongs to the account; `"0"` where it does not exist. */
  readonly balance: string;
  /** The key registered to sign for the account, or `null`; `expired` is read on the SDK's clock. */
  readonly agent: { readonly publicKey: string; readonly expiresAt: string; readonly expired: boolean } | null;
  /** The owner's exit request, or `null`; `ready` once its delay has passed on the SDK's clock. */
  readonly pendingExit: { readonly amount: string; readonly readyAt: string; readonly ready: boolean } | null;
}

export interface PerpsPosition {
  readonly market: number;
  readonly symbol: string;
  /** The underlying, as `PerpsMarket.baseSymbol` states it. */
  readonly baseSymbol: string;
  readonly side: "long" | "short";
  readonly size: string;
  /** The average price the position was opened at. */
  readonly entryPrice: string;
  readonly markPrice: string;
  /** Profit since the position was opened, at the mark, before funding; negative for a loss. It is paid into the balance as it accrues, at every settlement. */
  readonly unrealizedPnl: string;
  /**
   * `unrealizedPnl` over the margin behind the position, as a percent to two places, half-up: `"24"` is 24%, negative
   * for a loss. A cross position sets nothing aside, so its margin is what its cost (`size` at `entryPrice`) needed to
   * open at the leverage the account has set for the market now (`PerpsTradingAccount.leverage`, the market's largest
   * with none set): the figure moves when that leverage is changed. An isolated position's is its `margin` before its
   * own profit, which settlement pays into it: what its orders set aside, what the owner added or took out since, and
   * the funding paid on it, never counted as less than its cost needs to open at the market's largest leverage, so
   * profit taken out of the margin cannot make the return read past what that leverage would. `null` for an isolated
   * position on an engine that does not state how much of the profit is settled.
   */
  readonly returnOnMarginPercent: string | null;
  /** The margin `returnOnMarginPercent` is over, in the collateral; `null` where the engine states too little to count it. */
  readonly marginBehind: string | null;
  /** The size at the mark. */
  readonly notional: string;
  /** A market holds one mode while its position is open. */
  readonly marginMode: "cross" | "isolated";
  /** What an isolated position has set aside, with the funding and settled profit or loss paid into it since; `"0"` for a cross position. */
  readonly margin: string;
  /** An isolated position's notional over its margin, to two places; `null` for a cross position, or a margin that is not positive. */
  readonly leverage: string | null;
  /**
   * The mark at which an isolated position is liquidated: where its margin plus what it has made is its maintenance
   * margin. `null` for a cross position, whose liquidation depends on the whole account (`perpsCrossLiquidationPrice`
   * estimates it), and for a long its margin covers at any price.
   */
  readonly liquidationPrice: string | null;
  /** What `adjustMargin` can take out of an isolated position's margin now: down to its initial margin at the mark, and no more than the margin holds; `"0"` for a cross position. */
  readonly removableMargin: string;
  /** What it has made, paid and been paid since it was opened; `null` where the engine does not state it, and for a position opened before the engine kept it. */
  readonly trade: PerpsPositionTrade | null;
}

/** A position since it was opened, from flat or by turning around: the trade it is. */
export interface PerpsPositionTrade {
  readonly openedAt: string;
  /** The fill that opened it, which names its trade (`PerpsFillOutcome.openedFillId`), and the latest fill that changed it. */
  readonly openedFillId: string;
  readonly lastFillId: string;
  /** What the lots closed since made against their entry, before fees and funding; negative for a loss. */
  readonly realizedPnl: string;
  /** The taker and builder fees its fills paid; of the fill that turned it around, the share of the lots that opened it. */
  readonly feesPaid: string;
  /** Funding paid to it since it was opened, charged on the hour; negative when it paid. What has accrued since the hour last turned is in neither this nor the balance until the next turn. */
  readonly fundingReceived: string;
}

export interface PerpsOpenOrder {
  readonly id: string;
  readonly market: number;
  readonly symbol: string;
  readonly side: PerpsSide;
  readonly type: "limit" | "stop";
  readonly size: string;
  readonly remaining: string;
  /** The worst price accepted; `null` for a stop that fills at the market. */
  readonly limitPrice: string | null;
  /** A stop's trigger; `null` for a limit order. */
  readonly triggerPrice: string | null;
  /** A stop fires once the mark is at or `above` its trigger, or at or `below` it; `null` for a limit order. */
  readonly triggerDirection: "above" | "below" | null;
  readonly reduceOnly: boolean;
  /** A stop whose trigger has been hit. */
  readonly triggered: boolean;
  readonly placedAt: string;
  readonly expiresAt: string;
  /**
   * The triggers of the take-profit and the stop-loss signed with the order (`PerpsOrderRequest.takeProfitPrice`), which
   * the engine places as it fills, for the size each fill takes; `null` for one it carries none of. Once placed, each is
   * an open order of its own, a reduce-only stop that `perpsTpSlOrders` reads.
   */
  readonly takeProfit: string | null;
  readonly stopLoss: string | null;
  /**
   * A take-profit or stop-loss the engine placed for an order it was signed with: with its sibling it closes the lots
   * that order opened, so the one that fills takes those lots off the other. A move would replace it with a stop outside
   * that pair, so `perpsTpSlMovable` refuses it.
   */
  readonly bracketed: boolean;
}

/** The engine's view of an account, which runs ahead of the chain between settlement batches. */
export interface PerpsTradingAccount {
  /** The settled balance plus what every position, cross or isolated, has earned or lost since. */
  readonly equity: string;
  /** What can be withdrawn, put behind a new position or set aside for an isolated one: the equity outside every isolated position, less the cross positions' initial margin. */
  readonly freeCollateral: string;
  /** What the cross positions need to open, each at the `leverage` set for its market, and to stay open; an isolated position is held to its own `margin`. */
  readonly initialMargin: string;
  readonly maintenanceMargin: string;
  /** What the isolated positions have set aside between them: the sum of their `margin`. */
  readonly isolatedMargin: string;
  /** The sum of the positions' `unrealizedPnl`: profit since they were opened, at the mark, before funding; negative for a loss. */
  readonly unrealizedPnl: string;
  /**
   * `maintenanceMargin` in percent of what backs the cross positions (`freeCollateral` plus `initialMargin`: the equity
   * outside every isolated position, less what an exit holds), to two places, rounded up. The engine closes a cross
   * position once it passes 100. `"0"` with no cross position; `null` where nothing backs the ones held.
   */
  readonly marginRatio: string | null;
  /** Earned or owed since the last settlement and not yet on chain; negative when owed. */
  readonly unsettled: string;
  readonly positions: readonly PerpsPosition[];
  readonly orders: readonly PerpsOpenOrder[];
  /**
   * The leverage the account has set for its cross position, by the market's `id`: `"5"` is 5x. A market with no entry
   * has none set and is at the market's `maxLeverage`. It is what a cross position is opened and grown at, one part in
   * that many of its value (`perpsInitialMargin`, `perpsMaxSize`), and `initialMargin` and `freeCollateral` count the
   * open positions at it; an isolated position keeps the leverage of the orders that built it.
   */
  readonly leverage: Readonly<Record<number, string>>;
}

export interface PerpsPortfolio {
  /**
   * The chain's view, as `account` reads it. `null` where the validator did not answer and the engine did: the engine's
   * view below still stands, and the settled balance, the agent and a pending exit are not stated.
   */
  readonly account: PerpsAccount | null;
  /**
   * Whether the agent given is the one the chain holds for the account, unexpired on the SDK's clock; `false` with no
   * agent, `null` where `account` is.
   */
  readonly agentAuthorized: boolean | null;
  /**
   * `null` without an authorized agent, and while the engine has not yet read from the chain the account or the agent's
   * registration, which it follows a moment behind.
   */
  readonly trading: PerpsTradingAccount | null;
  /**
   * `true` where `trading` is `null` because the engine holds as many accounts as it takes and this one is not among
   * them (its `unknown_account` names `accounts_full` as the cause): it cannot trade until the exchange takes accounts
   * again, and its balance on chain stands. Absent otherwise, an engine that names no cause included.
   */
  readonly full?: true;
}
export type PerpsFundRequest = PerpsWalletFundRequest;

export type PerpsFundSourcesRequest = PerpsAccountRequest;

export type PerpsFundSources = PerpsWalletFundSources;


declare const preparedPerpsFund: unique symbol;

/** Opaque, JSON-safe; produced by `previewFund`, read by `fund`. */
export interface PreparedPerpsFund {
  readonly [preparedPerpsFund]: true;
}
export type PerpsFundPreview = PerpsWalletFundPreview;


export interface PerpsExecuteOptions {
  readonly onPhase?: (phase: TransactionPhase) => void;
}

export interface PerpsResult {
  readonly txid: string;
}

export interface PerpsFundResult extends PerpsResult {
  readonly createdAccount: boolean;
  readonly setAgent: boolean;
}

export interface PerpsEnableTradingRequest {
  readonly address: string;
  readonly agentPublicKey: string;
}

/**
 * A key that signs for the account on the engine, approved by the owner's wallet signature and held by the engine, not
 * the chain: it signs everything the browser's agent signs (orders, cancels, quote requests, margin, leverage, reads)
 * and cannot withdraw. `expired` is the engine's reading at `PerpsApiKeys.checkedAt`.
 */
export interface PerpsApiKey {
  /** 64 hex characters. */
  readonly publicKey: string;
  /** ISO time the key stops signing; `null` for a key that signs until it is revoked. */
  readonly validUntil: string | null;
  /** ISO time the engine took its latest approval, the first or a renewal. */
  readonly approvedAt: string;
  readonly expired: boolean;
}

/** The account's API keys as the engine holds them, and the browser's trading key, which the chain holds and this does not manage. */
export interface PerpsApiKeys {
  /** The owner's key, 64 hex characters: the account every request names. */
  readonly owner: string;
  readonly keys: readonly PerpsApiKey[];
  /** The agent the owner registered on chain (`enableTrading`, `fund`), the engine's reading of it; `null` for none. */
  readonly browser: { readonly publicKey: string; readonly expiresAt: string; readonly expired: boolean } | null;
  /** The most live keys the engine lets an account hold. */
  readonly maxKeys: number;
  /** ISO time the engine read them. */
  readonly checkedAt: string;
}

export interface PerpsApproveApiKeyRequest {
  readonly address: string;
  /** The key's x-only public key, 64 hex characters: `createAgent`'s, or one a tool made. */
  readonly agentPublicKey: string;
  /**
   * When the key stops signing: RFC 3339, ahead of the engine's clock, or `null` for a key that signs until it is revoked.
   * Thirty days from the engine's clock when neither this nor `lifetimeMs` is named.
   */
  readonly validUntil?: string | null;
  /** The key's lifetime from the engine's clock at the press, in milliseconds; not beside `validUntil`. */
  readonly lifetimeMs?: number;
}

export interface PerpsRevokeApiKeyRequest {
  readonly address: string;
  readonly agentPublicKey: string;
}

/**
 * A builder code: the frontend or program an instance's orders pay a fee to, `feePpm` parts per million of each fill's
 * value, on top of the exchange's taker fee. The account's owner must have approved the builder for at least that much
 * (`approveBuilderFee`), or the engine refuses the order `builder_not_approved`.
 */
export interface PerpsBuilderCode {
  /** The builder's account: a wallet identity, 64 hex characters or base58, that holds an account on the engine. */
  readonly address: string;
  /** From 1 to the engine's `PerpsBuilders.maxFeePpm`, at most 1,000 (0.1%). */
  readonly feePpm: number;
}

/** A builder the owner approved a fee for. */
export interface PerpsBuilderApproval {
  /** The builder's account key, 64 hex characters. */
  readonly builder: string;
  /** The most an order may pay it, in ppm of a fill's value. */
  readonly maxFeePpm: number;
  /** ISO time the engine took the approval. */
  readonly approvedAt: string;
}

/** The builders the account's owner approved, as the engine holds them. */
export interface PerpsBuilders {
  /** The owner's key, 64 hex characters. */
  readonly owner: string;
  readonly builders: readonly PerpsBuilderApproval[];
  /** The most builders an account approves at once. */
  readonly maxBuilders: number;
  /** The most a builder fee may be on this engine, in ppm. */
  readonly maxFeePpm: number;
  /** ISO time the engine read them. */
  readonly checkedAt: string;
}

/** What the orders that named an account as their builder have paid it, in the collateral. */
export interface PerpsBuilderEarnings {
  /** The builder's account key, 64 hex characters. */
  readonly builder: string;
  readonly currency: Asset;
  /** Every builder fee it has been paid, as a decimal. */
  readonly total: string;
  /** The fills that paid it, as a decimal string: a u64. */
  readonly fills: string;
  /** The UTC days it was paid in, oldest first: the last `daysKept` days up to the latest it was paid in, those it was paid nothing in left out. */
  readonly days: readonly { readonly start: string; readonly fees: string; readonly fills: string }[];
  readonly daysKept: number;
  /** ISO time the engine read them. */
  readonly checkedAt: string;
}

export interface PerpsApproveBuilderFeeRequest {
  readonly address: string;
  /** The builder's account: a wallet identity, 64 hex characters or base58. */
  readonly builder: string;
  /** The most the builder may charge, in ppm of a fill's value, up to `PerpsBuilders.maxFeePpm`; `0` withdraws the approval. */
  readonly maxFeePpm: number;
}

export interface PerpsAmountRequest {
  readonly address: string;
  /** Decimal literal as typed, in the collateral. */
  readonly amount: string;
}
export type PerpsWithdrawRequest = PerpsWalletWithdrawRequest;

export type PerpsWithdrawPhase = PerpsWalletWithdrawPhase;

export type PerpsWithdrawOptions = PerpsWalletWithdrawOptions;

export type PerpsWithdrawResult = PerpsWalletWithdrawResult;


export interface PerpsQuoteRequest {
  readonly address: string;
  readonly market: number;
  /** Decimal literal as typed, in units; rounded down to whole lots. */
  readonly size: string;
}

/**
 * The maker's two-sided price for a size, which the taker has until `expiresAt` to take, subject to the maker's last
 * look: an order naming it fills at this price, or the maker's current one if that is better, unless the maker's price
 * has since moved against it: then an order with a limit of its own fills at the maker's price now, or a resting order's,
 * where that is inside the limit, and any other fills only against a resting order that beats this price and is
 * otherwise refused `last_look`.
 */
export interface PerpsQuote {
  readonly id: string;
  readonly market: number;
  readonly size: string;
  /** What a sell receives. */
  readonly bid: string;
  /** What a buy pays. */
  readonly ask: string;
  readonly expiresAt: string;
}

export interface PerpsOrderRequest {
  readonly address: string;
  readonly market: number;
  readonly side: PerpsSide;
  /** Decimal literal as typed, in units; rounded down to whole lots. */
  readonly size: string;
  /** `market` fills now or not at all; `limit` rests when it cannot fill; `stop` rests until the mark reaches `triggerPrice`. */
  readonly type: "market" | "limit" | "stop";
  /**
   * The worst price accepted: the most a buy pays, the least a sell takes. A limit order's own price; optional on the
   * others, where `perpsWorstPrice` states one from a slippage.
   */
  readonly limitPrice?: string;
  /** A stop's trigger: it fires when the mark rises to it if it is above the mark at the press, when the mark falls to it otherwise. */
  readonly triggerPrice?: string;
  /** Only ever shrink the position, never open or flip one. */
  readonly reduceOnly?: boolean;
  /**
   * A market order that takes this quote, which must be for the same account, market and size; the maker's last look
   * may refuse it `last_look`, or fill it at the maker's price now where the order's own limit takes that. The engine
   * holds the order to the request, under the lock that takes it: `rfq_mismatch` for another account's, market's or
   * size's, which leaves the request for the order that is its own, and `unknown_rfq` for one that is gone. An order
   * that is the request's own ends it, filled or refused. The SDK reads no quote first and refuses no order for an expiry read on the device's clock. The
   * order's terms are read once, before the first read goes out.
   */
  readonly quoteId?: string;
  /**
   * Cross when absent. `isolated` opens the market's position on a margin of its own, or adds to the margin of an
   * isolated position the order grows: `perpsIsolatedMargin` at the worst price the order may fill at, which is its
   * `limitPrice` where it states one, else a stop's trigger, else, for a market order, the mark. A market order with
   * no `limitPrice` is covered at the mark alone, so one at the market's largest leverage is refused
   * `insufficient_margin` where its fill lands away from the mark; `trade` has no such gap. A `reduceOnly` order adds no margin, whatever this says. The engine
   * refuses `margin_mode` an isolated order on a cross position or one that shrinks an isolated position, and any
   * order that would turn an isolated position around.
   */
  readonly margin?: PerpsMargin;
  /**
   * A limit order's or a stop's take-profit and stop-loss, either or both, sent with it in one exchange: each a
   * reduce-only stop on the other side for the order's size, which the engine holds with the order and places as it
   * fills, for the size each fill takes, so a fill is protected the moment it lands whether or not anything is open.
   * Cancelling the order, or its expiry, takes the ones not yet placed with it. Each is counted from the order's own
   * price, its `limitPrice`, else a stop's `triggerPrice`: a long's take-profit above it and its stop-loss below, a
   * short's the reverse, or it is refused before anything is sent. Not on a market order (`trade` takes them) or one
   * that is `reduceOnly`.
   */
  readonly takeProfitPrice?: string;
  readonly stopLossPrice?: string;
}

export interface PerpsFill {
  readonly id: string;
  readonly time: string;
  readonly market: number;
  readonly symbol: string;
  readonly side: PerpsSide;
  readonly size: string;
  readonly price: string;
  /** The size at the fill's price. */
  readonly notional: string;
  /** Against the maker's quote, another taker's resting order, or a liquidation of the account. */
  readonly kind: "maker" | "cross" | "liquidation";
  readonly orderId: string | null;
  /** The index price at the time, to judge the execution against. */
  readonly indexPrice: string;
  /** What the fill moved from the account's cross money into its position's margin: the margin of the order that opened or grew an isolated position; `"0"` on a cross position's fill. */
  readonly isolatedMargin: string;
  /** What the fill did to the account's position; `null` on a fill from before the engine stated it. */
  readonly outcome: PerpsFillOutcome | null;
}

/** What a fill did to the position it met: opened one from flat, grew it, shrank it, closed it, or turned it around. */
export type PerpsFillAction = "open" | "add" | "reduce" | "close" | "flip";

/** How an order stands or ended. */
export type PerpsOrderState = "open" | "triggered" | "filled" | "cancelled" | "expired" | "insufficient-margin" | "reduce-only" | "liquidated";

/** An order as its account's history keeps it: what it asked for, what it filled, and how it ended. */
export interface PerpsOrderRecord {
  /** The engine's id for an order that rested; `null` for one that filled as it arrived. */
  readonly id: string | null;
  readonly market: number;
  readonly symbol: string;
  readonly side: PerpsSide;
  /** A market order; a quote the maker priced, taken (`rfq`); a limit order; or a stop, a trigger order. */
  readonly type: "market" | "rfq" | "limit" | "stop";
  readonly size: string;
  readonly filledSize: string;
  /** What the size filled averaged, per unit; `null` where nothing filled, and where some of it filled before the history kept the order. */
  readonly averagePrice: string | null;
  /** The worst price accepted; `null` for none. */
  readonly limitPrice: string | null;
  readonly triggerPrice: string | null;
  readonly triggerDirection: "above" | "below" | null;
  readonly reduceOnly: boolean;
  readonly placedAt: string;
  /** `null` while open, and for one closed before the engine said when. */
  readonly closedAt: string | null;
  readonly state: PerpsOrderState;
}

export interface PerpsFillOutcome {
  readonly action: PerpsFillAction;
  /** The position the fill met; `null` from flat. */
  readonly before: { readonly side: "long" | "short"; readonly size: string; readonly entryPrice: string } | null;
  /** What the lots it closed made against their entry, before fees and funding; `"0"` for a fill that only opens or grows a position. */
  readonly closedPnl: string;
  /** The taker fee it paid, or a liquidation's fee. */
  readonly fee: string;
  /** What it paid the builder its order named, beside `fee`; absent for none. */
  readonly builderFee?: string;
  /** The builder `builderFee` went to, 64 hex characters; absent with it. */
  readonly builder?: string;
  /** Funding paid to the position it met since that was opened, up to the fill; negative when it paid; `"0"` from flat. */
  readonly funding: string;
  /** The fill that opened the position it met, which names that trade; `null` from flat, and for a position opened before the engine kept it. */
  readonly openedFillId: string | null;
}

export type PerpsOrderResult = (
  /** Filled whole: `price` is the average over `fills`. */
  | { readonly status: "filled"; readonly size: string; readonly price: string; readonly fills: readonly PerpsFill[] }
  /** Resting under `orderId` until it fills, expires or is cancelled. */
  | { readonly status: "resting"; readonly orderId: string }
) & {
  /**
   * The account as the engine held it once it had taken the order, as `portfolio` reads `trading`: what a screen draws
   * without reading the account again. Absent from an engine that does not send it.
   */
  readonly trading?: PerpsTradingAccount;
};

export interface PerpsTradeRequest {
  readonly address: string;
  readonly market: number;
  readonly side: PerpsSide;
  readonly size: string;
  /** The price the user was shown. */
  readonly referencePrice: string;
  /** How far past `referencePrice` the fill may be, in percent. */
  readonly slippagePercent: string;
  /** Only shrink the position: the engine refuses `reduce_only` an order that would open or flip one. */
  readonly reduceOnly?: boolean;
  /**
   * As `PerpsOrderRequest.margin`, counted at the worst price `slippagePercent` allows past `referencePrice`, so the
   * order fills at any leverage the market allows wherever inside the tolerance the fill lands; where the order signs a
   * slippage margin (a bound short of the whole tolerance), the part a better fill does not use the engine keeps back in
   * the account's free collateral.
   */
  readonly margin?: PerpsMargin;
  /**
   * A take-profit and a stop-loss for the position the order opens or grows, each placed once the order has filled, for
   * the size it filled: `setTpSl` with the order's side as the position's. Both are read before any order is
   * sent, so a price that cannot stand refuses the trade whole. Not taken with `reduceOnly`.
   */
  readonly takeProfitPrice?: string;
  readonly stopLossPrice?: string;
}

/**
 * What a write leaves the account at, as `portfolio` reads `trading`: the account the engine answered with once it had
 * taken everything the call sent. Absent where an exchange's answer was lost, so what the engine holds is unknown until
 * a read, and from an engine that does not send it.
 */
export interface PerpsAnswered {
  readonly trading?: PerpsTradingAccount;
}

export interface PerpsTradeResult extends PerpsAnswered {
  readonly order: PerpsOrderResult;
  /** What became of the take-profit and the stop-loss the request named; absent where it named neither. */
  readonly tpSl?: PerpsTpSlResult;
}

export interface PerpsReverseRequest {
  readonly address: string;
  readonly market: number;
  /** The position to turn around as the account's read states it: its side, and its whole size (`perpsReverse`). */
  readonly side: "long" | "short";
  readonly size: string;
  /** The price the user was shown for an order of that size on the closing side, and how far past it either order may fill, as `trade` takes them. */
  readonly referencePrice: string;
  readonly slippagePercent: string;
}

/**
 * `reversed`: both orders filled: the close met a position of exactly `size` and the second order met none, where the
 * engine states what each met, so the account holds `size` on the other side. `merged`: both filled, and the second
 * met a position another of the account's orders had opened or left since the close, so the account holds something
 * other than `size`: its positions say what. `closed`: the close filled and `error` says why nothing opened the other
 * side. The second order was refused or its answer lost: the account holds no position in the market, or, after a lost
 * answer, may hold the new one. Or it was not sent (`rejected`, `reason` `position-changed`), because the position the
 * close met was larger than `size`: the rest of it stays open. The failure is a field, since rejecting would hide a
 * close that filled.
 */
export type PerpsReverseResult = (
  | { readonly status: "reversed"; readonly closed: PerpsOrderResult; readonly opened: PerpsOrderResult }
  | { readonly status: "merged"; readonly closed: PerpsOrderResult; readonly opened: PerpsOrderResult }
  | { readonly status: "closed"; readonly closed: PerpsOrderResult; readonly error: PerpsFailure }
) &
  PerpsAnswered;

export interface PerpsTpSlRequest {
  readonly address: string;
  readonly market: number;
  /** The side of the position they close. */
  readonly side: "long" | "short";
  /** How much of the position each closes: a decimal literal in units, rounded down to whole lots, one order's size at most (`perpsCloseSize`). */
  readonly size: string;
  /** The mark at which the position is closed in profit; at least one of the two is named. */
  readonly takeProfitPrice?: string;
  /** The mark at which it is closed to stop a loss. */
  readonly stopLossPrice?: string;
}

/**
 * One of the two orders: resting under `orderId`, or `failed` with the engine's refusal or a lost answer, which leaves
 * it unknown whether the engine took it (`network`, `unavailable` with no code): read `portfolio` before asking again.
 */
export type PerpsTpSlLeg = { readonly status: "resting"; readonly orderId: string } | { readonly status: "failed"; readonly error: ReadError };

/** `null` for the one the request did not name. */
export interface PerpsTpSlResult extends PerpsAnswered {
  readonly takeProfit: PerpsTpSlLeg | null;
  readonly stopLoss: PerpsTpSlLeg | null;
}

/**
 * A resting take-profit or stop-loss moved to a new trigger. Everything else the new order carries is the old one's, as
 * the engine lists it: its market, side, size, the way it fires and when it expires.
 */
export interface PerpsTpSlMoveRequest {
  readonly address: string;
  /** The resting order it replaces. */
  readonly orderId: string;
  readonly triggerPrice: string;
}

/**
 * `moved`: the new order rests under `orderId` and the old one is cancelled. `not-placed`: the new order was refused or
 * its answer lost, and no cancel was sent; after a lost answer the new one may rest. `not-cancelled`: the new order
 * rests under `orderId`, and the cancel of the old one was refused or its answer lost: both may rest, or the old one
 * fired first (`unknown_order`). `unknown`: the exchange carrying both answered no outcome of the new order, lost,
 * failed whole or unreadable, so either, both or neither may have been taken. Each failure is a field, since rejecting would hide an order that rests.
 */
export type PerpsTpSlMoveResult = (
  | { readonly status: "moved"; readonly orderId: string }
  | { readonly status: "not-placed"; readonly error: PerpsFailure }
  | { readonly status: "not-cancelled"; readonly orderId: string; readonly error: PerpsFailure }
  | { readonly status: "unknown"; readonly error: PerpsFailure }
) &
  PerpsAnswered;

/** A `ReadError`'s kind and detail as plain data, for a result that carries one. */
export interface PerpsFailure {
  readonly kind: ReadErrorKind;
  readonly detail: ReadErrorDetail;
}

export interface PerpsCancelRequest {
  readonly address: string;
  readonly orderId: string;
}

/** A position to close: its side and the size to close as the account's read states them, and the order that closes it. */
export type PerpsCloseRequest = {
  readonly market: number;
  /** The position's side as the account's read states it. */
  readonly side: "long" | "short";
  readonly size: string;
} & (
  /** A reduce-only `trade` on the closing side, held to `slippagePercent` past `referencePrice`. */
  | { readonly at: "market"; readonly referencePrice: string; readonly slippagePercent: string }
  /** A reduce-only limit order on the closing side at `limitPrice`, resting where it cannot fill. */
  | { readonly at: "limit"; readonly limitPrice: string }
);

export interface PerpsCloseAllRequest {
  readonly address: string;
  /** One per market, sent in this order. */
  readonly closes: readonly PerpsCloseRequest[];
}

/** `sent`: the engine took the close, filled or resting as `order` says. `failed`: it was refused or its answer lost, which leaves it unknown whether it was taken. */
export type PerpsCloseOutcome =
  | { readonly market: number; readonly status: "sent"; readonly order: PerpsOrderResult }
  | { readonly market: number; readonly status: "failed"; readonly error: PerpsFailure };

export interface PerpsCancelAllRequest {
  readonly address: string;
  /** Sent in this order. */
  readonly orderIds: readonly string[];
}

/** `failed`: refused, as `cancelOrder` rejects, or its answer lost. */
export type PerpsCancelOutcome =
  | { readonly orderId: string; readonly status: "cancelled" }
  | { readonly orderId: string; readonly status: "failed"; readonly error: PerpsFailure };

/** Each close's outcome, in the order the request named them. */
export interface PerpsCloseAllResult extends PerpsAnswered {
  readonly outcomes: readonly PerpsCloseOutcome[];
}

/** Each cancel's outcome, in the order the request named them. */
export interface PerpsCancelAllResult extends PerpsAnswered {
  readonly outcomes: readonly PerpsCancelOutcome[];
}

export interface PerpsMarginRequest {
  readonly address: string;
  /** The market whose isolated position the margin belongs to. */
  readonly market: number;
  /** Decimal literal as typed, in the collateral. */
  readonly amount: string;
  /** `add` moves free collateral into the position's margin, `remove` takes margin back out. */
  readonly direction: "add" | "remove";
}

export interface PerpsLeverageRequest {
  readonly address: string;
  /** The market's `id`. */
  readonly market: number;
  /** A decimal of at most two places, from 1 to the market's `maxLeverage`: `"5"`, `"12.5"`. */
  readonly leverage: string;
}

export interface PerpsNativeOperations {
  /**
   * A fresh agent key from the host's CSPRNG. Rejects `unavailable` with reason `no-secure-random` where the host has
   * none. Nothing is registered until `fund` or `enableTrading` names its public key.
   */
  createAgent(): PerpsAgent;
  /** Every market's summary. Rejects with a `ReadError`. */
  markets(options?: ReadOptions): Promise<readonly PerpsMarket[]>;
  /** The `markets` read's `volume24h` summed exactly over the markets, with the ones that traded the most. Rejects as `markets` does. */
  dayVolume(options?: ReadOptions): Promise<PerpsDayVolume>;
  /**
   * Opens the engine's `prices` stream on the platform's WebSocket: `null` where the instance has no stream (no
   * `perps.streamUrl` or `webSocket`) or the network no perps. One socket per call, never reopened here.
   */
  streamPrices(events: PerpsPriceStreamEvents): PerpsPriceStream | null;
  /** Opens the selected market's indicative maker quote stream. */
  streamMakerQuotes(market: number, events: PerpsMakerQuoteStreamEvents): PerpsPriceStream | null;
  /** Reads the same selected-market curve the maker quote stream sends. */
  makerQuotes(market: number, options?: ReadOptions): Promise<PerpsMakerQuotes>;
  /**
   * `markets` at the streamed `prices` marked later than each was read at, in its lot and before a declared split's
   * reopening, the open interest's value and the day's move restated (`marketAtPrices`), on the SDK's clock.
   */
  withPrices(markets: readonly PerpsMarket[], prices: PerpsPrices): readonly PerpsMarket[];
  /** Whole seconds until the engine next charges funding, at the turn of the UTC hour (`perpsFundingSecondsLeft`), on the SDK's clock. */
  fundingSecondsLeft(): number;
  /** Whether `withPrices` takes a streamed price for every one of `markets`: a market whose feed stopped gets no tick, so a live stream says nothing of it. */
  pricesCover(markets: readonly PerpsMarket[], prices: PerpsPrices): boolean;
  /**
   * A market's index price as candles, oldest first: the latest `limit`, the last one still forming, or with `before`
   * the latest `limit` that start before it, so a chart reads older pages as it is scrolled back. Only the candles the
   * engine holds a price in: a minute it had none has no candle, so a gap stays a gap. The candles are the engine's own,
   * built from its marks and kept across restarts, with what it served before it priced from the pricing engine: about a
   * week of the minute widths, half a year of `1h` and `4h`, four years of `1d`. A page that comes back short or empty is
   * where they end, and an older one will not fill in. An engine that predates `before` ignores it and
   * answers the latest candles, so a page is older only where its candles are. Rejects with a `ReadError`: `invalid-argument` naming the field, or `rejected` with `serverCode`
   * `unknown_market`.
   */
  candles(request: PerpsCandlesRequest, options?: ReadOptions): Promise<readonly PerpsCandle[]>;
  /**
   * A market's index against its quarter-hour candle of a day before, read beside the markets. `null` where the engine
   * holds no candle there (a market listed within the day, or a quarter of an hour it had no price in, which no other
   * candle stands in for), while the market has no index, and once the index is more than a quarter of an hour old on
   * the SDK's clock: a feed that stopped has no last day to state. Rejects as `candles` does. `PerpsMarket.change24h`
   * states the same change for every market from the markets read alone, where the engine serves its day.
   */
  dayChange(request: PerpsDayChangeRequest, options?: ReadOptions): Promise<PerpsDayChange | null>;
  /**
   * A market's funding rate over time, oldest first: one reading for every five minutes the engine ticked in, the last
   * still open. The engine keeps thirty days of them across restarts, and an empty answer says it holds none yet; one
   * that predates that kept them in memory, and its history started again when it restarted. Rejects with a `ReadError`: `invalid-argument` naming the field, `rejected`
   * with `serverCode` `unknown_market`, and whatever an engine that predates the route answers its path with.
   */
  fundingHistory(request: PerpsFundingHistoryRequest, options?: ReadOptions): Promise<readonly PerpsFundingRate[]>;
  /**
   * A market's latest trades, newest first, every account's and none named: a fill against another taker's resting
   * order is one trade, on its taker's side. The engine keeps the latest 20,000 fills over every market, so a quiet
   * market's answer can be short or empty. Sizes and prices are in the lot the engine states with them, so a share
   * split never reads one in the other's. Rejects as `fundingHistory` does, and `malformed-response` for a trade of
   * another market.
   */
  marketTrades(request: PerpsMarketTradesRequest, options?: ReadOptions): Promise<readonly PerpsMarketTrade[]>;
  /** The owner's collateral account as the chain holds it; needs no agent and no `perps` upstream. Rejects with a `ReadError`. */
  account(request: PerpsAccountRequest, options?: ReadOptions): Promise<PerpsAccount>;
  /**
   * `account`, and beside it the engine's view of the account, read by the owner's key with no signature, as every
   * account read is: `trading` is `null` without the `perps` upstream and for an account the engine has not read yet.
   * `agent` is the key whose registration `agentAuthorized` reports, the one this device would act with; the read
   * needs none. Rejects with a `ReadError`.
   */
  portfolio(request: PerpsAccountRequest, agent: PerpsAgentKey | null, options?: ReadOptions): Promise<PerpsPortfolio>;
  /** The account's latest fills, newest first, read by the owner's key with no agent. Rejects with a `ReadError`. */
  fills(request: PerpsAccountRequest, options?: ReadOptions): Promise<readonly PerpsFill[]>;
  /**
   * The account's latest orders, open or finished, the last placed first: each one's ask, its fill and how it ended.
   * Rejects as `fills` does; an engine that predates the route answers 404, `rejected`.
   */
  orderHistory(request: PerpsAccountRequest, options?: ReadOptions): Promise<readonly PerpsOrderRecord[]>;
  /**
   * The account's latest funding payments, newest first, 720 at most: each position's line for each hour it was charged.
   * Rejects as `fills` does; an engine that predates the route answers 404, `rejected`.
   */
  fundingPayments(request: PerpsAccountRequest, options?: ReadOptions): Promise<readonly PerpsFundingPayment[]>;
  /**
   * What the account has traded since its first fill, hour by hour: its volume, fees, closed P&L and the funding of the
   * positions it closed. Read by the owner's address with no agent: anyone may read an account's trading, as on
   * Hyperliquid, while its positions, orders and fills stay behind the agent. The maker's account is refused
   * (`rejected`), and an engine that predates the route answers 404, `rejected`. `perpsTradingSummary` states a range
   * of it.
   */
  tradingHistory(request: PerpsAccountRequest, options?: ReadOptions): Promise<PerpsTradingHistory>;
  /**
   * What the wallet holds of the collateral and what one of its lending accounts, Main unless `subAccount` names
   * another, supplies of it: the two balances `previewFund` weighs an amount against; needs no agent and no `perps`
   * upstream. Rejects with a `ReadError`.
   */
  fundSources(request: PerpsFundSourcesRequest, options?: ReadOptions): Promise<PerpsFundSources>;
  /**
   * Prepares one transaction that leaves the account funded and tradable: the owner's token account and a withdrawal
   * of `amount` from the lending account `subAccount` names, Main by default, ahead of the deposit when `source` is `lending`, the collateral account's
   * creation where it does not exist, the deposit, and the agent's registration for thirty days where the chain holds
   * another agent or the registration ends within seven. Rejects with a `ReadError`: `invalid-argument` naming the
   * field, or `rejected` with reason `lending-not-deployed` (no lending market of the network banks the collateral) or
   * `insufficient-lending-balance` (the account supplies less than `amount`). Whether a withdrawal leaves the account's
   * debts covered is the lending program's verdict at the press.
   */
  previewFund(request: PerpsFundRequest, options?: ReadOptions): Promise<PerpsFundPreview>;
  /**
   * Signs, submits and confirms the funding transaction, built from the state read at the press. Rejects with a
   * `TransactionError`, or before any phase with a `ReadError` as `previewFund` does.
   */
  fund(prepared: PreparedPerpsFund, signer: TransactionSigner, options?: PerpsExecuteOptions): Promise<PerpsFundResult>;
  /** Registers the agent for thirty days, alone: an account already funded, a browser that holds no agent for it. The account must exist. */
  enableTrading(request: PerpsEnableTradingRequest, signer: TransactionSigner, options?: PerpsExecuteOptions): Promise<PerpsResult>;
  /**
   * Pays `amount` out to the owner's token account at once. The owner signs and pays for a withdrawal the engine
   * co-signs and broadcasts once it finds the account can spare the amount; its answer can take a minute. Where the
   * owner has no token account for the collateral, a first transaction creates it (a second signature, the
   * `token-account` leg): the engine takes the withdrawal's `Withdraw` led by the wallet's nonce advance and nothing else,
   * so no create shares its transaction. Rejects with a `TransactionError`
   * whose `detail.serverCode` is the engine's refusal (`insufficient_funds`, `not_settled`, `withdraw_in_flight`,
   * `halted`) and whose `detail.outcome` says whether the withdrawal may still land, or before any phase with a
   * `ReadError` (`rejected` with reason `no-account` or `deployment-mismatch`). A wallet with no nonce account open,
   * which a transaction the wallet alone signs opens (a deposit into perps, a transfer, the `token-account` leg) and one a
   * maker or a service co-signs does not, is refused `rejected` with reason `nonce-account-unopened` before
   * the withdrawal leg's prompt, after a `token-account` leg that may already have run. With `destination: "lending"` the amount
   * is then supplied from the token account to the lending account `subAccount` names, Main by default, a further signature (the `supply` leg), prepared before anything
   * is signed, so a network whose lending markets do not bank the collateral is refused `lending-not-deployed` first.
   * A supply that fails after the withdrawal landed rejects with a `TransactionError` whose `detail.withdrawal` is
   * the withdrawal's txid and whose other fields describe the supply: the amount has left the perps account and is in
   * the owner's token account, unless the supply's `detail.outcome` is `unknown`, when it may have reached the lending account. A
   * caller never repeats the call for it: that withdraws again.
   */
  withdraw(request: PerpsWithdrawRequest, signer: TransactionSigner, options?: PerpsWithdrawOptions): Promise<PerpsWithdrawResult>;
  /** Asks to leave without the engine: after the exchange's delay `executeExit` pays `amount` out. Replaces an earlier request and restarts its delay. */
  requestExit(request: PerpsAmountRequest, signer: TransactionSigner, options?: PerpsExecuteOptions): Promise<PerpsResult>;
  cancelExit(request: PerpsAccountRequest, signer: TransactionSigner, options?: PerpsExecuteOptions): Promise<PerpsResult>;
  /** Pays the requested amount, or the balance if that is smaller, to the owner's token account, created in the same transaction where missing. */
  executeExit(request: PerpsAccountRequest, signer: TransactionSigner, options?: PerpsExecuteOptions): Promise<PerpsResult>;
  /**
   * The engine's two-sided price for a size, priced in its answer. Rejects with a `ReadError`: `insufficient-liquidity`
   * (`no_quote`) where the engine prices none for the size, `invalid-argument` for a size that is no whole lot or over
   * the market's limit, `rejected` with reason `quote-mismatch` for an answer that is another account's, market's or
   * size's, else the engine's refusal in `detail.serverCode`.
   */
  requestQuote(request: PerpsQuoteRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsQuote>;
  /**
   * Places an order under the agent's signature; no wallet prompt. Rejects with a `ReadError` whose `detail.serverCode`
   * is the engine's refusal: `rejected` (`last_look`, `insufficient_margin`, `price_limit`, `position_limit`,
   * `reduce_only`, `margin_mode`, `unknown_rfq`, `not_authorized`, …), `insufficient-liquidity` (`no_quote`, `maker_capacity`) or
   * `unavailable` (`halted`, `stale_mark`, `orders_full`, `nonces_full`, `rfqs_full`, `accounts_full`). `last_look` is the maker declining an order that names a quote because its
   * price has moved since: nothing is wrong with the order, and the same order over a new quote can fill. A lost
   * answer (`network`, `unavailable` with no code) leaves it unknown whether the order was taken: read `portfolio`
   * before placing it again.
   */
  placeOrder(request: PerpsOrderRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsOrderResult>;
  /**
   * A market order bounded at `referencePrice` moved by `slippagePercent`, which fills when the engine takes it at
   * its price for the order's own size, or another account's resting order's where it beats that, and is refused
   * `rejected` with `serverCode` `price_limit` where the price is past the bound, or `insufficient-liquidity`
   * (`no_quote`) where the engine prices none for the size. A `referencePrice` that leaves a buy a bound of zero, which
   * the engine reads as no limit, is refused `invalid-argument`. Nothing is sent again after a refusal.
   */
  trade(request: PerpsTradeRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsTradeResult>;
  /**
   * Turns a position around with two market orders on its closing side, each for its whole size: the first reduce-only,
   * which closes it, and only once that has filled the second, which opens as much on the other side, cross, at the
   * leverage the account has set for the market. They go in one exchange behind the engine's checks that the market's
   * lot is the one the size was counted on, refused `market_changed` with nothing taken and sent once more against the
   * market read anew, and that the account holds exactly that size on that side, refused `position_changed` with
   * nothing taken, so a position already closed, shrunk, grown or turned around, by a resting order or by an earlier
   * press whose answer was lost, sends nothing. The two are not one fill: they fill at their own prices, each inside
   * the tolerance, and the second can be refused after the first has filled. Rejects with a `ReadError`, as `trade` does, where the check or the close was
   * refused or the answer lost, which leaves it unknown whether it filled; once the close is known to have filled it
   * resolves, and the result says whether the other side opened.
   */
  reverse(request: PerpsReverseRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsReverseResult>;
  /**
   * Sets a take-profit, a stop-loss or both on a position: reduce-only stops on its closing side that fire on the mark
   * and fill at the market, the stop-loss sent first. The engine holds no link between them and the position beyond
   * reduce-only: each fills for no more than the position then holds and is closed once the position is, and neither
   * cancels the other, grows with the position or outlives thirty days. Both go in one exchange behind the engine's
   * check that its mark has reached neither; where it has, the list is read again. Rejects with a `ReadError` before
   * anything is taken: `invalid-argument` naming the field, for a price that is no positive one on the market's grid or
   * that the mark has already reached (`perpsTpSlTrigger` says so first). Once the check passes it resolves, and each
   * order's own outcome says whether it rests.
   */
  setTpSl(request: PerpsTpSlRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsTpSlResult>;
  /**
   * The account's API keys as the engine holds them, and the browser's on-chain agent beside them. Unsigned. Rejects with
   * a `ReadError`: `rejected` with `serverCode` `unknown_account` for an account the engine does not hold (none on
   * chain yet, or `serverDiagnostic` `accounts_full` where the engine holds as many as it takes), and 404 `rejected`
   * from an engine that predates API keys.
   */
  apiKeys(request: PerpsAccountRequest, options?: ReadOptions): Promise<PerpsApiKeys>;
  /**
   * Approves `agentPublicKey` to sign for the account until `validUntil`, for `lifetimeMs`, or until it is revoked, or
   * moves the end of a key already approved:
   * one wallet signature over the message's challenge, no transaction and no fee. The engine's list is read first, so an
   * account it does not hold is refused before the wallet is asked, and the nonce signed is above the last change's
   * whichever device made it. Resolves with the keys after the change. Rejects with a `ReadError` before the wallet is
   * asked: `invalid-argument` naming `address`, `agentPublicKey` (malformed, zero or the owner's own key),
   * `validUntil` or `lifetimeMs`, or the list read's refusal; with a `TransactionError` where the wallet declines or fails to sign; and
   * with a `ReadError` carrying the engine's refusal in `detail.serverCode`: `api_keys_full` (revoke one first),
   * `bad_expiry` (a device clock far from the engine's), `nonce_used`, `bad_api_key`, `bad_signature`, `not_authorized`.
   */
  approveApiKey(request: PerpsApproveApiKeyRequest, signer: TransactionSigner, options?: ReadOptions): Promise<PerpsApiKeys>;
  /**
   * Withdraws an approved key: one wallet signature, no transaction. Orders it placed stay. A key the engine does not
   * hold is revoked all the same, so a repeat changes nothing. The browser's on-chain agent is not an API key: this does
   * not touch it. Rejects as `approveApiKey` does, without `validUntil`, `lifetimeMs` or `api_keys_full`.
   */
  revokeApiKey(request: PerpsRevokeApiKeyRequest, signer: TransactionSigner, options?: ReadOptions): Promise<PerpsApiKeys>;
  /**
   * The builders the account's owner approved a fee for. Unsigned. Rejects as `apiKeys` does, and 404 `rejected` from an
   * engine that predates builder codes.
   */
  builders(request: PerpsAccountRequest, options?: ReadOptions): Promise<PerpsBuilders>;
  /**
   * What the orders that named `address` as their builder have paid it: in all, and by UTC day for the last year and a
   * day. Unsigned: what a builder earned is anyone's to read, as its fills are. Rejects as `builders` does.
   */
  builderEarnings(request: PerpsAccountRequest, options?: ReadOptions): Promise<PerpsBuilderEarnings>;
  /**
   * Approves `builder` to charge up to `maxFeePpm` on the account's orders that name it, changes that most, or, at `0`,
   * withdraws the approval: one wallet signature over the message's challenge, no transaction. Orders resting with the
   * builder stay, and pay it no more than the approval allows when they fill. The list is read first, and the nonce
   * signed is the one after the last approval's whichever device made it. Resolves with the builders after the change.
   * Rejects with a `ReadError` before the wallet is asked: `invalid-argument` naming `address`, `builder` (malformed,
   * zero or the owner's own) or `maxFeePpm` (not a whole number from 0 to the engine's most), or the list read's
   * refusal; with a `TransactionError` where the wallet declines or fails to sign; and with a `ReadError` carrying the
   * engine's refusal in `detail.serverCode`: `builders_full` (withdraw one first), `bad_builder` (an account the engine
   * does not hold, or the exchange's own), `builder_below_minimum`, `builder_fee_too_high`, `bad_expiry`, `nonce_used`,
   * `bad_signature`, `not_authorized`.
   */
  approveBuilderFee(request: PerpsApproveBuilderFeeRequest, signer: TransactionSigner, options?: ReadOptions): Promise<PerpsBuilders>;
  /**
   * Moves a resting take-profit or stop-loss: the engine changes no order in place, so the account is read, then a new
   * order with the old one's terms at the trigger, as `setTpSl` places one, and the old one's cancel go in one exchange,
   * the cancel taken only once the new one rests. The position is never left without the one or the other, and for a moment both rest, so only a stop
   * `perpsTpSlMovable` admits moves: two that each close the whole position close it once, while nothing resting can
   * grow it. Rejects with a `ReadError` before anything is sent: `invalid-argument` with `orderId` for an order that is
   * not a take-profit or stop-loss resting on a position, that `perpsTpSlMovable` refuses or that has expired, and with
   * `triggerPrice` for one `setTpSl` would refuse. Once the new order is sent it
   * resolves, and the result says which of the two was taken, or `unknown` where the answer was lost.
   */
  moveTpSl(request: PerpsTpSlMoveRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsTpSlMoveResult>;
  /** Cancels a resting order. Rejects with a `ReadError`; `rejected` with `serverCode` `unknown_order` for one that is gone. */
  cancelOrder(request: PerpsCancelRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsAnswered>;
  /**
   * Closes several positions, one close each, every close in one exchange (32 to an exchange) behind the engine's
   * check of each market's lot: `at: "market"` a reduce-only market order on the closing side, whose `no_quote` is
   * that close's failed outcome; `at: "limit"` a reduce-only limit order. No close fills twice: a close sends another
   * order only after a 422 refusal, and a lost or 5xx answer ends it. Reduce-only binds each to the position shown: the engine fills it only against a
   * position on that side, for no more than it holds, and once a fill leaves a position nothing for its resting
   * reduce-only orders to close, the engine closes them, its take-profit and stop-loss among them; while a limit close
   * rests they stay. The request is read once,
   * with the markets: it rejects with a `ReadError` before anything is sent, `invalid-argument` with `closes` for none,
   * more than the engine can list markets (`CLOSE_ALL_MAX`, refused before a slot is read), an entry that is no close
   * or a market named twice, and `market`, `side`, `size`, `at`, `referencePrice`,
   * `slippagePercent` or `limitPrice` for one its order would refuse. Once the first is sent it resolves, each close's
   * refusal or lost answer its own `failed` outcome, and the rest still sent; a close whose market reads another lot
   * by the time it is sent (a share split reopened it since the check) is `rejected`, reason `lot-changed`, untaken.
   */
  closeAll(request: PerpsCloseAllRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsCloseAllResult>;
  /**
   * Cancels several resting orders, one signed cancel each, 64 to an exchange, each refused alone. Rejects with a `ReadError`
   * `invalid-argument` with `orderIds` before anything is sent for none, more than an account can rest
   * (`CANCEL_ALL_MAX`, refused before a slot is read), one that is no order's id, or one named twice.
   * Once the first is sent it resolves, each cancel's refusal its own `failed` outcome (`unknown_order` for one that is
   * gone), and the rest still sent.
   */
  cancelAll(request: PerpsCancelAllRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsCancelAllResult>;
  /**
   * Moves collateral between the account's free collateral and the margin of its isolated position in a market, under
   * the agent's signature; no wallet prompt and nothing on chain. `add` takes up to `freeCollateral`; `remove` up to the
   * position's `removableMargin`. Rejects with a `ReadError`: `invalid-argument` naming the field, or `rejected` with
   * the engine's refusal in `detail.serverCode` (`insufficient_margin` past either limit, `margin_mode` where the market
   * holds no isolated position, `nonce_used` for a request the engine has already seen a later one than), or
   * `unavailable` (`stale_mark`, `halted`).
   */
  adjustMargin(request: PerpsMarginRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsAnswered>;
  /**
   * Sets the leverage the account opens and grows its cross position in a market at, under the agent's signature; no
   * wallet prompt and nothing on chain. The account then holds one part in that many of the position's value to open
   * it; what keeps it open is the market's maintenance rate whatever the leverage, and an isolated position is
   * untouched. Raising it always passes; lowering it under an open cross position asks for more margin, which the
   * account must have free. Rejects with a `ReadError`: `invalid-argument` naming the field, for a leverage that is no
   * decimal of at most two places from 1 to the market's `maxLeverage` before anything is signed, or `rejected` with the
   * engine's refusal in `detail.serverCode` (`insufficient_margin`, `bad_leverage`, `nonce_used`, `unknown_market`,
   * `not_authorized`), or `unavailable` (`stale_mark`, `halted`). Read `portfolio` again for what the engine now holds.
   */
  setLeverage(request: PerpsLeverageRequest, agent: PerpsAgentKey, options?: ReadOptions): Promise<PerpsAnswered>;
}
export interface PerpsWalletFundRequest {
  readonly address: string;
  readonly amount: string;
  readonly agentPublicKey: string;
  readonly source?: "wallet";
}
export interface PerpsWalletFundSources { readonly asset: Asset; readonly wallet: string }
export interface PerpsWalletFundPreview {
  readonly request: PerpsWalletFundRequest & { readonly source: "wallet" };
  readonly amount: string;
  readonly asset: Asset;
  readonly balance: { readonly available: string; readonly sufficient: boolean };
  readonly createsAccount: boolean;
  readonly setsAgent: boolean;
  readonly networkFee: string;
  readonly prepared: PreparedPerpsFund;
}
export interface PerpsWalletWithdrawRequest extends PerpsAmountRequest { readonly destination?: "wallet" }
export type PerpsWalletWithdrawPhase = TransactionPhase & { readonly leg: "token-account" | "withdraw" };
export interface PerpsWalletWithdrawOptions { readonly onPhase?: (phase: PerpsWalletWithdrawPhase) => void }
export interface PerpsWalletWithdrawResult extends PerpsResult { readonly tokenAccountTxid: string | null }
