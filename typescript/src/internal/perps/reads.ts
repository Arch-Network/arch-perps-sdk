import { readMultipleAccounts } from "../chain/accounts.js";
import { agentRegistryPda, accountAddress } from "./pda.js";
import { decodePerpsAgentRegistry, MalformedPerpsAgentRegistryError, type PerpsAgentRegistryState, decodePerpsAccount, MalformedPerpsAccountError, type PerpsAccountState } from "./state.js";
import type { PerpsAgents, PerpsAccount, PerpsAccountRequest, PerpsCandle, PerpsCandlesRequest, PerpsDayChange, PerpsDayChangeRequest, PerpsDayVolume, PerpsFill, PerpsFillAction, PerpsFillOutcome, PerpsFundingHistoryRequest, PerpsFundingPayment, PerpsFundingRate, PerpsMarket, PerpsMarketPrices, PerpsMarketTrade, PerpsPrices, PerpsMarketTradesRequest, PerpsOpenOrder, PerpsOrderRecord, PerpsOrderState, PerpsPosition, PerpsTradingAccount, PerpsTradingHistory, PerpsTradingPeriod } from "./core-types.js";
import { decodeAplTokenAccount, MalformedAplAccountError } from "../chain/apl.js";
import { associatedTokenAddress, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID } from "../chain/ata.js";
import { bytesEqual, bytesToHex, hexToBytes } from "../chain/bytes.js";
import type { ChainContext } from "../chain/context.js";
import { parseIdentity } from "../chain/identity.js";
import { validatorReadFailure } from "../chain/read-failure.js";
import { holdRead, sharedRead, type SharedWindow } from "../chain/shared-read.js";
import type { Asset } from "../domain/asset.js";
import { formatRatio, formatScaled, ratioOf } from "../domain/decimal.js";
import { divRound } from "../domain/rounding.js";
import { formatTimestamp, parseTimestamp } from "../domain/timestamp.js";
import { assetOf, tokenBySymbol, type NetworkRegistry } from "./registry.js";
import type { ReadOptions } from "../transport/http.js";
import { PRICES_STREAM, type PerpsApi, type WireAccount, type WireAccountStats, type WireCandle, type WireFill, type WireFundingPayment, type WireMarket, type WireOrderRecord, type WirePrice, type WireTradingPeriod, type WireRestingOrder } from "./api.js";
import { CANDLE_INTERVALS, CANDLES_LIMIT_MAX, FUNDING_LIMIT_MAX, MARKET_TRADES_LIMIT_MAX, MARKETS_MAX } from "./constants.js";
import { invalid, malformed, notConfigured, perpsFailure } from "./errors.js";
import type { PerpsKeys } from "./instructions.js";
import { atomsOfPrice, lotsOfSize, lotsPerUnitOf, marginBehindAtoms, marketUnits, maxLeverageHundredths, moneyOfAtoms, priceOfAtoms, returnOnMarginHundredths, sizeOfLots, type MarketUnits } from "./math.js";

export interface PerpsDeps {
  readonly chain: ChainContext;
  readonly registry: NetworkRegistry;
  /** `null` without the `perps` upstream. */
  readonly api: PerpsApi | null;
}

/** The registry's deployment as the bytes the instructions and the signatures take. */
export interface Deployment {
  readonly keys: PerpsKeys;
  readonly programId: string;
  readonly exchange: string;
  readonly mint: Uint8Array;
  readonly asset: Asset;
}

/** Rejects `unavailable` / `not-configured` where the registry names no deployment, or names a collateral it holds no token for. */
export function deploymentOf(registry: NetworkRegistry): Deployment {
  const perps = registry.perps;
  if (perps == null) throw notConfigured(`${registry.networkId} has no perps deployment`);
  const token = tokenBySymbol(registry, perps.collateralToken);
  if (token === undefined) throw notConfigured(`the registry holds no token ${perps.collateralToken} for the perps collateral`);
  return { keys: { programId: hexToBytes(perps.programId), exchange: hexToBytes(perps.exchange) }, programId: perps.programId.toLowerCase(), exchange: perps.exchange.toLowerCase(), mint: hexToBytes(token.mint), asset: assetOf(token) };
}

export function apiOf(deps: PerpsDeps): PerpsApi {
  if (deps.api === null) throw notConfigured("no perps upstream configured");
  return deps.api;
}

export function ownerOf(value: unknown): Uint8Array {
  const key = typeof value === "string" ? parseIdentity(value) : null;
  if (key === null) throw invalid("address", "is not a wallet identity (64 hex characters or base58)");
  if (key.every((byte) => byte === 0)) throw invalid("address", "is the zero key, which owns no account");
  return key;
}

/** The latest instant a `Date` holds: a time past it, which a registration that never lapses may state, reads as this one. */
const MAX_DATE_MS = 8_640_000_000_000_000n;

export function instantOf(ms: bigint): string {
  return formatTimestamp(Number(ms > MAX_DATE_MS ? MAX_DATE_MS : ms < -MAX_DATE_MS ? -MAX_DATE_MS : ms));
}

export interface OwnerState {
  readonly owner: Uint8Array;
  readonly address: Uint8Array;
  /** `null` until `CreateAccount` has run for the owner. */
  readonly account: PerpsAccountState | null;
  readonly tokenAccount: Uint8Array;
  readonly tokenAccountExists: boolean;
  /** The collateral the owner's token account holds; `0n` where it does not exist. */
  readonly walletAtoms: bigint;
}

type HeldAccount = Awaited<ReturnType<typeof readMultipleAccounts>>[number];

const broken = (what: string): Error => perpsFailure("malformed-response", { reason: what }, what);

/** The owner's collateral account as the validator holds it at its derived address; `null` until `CreateAccount` has run. */
function collateralAccountOf(deployment: Deployment, owner: Uint8Array, held: HeldAccount | null): PerpsAccountState | null {
  if (held === null) return null;
  if (!bytesEqual(held.owner, deployment.keys.programId)) throw broken("the collateral account's address is held by another program");
  let account: PerpsAccountState;
  try {
    account = decodePerpsAccount(held.data);
  } catch (error) {
    if (error instanceof MalformedPerpsAccountError) throw broken(error.message);
    throw error;
  }
  if (!bytesEqual(account.exchange, deployment.keys.exchange) || !bytesEqual(account.owner, owner)) throw broken("the collateral account names another exchange or owner");
  return account;
}

/**
 * The owner's collateral account alone, for a reader that needs its balance and nothing of the wallet's own tokens: a
 * token account it cannot read is no reason the collateral is unread.
 */
export async function readCollateralAccount(chain: ChainContext, deployment: Deployment, owner: Uint8Array, options: ReadOptions = {}): Promise<{ readonly address: Uint8Array; readonly account: PerpsAccountState | null }> {
  const address = accountAddress(deployment.keys.programId, deployment.keys.exchange, owner);
  let held: Awaited<ReturnType<typeof readMultipleAccounts>>;
  try {
    held = await readMultipleAccounts(chain.node, [address], options);
  } catch (error) {
    throw validatorReadFailure("perps account", error, options.signal);
  }
  return { address, account: collateralAccountOf(deployment, owner, held[0] ?? null) };
}

/** The owner's collateral account and token account from the validator, whose absence is confirmed rather than a cache miss. */
export async function readOwnerState(chain: ChainContext, deployment: Deployment, owner: Uint8Array, options: ReadOptions = {}): Promise<OwnerState> {
  const address = accountAddress(deployment.keys.programId, deployment.keys.exchange, owner);
  const tokenAccount = associatedTokenAddress(owner, deployment.mint);
  let held: Awaited<ReturnType<typeof readMultipleAccounts>>;
  try {
    held = await readMultipleAccounts(chain.node, [address, tokenAccount], options);
  } catch (error) {
    throw validatorReadFailure("perps account", error, options.signal);
  }
  const [accountInfo = null, tokenInfo = null] = held;
  const account = collateralAccountOf(deployment, owner, accountInfo);
  let walletAtoms = 0n;
  // An account at the derived address owned by another program holds nothing the token program can move.
  if (tokenInfo !== null && bytesEqual(tokenInfo.owner, TOKEN_PROGRAM_ID)) {
    try {
      const token = decodeAplTokenAccount(tokenInfo.data);
      if (!bytesEqual(token.mint, deployment.mint)) throw broken("the owner's token account holds another mint");
      walletAtoms = token.amount;
    } catch (error) {
      if (error instanceof MalformedAplAccountError) throw broken(error.message);
      throw error;
    }
  }
  return { owner, address, account, tokenAccount, tokenAccountExists: tokenInfo !== null, walletAtoms };
}

/** The agent the chain holds for the account, or `null` where none is set. */
export function registeredAgent(account: PerpsAccountState | null): { readonly key: Uint8Array; readonly expiresAt: bigint } | null {
  return account === null || account.agent.every((byte) => byte === 0) ? null : { key: account.agent, expiresAt: account.agentExpiresAt };
}

export async function readAgentRegistry(chain: ChainContext, deployment: Deployment, owner: Uint8Array, options: ReadOptions): Promise<PerpsAgentRegistryState | null> {
  const pda = agentRegistryPda(deployment.keys.programId, deployment.keys.exchange, owner);
  let held: Awaited<ReturnType<typeof readMultipleAccounts>>[number];
  try {
    [held = null] = await readMultipleAccounts(chain.node, [pda.address], options);
  } catch (error) {
    throw validatorReadFailure("perps agent registry", error, options.signal);
  }
  if (held === null) return null;
  if (bytesEqual(held.owner, SYSTEM_PROGRAM_ID) && !held.is_executable && held.data.length === 0) return null;
  if (!bytesEqual(held.owner, deployment.keys.programId) || held.is_executable) throw broken("the agent registry is not a non-executable perps account");
  let registry: PerpsAgentRegistryState;
  try {
    registry = decodePerpsAgentRegistry(held.data);
  } catch (error) {
    if (error instanceof MalformedPerpsAgentRegistryError) throw broken(error.message);
    throw error;
  }
  if (!bytesEqual(registry.exchange, deployment.keys.exchange) || !bytesEqual(registry.owner, owner) || registry.bump !== pda.bump) throw broken("the agent registry names another owner, exchange or PDA bump");
  return registry;
}

export async function readAgents(deps: PerpsDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<PerpsAgents> {
  deploymentOf(deps.registry);
  const owner = bytesToHex(ownerOf(request.address));
  const wire = await apiOf(deps).agents(owner, options);
  if (wire.account !== owner) throw malformed("/v1/agents", "account", "names another owner");
  const source = (grant: { readonly expiresAt: bigint; readonly expired: boolean } | null) => grant === null ? null : { expiresAt: instantOf(grant.expiresAt * 1000n), expired: grant.expired };
  return {
    owner,
    agents: wire.agents.map((agent) => ({ publicKey: agent.publicKey, legacy: source(agent.legacy), additional: source(agent.additional), authorized: agent.authorized })),
    observation: wire.observation === null ? null : { fromHeight: wire.observation.before.toString(), throughHeight: wire.observation.after.toString(), observedAt: instantOf(wire.observation.atMs) },
    checkedAt: instantOf(wire.checkedAtMs),
    ready: wire.ready,
    legacyObserved: wire.legacyObserved,
    registry: wire.registry,
    conflictHeight: wire.conflictHeight?.toString() ?? null,
  };
}

export function accountOf(deployment: Deployment, state: OwnerState, nowMs: number): PerpsAccount {
  const now = BigInt(Math.floor(nowMs / 1000));
  const agent = registeredAgent(state.account);
  const pending = state.account === null || state.account.pendingWithdraw === 0n ? null : state.account;
  return {
    owner: bytesToHex(state.owner),
    address: bytesToHex(state.address),
    exists: state.account !== null,
    balance: formatScaled(state.account?.balance ?? 0n, deployment.asset.decimals),
    agent: agent === null ? null : { publicKey: bytesToHex(agent.key), expiresAt: instantOf(agent.expiresAt * 1000n), expired: agent.expiresAt <= now },
    pendingExit: pending === null ? null : { amount: formatScaled(pending.pendingWithdraw, deployment.asset.decimals), readyAt: instantOf(pending.pendingWithdrawReadyAt * 1000n), ready: pending.pendingWithdrawReadyAt <= now },
  };
}

/** A market as the engine serves it, with the units its figures convert through. */
export interface MarketState {
  readonly wire: WireMarket;
  readonly units: MarketUnits;
}

export async function readMarkets(deps: PerpsDeps, deployment: Deployment, options: ReadOptions): Promise<readonly MarketState[]> {
  const markets = await apiOf(deps).markets(options);
  return markets.map((wire) => {
    const units = marketUnits(wire.lotsPerUnit, deployment.asset.decimals);
    if (units === null) throw malformed("/v1/markets", "lots_per_unit", "is no divisor of a power of ten, so a lot is no exact decimal of a unit");
    return { wire, units };
  });
}

export function perpsDayVolumeOf(deployment: Deployment, markets: readonly MarketState[], nowMs: number): PerpsDayVolume {
  const counted = markets.flatMap(({ wire }) => (wire.volume24h === null ? [] : [{ id: wire.market, symbol: wire.symbol, atoms: wire.volume24h }]));
  const total = counted.reduce((sum, market) => sum + market.atoms, 0n);
  const traded = counted.filter((market) => market.atoms > 0n).sort((a, b) => (a.atoms === b.atoms ? a.id - b.id : a.atoms > b.atoms ? -1 : 1));
  return {
    collateral: deployment.asset,
    total: counted.length === 0 ? null : formatScaled(total, deployment.asset.decimals),
    markets: traded.map((market) => ({ id: market.id, symbol: market.symbol, volume: formatScaled(market.atoms, deployment.asset.decimals) })),
    uncounted: markets.length - counted.length,
    observedAt: formatTimestamp(nowMs),
  };
}

// A screen's reads each need the list: its prices, a chart's units, an account's and a fill's markets. One request
// serves those that ask while it is out, for two seconds at most (one refresh, so a request that hangs does not hold
// every read to its own timeout), and for half a second after it answers: half the engine's tick. From the answer and
// not the start, since the request itself takes longer than that and the reads that wait for it ask once it is in.
// An order is no chain transaction, so it does not empty this as the runner does: the account's marks, margins and
// profit are the engine's own in `v1/account`, and the list gives it units, symbols and margin rates alone.
export const MARKETS_SHARED_MS = 500;
const MARKETS_SHARED: SharedWindow = { settledMs: MARKETS_SHARED_MS, inFlightMs: 2_000, fromAnswer: true };

// A cross market order with no take-profit or stop-loss prices against the list a screen read a moment ago rather than
// asking again before it is sent: the press is then one exchange with the engine. What it takes from the list is the
// units and which standing tier covers the size: an order past the tiers is refused `no_quote` before any fill, and
// asks for a quote. The limit it signs is the caller's reference, never the list's. The units hold until a split's
// reopening, which the engine declares from its configuration before the market closes, so a market whose held entry
// states a split is read anew. The mark is not taken from it: an isolated order's margin and an exit's side are.
// Longer than the desk's two-second poll and the read itself, so a press while a screen polls finds one.
export const PRESS_MARKETS_MS = 3_000;
const PRESS_MARKETS: SharedWindow = { settledMs: PRESS_MARKETS_MS, inFlightMs: 2_000, fromAnswer: true };

const sharedMarketsKey = (deployment: Deployment): string => `perps:markets:${deployment.exchange}`;
const pressMarketsKey = (deployment: Deployment): string => `perps:markets:press:${deployment.exchange}`;

/** `readMarkets`, shared between the reads a screen polls. A limit order or a stop prices against its own read. */
export async function readSharedMarkets(deps: PerpsDeps, deployment: Deployment, options: ReadOptions): Promise<readonly MarketState[]> {
  const held = (markets: readonly MarketState[]): void => holdRead(deps.chain, pressMarketsKey(deployment), markets, PRESS_MARKETS);
  try {
    return await sharedRead(deps.chain, sharedMarketsKey(deployment), options, () => readMarkets(deps, deployment, {}), MARKETS_SHARED, held);
  } catch (error) {
    // The shared read rejects an aborted caller with the platform's shape; a perps read's abort is a kind.
    if (options.signal?.aborted === true) throw perpsFailure("aborted", {}, "read aborted");
    throw error;
  }
}

/**
 * The list a cross market order prices against: one read within `PRESS_MARKETS_MS`, else the shared read, joined or
 * asked; read anew where it states a split for a market in `named`.
 */
export async function readPressMarkets(deps: PerpsDeps, deployment: Deployment, named: readonly unknown[], options: ReadOptions): Promise<readonly MarketState[]> {
  let markets: readonly MarketState[];
  try {
    markets = await sharedRead(deps.chain, pressMarketsKey(deployment), options, () => readSharedMarkets(deps, deployment, {}), PRESS_MARKETS);
  } catch (error) {
    if (options.signal?.aborted === true) throw perpsFailure("aborted", {}, "read aborted");
    throw error;
  }
  return markets.some((market) => market.wire.split !== null && named.includes(market.wire.market)) ? readMarkets(deps, deployment, options) : markets;
}

export function marketNamed(markets: readonly MarketState[], id: unknown): MarketState {
  const market = typeof id === "number" ? markets.find((candidate) => candidate.wire.market === id) : undefined;
  if (market === undefined) throw invalid("market", "names no market the engine lists");
  return market;
}

const HOURS_PER_YEAR = 8_760n;

function percentOfPpm(ppm: bigint): string {
  return formatScaled(ppm, 4);
}

/** A market's underlying: its symbol without the `-PERP` suffix. */
function baseSymbolOf(symbol: string): string {
  return symbol.endsWith("-PERP") ? symbol.slice(0, -"-PERP".length) : symbol;
}

export function marketOf(deployment: Deployment, state: MarketState, nowMs: number): PerpsMarket {
  const { wire, units } = state;
  const price = (atoms: bigint): string => priceOfAtoms(atoms, units);
  const size = (lots: bigint): string => sizeOfLots(lots, units);
  const [top] = wire.levels;
  return {
    id: wire.market,
    symbol: wire.symbol,
    baseSymbol: baseSymbolOf(wire.symbol),
    collateral: deployment.asset,
    indexPrice: price(wire.indexPrice),
    markPrice: price(wire.markPrice),
    markAt: instantOf(BigInt(wire.markAtMs)),
    bid: top === undefined ? null : price(top.bid),
    ask: top === undefined ? null : price(top.ask),
    tiers: wire.levels.map((level) => ({ maxSize: size(level.maxLots), bid: price(level.bid), ask: price(level.ask) })),
    fundingRatePercentPerHour: percentOfPpm(wire.fundingRatePpmPerHour),
    fundingRatePercentPer8Hours: percentOfPpm(wire.fundingRatePpmPerHour * 8n),
    fundingRatePercentPerYear: percentOfPpm(wire.fundingRatePpmPerHour * HOURS_PER_YEAR),
    initialMarginPercent: percentOfPpm(wire.initialMarginPpm),
    maintenanceMarginPercent: percentOfPpm(wire.maintenanceMarginPpm),
    maxLeverage: formatScaled(maxLeverageHundredths(wire.initialMarginPpm), 2),
    longOpenInterest: size(wire.longLots),
    shortOpenInterest: size(wire.shortLots),
    openInterestValue: moneyOfAtoms((wire.longLots + wire.shortLots) * wire.indexPrice, units),
    volume24h: wire.volume24h === null ? null : moneyOfAtoms(wire.volume24h, units),
    change24h: changeOf(state, wire.day === null ? null : { price: wire.day.open, atMs: wire.day.openAtMs }, nowMs),
    high24h: wire.day === null ? null : price(wire.day.high),
    low24h: wire.day === null ? null : price(wire.day.low),
    takerFeePercent: wire.takerFeePpm === null ? null : percentOfPpm(wire.takerFeePpm),
    liquidationFeePercent: wire.liquidationFeePpm === null ? null : percentOfPpm(wire.liquidationFeePpm),
    maxOrderSize: size(wire.maxOrderLots),
    maxPositionSize: size(wire.maxPositionLots),
    lotSize: size(1n),
    split:
      wire.split === null
        ? null
        : {
            closesAt: instantOf(BigInt(wire.split.closeAtMs)),
            reopensAt: instantOf(BigInt(wire.split.reopenAtMs)),
            sharesAfter: wire.split.sharesAfter.toString(),
            sharesBefore: wire.split.sharesBefore.toString(),
            closed: wire.split.closed,
          },
  };
}

/** The `prices` stream's markets in the collateral per unit, each through the lot it is stated in. */
export function pricesOf(deployment: Deployment, wire: readonly WirePrice[]): readonly PerpsMarketPrices[] {
  return wire.map((price) => {
    const units = marketUnits(price.lotsPerUnit, deployment.asset.decimals);
    if (units === null) throw malformed(PRICES_STREAM, "lots_per_unit", "is no divisor of a power of ten, so a lot is no exact decimal of a unit");
    return {
      market: price.market,
      lotSize: sizeOfLots(1n, units),
      indexPrice: priceOfAtoms(price.indexPrice, units),
      markPrice: priceOfAtoms(price.markPrice, units),
      markAt: instantOf(BigInt(price.markAtMs)),
      fundingRatePercentPerHour: percentOfPpm(price.fundingRatePpmPerHour),
      fundingRatePercentPer8Hours: percentOfPpm(price.fundingRatePpmPerHour * 8n),
      fundingRatePercentPerYear: percentOfPpm(price.fundingRatePpmPerHour * HOURS_PER_YEAR),
    };
  });
}

/**
 * `held` with each market of `update` whose mark is newer than the one held, or that none is held for. One entry a
 * market the engine can index (`MARKETS_MAX`), so what a caller keeps for its life is bounded.
 */
export function mergePerpsPrices(held: PerpsPrices | null, update: readonly PerpsMarketPrices[]): PerpsPrices {
  const merged: Record<string, PerpsMarketPrices> = { ...held };
  for (const price of update) {
    if (!Number.isInteger(price.market) || price.market < 0 || price.market >= MARKETS_MAX) continue;
    const kept = merged[String(price.market)];
    if (kept === undefined || isLater(price.markAt, kept.markAt)) merged[String(price.market)] = price;
  }
  return merged;
}

function isLater(at: string, than: string): boolean {
  const atMs = parseTimestamp(at);
  const thanMs = parseTimestamp(than);
  return atMs !== null && (thanMs === null || atMs > thanMs);
}

/**
 * Whether a streamed price can stand for the market as listed: marked later, in the same lot, and before a declared
 * split's reopening, after which a price is on the new shares whatever the lot (a split can keep the lots per share).
 */
function appliesTo(market: PerpsMarket, price: PerpsMarketPrices | undefined): price is PerpsMarketPrices {
  if (price === undefined || price.lotSize !== market.lotSize || !isLater(price.markAt, market.markAt)) return false;
  return market.split === null || isLater(market.split.reopensAt, price.markAt);
}

/**
 * A market's last streamed mark this far behind the stream's newest has stopped ticking: the engine ticks every market
 * with a fresh price about a second apart and leaves out one whose feed is stale. Measured between the engine's own
 * marks, so no device clock enters it.
 */
export const PRICES_STOPPED_MS = 10_000;

/**
 * Whether every market has a streamed price `marketAtPrices` takes and is still ticking (`PRICES_STOPPED_MS`): then a
 * failed read of the list leaves none of its prices behind. A stream that stopped altogether is the app's to notice by
 * its silence.
 */
export function pricesCover(markets: readonly PerpsMarket[], prices: PerpsPrices): boolean {
  const newestMs = Math.max(...Object.values(prices).map((price) => parseTimestamp(price.markAt) ?? Number.NEGATIVE_INFINITY));
  return markets.every((market) => {
    const price = prices[String(market.id)];
    const markedMs = price === undefined ? null : parseTimestamp(price.markAt);
    return appliesTo(market, price) && markedMs !== null && newestMs - markedMs <= PRICES_STOPPED_MS;
  });
}

/**
 * The market at streamed prices marked later than the ones it was read at, in the same lot and before a declared
 * split's reopening: its index, mark and funding rate, and the two figures that follow the index, the open interest's
 * value and the day's move, as `marketOf` states them. Everything else stays as read. A market no price applies to
 * keeps its figures, its day's move dropped once its mark is a quarter of an hour old on `nowMs`, as `marketOf` drops
 * it, and the move is dropped too once the day's anchor the list read is more than a quarter of an hour further back
 * than a day before the price.
 */
export function marketAtPrices(market: PerpsMarket, price: PerpsMarketPrices | undefined, nowMs: number): PerpsMarket {
  if (!appliesTo(market, price)) {
    const markedMs = parseTimestamp(market.markAt);
    return market.change24h !== null && (markedMs === null || nowMs - markedMs > QUARTER_HOUR_MS) ? { ...market, change24h: null } : market;
  }
  const lotsPerUnit = lotsPerUnitOf(price.lotSize);
  const units = lotsPerUnit === null ? null : marketUnits(lotsPerUnit, market.collateral.decimals);
  const markAtMs = parseTimestamp(price.markAt);
  if (units === null || markAtMs === null) return market;
  const index = atomsOfPrice(price.indexPrice, units, "floor");
  const long = lotsOfSize(market.longOpenInterest, units);
  const short = lotsOfSize(market.shortOpenInterest, units);
  if (index === null || long === null || short === null) return market;
  return {
    ...market,
    indexPrice: price.indexPrice,
    markPrice: price.markPrice,
    markAt: price.markAt,
    fundingRatePercentPerHour: price.fundingRatePercentPerHour,
    fundingRatePercentPer8Hours: price.fundingRatePercentPer8Hours,
    fundingRatePercentPerYear: price.fundingRatePercentPerYear,
    openInterestValue: moneyOfAtoms((long + short) * index, units),
    change24h: changeAt(index, markAtMs, units, dayAnchorOf(market.change24h, units, markAtMs), nowMs),
  };
}

function dayAnchorOf(change: PerpsDayChange | null, units: MarketUnits, markAtMs: number): DayAnchor | null {
  if (change === null) return null;
  const price = atomsOfPrice(change.price, units, "floor");
  const atMs = parseTimestamp(change.from);
  return price === null || atMs === null || markAtMs - atMs > DAY_MS + QUARTER_HOUR_MS ? null : { price, atMs };
}

/** A market's index-price candles, each price and what traded in it converted through the market's own units, which the markets read beside them states. */
export async function readCandles(deps: PerpsDeps, request: PerpsCandlesRequest, options: ReadOptions = {}): Promise<readonly PerpsCandle[]> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const market: unknown = request.market;
  const limit: unknown = request.limit;
  if (typeof market !== "number" || !Number.isSafeInteger(market) || market < 0) throw invalid("market", "is not a market's id");
  const interval = CANDLE_INTERVALS.find((width) => width === request.interval);
  if (interval === undefined) throw invalid("interval", `is none of ${CANDLE_INTERVALS.join(", ")}`);
  if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > CANDLES_LIMIT_MAX)) throw invalid("limit", `is not a whole number from 1 to ${String(CANDLES_LIMIT_MAX)}`);
  const before: unknown = request.before;
  // The engine's times are Unix milliseconds, unsigned.
  const beforeMs = typeof before === "string" ? parseTimestamp(before) : null;
  if (before !== undefined && (beforeMs === null || beforeMs < 0)) throw invalid("before", "is not an RFC 3339 instant from 1970 on");
  const [markets, candles] = await Promise.all([readSharedMarkets(deps, deployment, options), api.candles(market, interval, { limit, beforeMs: beforeMs ?? undefined }, options)]);
  const { units } = marketNamed(markets, market);
  return candles.map((candle) => ({
    time: instantOf(BigInt(candle.timeMs)),
    open: priceOfAtoms(candle.open, units),
    high: priceOfAtoms(candle.high, units),
    low: priceOfAtoms(candle.low, units),
    close: priceOfAtoms(candle.close, units),
    volume: candle.volume === null ? null : moneyOfAtoms(candle.volume, units),
  }));
}

const DAY_MS = 86_400_000;
const QUARTER_HOUR_MS = 900_000;
/** The quarter-hour candle a day before the index's is 96 behind the forming one; one more either side covers a boundary crossed between the two requests. */
const DAY_CHANGE_CANDLES = 98;

/** The index against a price it stood at a day before: none without an index or that price, or once the feed has stopped, the index more than a quarter of an hour behind the SDK's clock. */
function changeOf({ wire, units }: MarketState, from: DayAnchor | null, nowMs: number): PerpsDayChange | null {
  return changeAt(wire.indexPrice, wire.markAtMs, units, from, nowMs);
}

interface DayAnchor {
  readonly price: bigint;
  readonly atMs: number;
}

function changeAt(indexPrice: bigint, markAtMs: number, units: MarketUnits, from: DayAnchor | null, nowMs: number): PerpsDayChange | null {
  if (indexPrice <= 0n || nowMs - markAtMs > QUARTER_HOUR_MS || from === null || from.price <= 0n) return null;
  const move = indexPrice - from.price;
  return {
    from: instantOf(BigInt(from.atMs)),
    price: priceOfAtoms(from.price, units),
    move: priceOfAtoms(move, units),
    percent: formatRatio(move * 100n, from.price, 2, "half-up"),
  };
}

function dayChangeOf(state: MarketState, quarterHours: readonly WireCandle[], nowMs: number): PerpsDayChange | null {
  const { markAtMs } = state.wire;
  const fromMs = markAtMs - (markAtMs % QUARTER_HOUR_MS) - DAY_MS;
  const anchor = quarterHours.find((candle) => candle.timeMs === fromMs);
  return changeOf(state, anchor === undefined ? null : { price: anchor.close, atMs: anchor.timeMs }, nowMs);
}

export async function readDayChange(deps: PerpsDeps, request: PerpsDayChangeRequest, options: ReadOptions = {}): Promise<PerpsDayChange | null> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const market: unknown = request.market;
  if (typeof market !== "number" || !Number.isSafeInteger(market) || market < 0) throw invalid("market", "is not a market's id");
  const [markets, candles] = await Promise.all([readSharedMarkets(deps, deployment, options), api.candles(market, "15m", { limit: DAY_CHANGE_CANDLES, beforeMs: undefined }, options)]);
  return dayChangeOf(marketNamed(markets, market), candles, deps.chain.clock());
}

export async function readFundingHistory(deps: PerpsDeps, request: PerpsFundingHistoryRequest, options: ReadOptions = {}): Promise<readonly PerpsFundingRate[]> {
  deploymentOf(deps.registry);
  const api = apiOf(deps);
  const market: unknown = request.market;
  const limit: unknown = request.limit;
  if (typeof market !== "number" || !Number.isSafeInteger(market) || market < 0) throw invalid("market", "is not a market's id");
  if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > FUNDING_LIMIT_MAX)) throw invalid("limit", `is not a whole number from 1 to ${String(FUNDING_LIMIT_MAX)}`);
  return (await api.funding(market, limit, options)).map((reading) => ({
    time: instantOf(BigInt(reading.timeMs)),
    percentPerHour: percentOfPpm(reading.ratePpmPerHour),
    percentPer8Hours: percentOfPpm(reading.ratePpmPerHour * 8n),
    percentPerYear: percentOfPpm(reading.ratePpmPerHour * HOURS_PER_YEAR),
  }));
}

/** The account's trading by the hour, read by the owner's key alone: the route asks for no agent. */
export async function readTradingHistory(deps: PerpsDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<PerpsTradingHistory> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const account = bytesToHex(ownerOf(request.address));
  return tradingHistoryOf(deployment.asset, await api.accountStats(account, options));
}

export async function readMarketTrades(deps: PerpsDeps, request: PerpsMarketTradesRequest, options: ReadOptions = {}): Promise<readonly PerpsMarketTrade[]> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const market: unknown = request.market;
  const limit: unknown = request.limit;
  if (typeof market !== "number" || !Number.isSafeInteger(market) || market < 0) throw invalid("market", "is not a market's id");
  if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > MARKET_TRADES_LIMIT_MAX)) throw invalid("limit", `is not a whole number from 1 to ${String(MARKET_TRADES_LIMIT_MAX)}`);
  const tape = await api.trades(market, limit, options);
  // The lot the engine states with the prints, under the lock a split changes it under: never the list's, read apart.
  const units = marketUnits(tape.lotsPerUnit, deployment.asset.decimals);
  if (units === null) throw malformed("/v1/trades", "lots_per_unit", "is no divisor of a power of ten, so a lot is no exact decimal of a unit");
  if (tape.prints.some((print) => print.market !== market)) throw malformed("/v1/trades", "trades[].market", "is not the market asked for");
  const readAt = Math.floor(deps.chain.clock());
  return tape.prints.map((print) => ({
    id: print.id.toString(),
    time: instantOf(BigInt(print.timeMs)),
    side: print.side,
    size: sizeOfLots(print.lots, units),
    price: priceOfAtoms(print.price, units),
    notional: moneyOfAtoms(print.lots * print.price, units),
    ageMs: Math.max(0, readAt - print.timeMs),
  }));
}

/** The market a row of the account's names; the engine lists every market it holds a position, an order or a fill in. */
function marketOfRow(markets: readonly MarketState[], route: string, index: number): MarketState {
  const market = markets.find((candidate) => candidate.wire.market === index);
  if (market === undefined) throw malformed(route, "market", "names a market the engine does not list");
  return market;
}

function positionOf(markets: readonly MarketState[], leverage: WireAccount["leverage"], position: WireAccount["positions"][number]): PerpsPosition {
  const { wire, units } = marketOfRow(markets, "/v1/account", position.market);
  const lots = position.size < 0n ? -position.size : position.size;
  const notional = lots * position.markPrice;
  const set = leverage.find((entry) => entry.market === position.market)?.hundredths ?? null;
  const behind = marginBehindAtoms(position, lots * position.entryPrice, wire.initialMarginPpm, set);
  const returned = behind === null ? null : returnOnMarginHundredths(position.unrealizedPnl, behind);
  return {
    market: wire.market,
    symbol: wire.symbol,
    baseSymbol: baseSymbolOf(wire.symbol),
    side: position.size < 0n ? "short" : "long",
    size: sizeOfLots(lots, units),
    entryPrice: priceOfAtoms(position.entryPrice, units),
    markPrice: priceOfAtoms(position.markPrice, units),
    unrealizedPnl: moneyOfAtoms(position.unrealizedPnl, units),
    returnOnMarginPercent: returned === null ? null : formatScaled(returned, 2),
    marginBehind: behind === null ? null : moneyOfAtoms(behind, units),
    notional: moneyOfAtoms(notional, units),
    marginMode: position.isolated ? "isolated" : "cross",
    margin: moneyOfAtoms(position.margin, units),
    leverage: position.isolated && position.margin > 0n ? formatScaled(divRound(notional * 100n, position.margin, "half-up"), 2) : null,
    liquidationPrice: position.liquidationPrice === null ? null : priceOfAtoms(position.liquidationPrice, units),
    removableMargin: moneyOfAtoms(position.removableMargin, units),
    trade:
      position.trade === null
        ? null
        : {
            openedAt: instantOf(BigInt(position.trade.openedMs)),
            openedFillId: position.trade.openedFillId.toString(),
            lastFillId: position.trade.lastFillId.toString(),
            realizedPnl: moneyOfAtoms(position.trade.realizedPnl, units),
            feesPaid: moneyOfAtoms(position.trade.feesPaid, units),
            fundingReceived: moneyOfAtoms(position.trade.fundingReceived, units),
          },
  };
}

function openOrderOf(markets: readonly MarketState[], order: WireRestingOrder): PerpsOpenOrder {
  const { wire, units } = marketOfRow(markets, "/v1/account", order.market);
  return {
    id: order.id.toString(),
    market: wire.market,
    symbol: wire.symbol,
    side: order.side,
    type: order.triggerPrice === null ? "limit" : "stop",
    size: sizeOfLots(order.lots, units),
    remaining: sizeOfLots(order.remaining, units),
    limitPrice: order.limitPrice === 0n ? null : priceOfAtoms(order.limitPrice, units),
    triggerPrice: order.triggerPrice === null ? null : priceOfAtoms(order.triggerPrice, units),
    triggerDirection: order.triggerAbove === null ? null : order.triggerAbove ? "above" : "below",
    reduceOnly: order.reduceOnly,
    triggered: order.triggered,
    placedAt: instantOf(BigInt(order.placedAtMs)),
    expiresAt: instantOf(BigInt(order.expiresAtMs)),
    ...exitsOf(order, units),
    bracketed: order.bracket !== null,
  };
}

/** A buy's take-profit fires on a rising mark and a sell's on a falling one; each stop-loss the other way. */
function exitsOf(order: WireRestingOrder, units: MarketState["units"]): Pick<PerpsOpenOrder, "takeProfit" | "stopLoss"> {
  const at = (profit: boolean): string | null => {
    const exit = order.exits.find((each) => each.triggerAbove === (profit === (order.side === "buy")));
    return exit === undefined ? null : priceOfAtoms(exit.triggerPrice, units);
  };
  return { takeProfit: at(true), stopLoss: at(false) };
}

/**
 * Whether the key with this public key is the agent the chain's account holds, unexpired on the clock the account was
 * read on: what `portfolio` states as `agentAuthorized`, for a later reading of the account alone. `false` with no key.
 */
export function perpsAgentAuthorized(account: Pick<PerpsAccount, "agent">, publicKey: string | null): boolean {
  return publicKey !== null && account.agent !== null && !account.agent.expired && account.agent.publicKey === publicKey;
}

/**
 * What an account can put behind a new order, add to a position's margin or withdraw: `freeCollateral`, and nothing
 * where it is below zero, which the engine states for an account whose positions ask for more than backs them
 * (`free_collateral`, `perps/crates/engine/src/risk.rs`). `freeCollateral` itself stays signed: the cross liquidation
 * estimate counts what backs the positions from it.
 */
export function perpsAvailable(freeCollateral: string): string {
  return ratioOf(freeCollateral).n <= 0n ? "0" : freeCollateral;
}

export function tradingAccountOf(deployment: Deployment, markets: readonly MarketState[], account: WireAccount): PerpsTradingAccount {
  const money = (atoms: bigint): string => formatScaled(atoms, deployment.asset.decimals);
  // A position the account has closed stays listed at size zero until the next settlement.
  const open = account.positions.filter((position) => position.size !== 0n);
  const backing = account.freeCollateral + account.initialMargin;
  const marginRatio = account.maintenanceMargin <= 0n ? "0" : backing <= 0n ? null : formatScaled(divRound(account.maintenanceMargin * 10_000n, backing, "ceil"), 2);
  return {
    equity: money(account.equity),
    freeCollateral: money(account.freeCollateral),
    initialMargin: money(account.initialMargin),
    maintenanceMargin: money(account.maintenanceMargin),
    isolatedMargin: money(open.reduce((sum, position) => sum + position.margin, 0n)),
    unrealizedPnl: money(open.reduce((sum, position) => sum + position.unrealizedPnl, 0n)),
    marginRatio,
    unsettled: money(account.pending),
    positions: open.map((position) => positionOf(markets, account.leverage, position)),
    orders: account.orders.map((order) => openOrderOf(markets, order)),
    leverage: Object.fromEntries(account.leverage.map((set) => [set.market, formatScaled(set.hundredths, 2)])),
  };
}

export function fillOf(market: MarketState, fill: WireFill): PerpsFill {
  const { wire, units } = market;
  const lots = fill.lots < 0n ? -fill.lots : fill.lots;
  return {
    id: fill.id.toString(),
    time: instantOf(BigInt(fill.timeMs)),
    market: wire.market,
    symbol: wire.symbol,
    side: fill.lots < 0n ? "sell" : "buy",
    size: sizeOfLots(lots, units),
    price: priceOfAtoms(fill.price, units),
    notional: moneyOfAtoms(lots * fill.price, units),
    kind: fill.kind,
    orderId: fill.orderId === null ? null : fill.orderId.toString(),
    indexPrice: priceOfAtoms(fill.indexPrice, units),
    isolatedMargin: moneyOfAtoms(fill.isolatedMargin, units),
    outcome: fill.outcome === null ? null : fillOutcomeOf(fill.outcome, fill.lots, units),
  };
}

function fillActionOf(before: bigint, lots: bigint): PerpsFillAction {
  if (before === 0n) return "open";
  if (before < 0n === lots < 0n) return "add";
  const after = before + lots;
  return after === 0n ? "close" : after < 0n === before < 0n ? "reduce" : "flip";
}

function fillOutcomeOf(outcome: NonNullable<WireFill["outcome"]>, lots: bigint, units: MarketUnits): PerpsFillOutcome {
  const held = outcome.positionBefore < 0n ? -outcome.positionBefore : outcome.positionBefore;
  return {
    action: fillActionOf(outcome.positionBefore, lots),
    before: held === 0n ? null : { side: outcome.positionBefore < 0n ? "short" : "long", size: sizeOfLots(held, units), entryPrice: priceOfAtoms(outcome.entryPrice ?? 0n, units) },
    closedPnl: moneyOfAtoms(outcome.closedPnl, units),
    fee: moneyOfAtoms(outcome.fee, units),
    funding: moneyOfAtoms(outcome.funding, units),
    openedFillId: outcome.openedFillId === null ? null : outcome.openedFillId.toString(),
  };
}

const ORDER_STATES: Readonly<Record<WireOrderRecord["state"], PerpsOrderState>> = {
  open: "open",
  triggered: "triggered",
  filled: "filled",
  cancelled: "cancelled",
  expired: "expired",
  insufficient_margin: "insufficient-margin",
  reduce_only: "reduce-only",
  liquidated: "liquidated",
};

/**
 * Each line states its market's symbol and lot itself, read by the engine in one piece with the line, so a market the
 * list no longer carries, or one cut into smaller lots between two reads, costs no line its meaning.
 */
export function fundingPaymentsOf(collateral: Asset, route: string, lines: readonly WireFundingPayment[]): readonly PerpsFundingPayment[] {
  return lines.map((line) => {
    const units = marketUnits(line.lotsPerUnit, collateral.decimals);
    if (units === null) throw malformed(route, "lots_per_unit", "is no lot a size can be stated in");
    return {
      time: instantOf(BigInt(line.atMs)),
      market: line.market,
      symbol: line.symbol,
      side: line.lots > 0n ? "long" : "short",
      size: sizeOfLots(line.lots > 0n ? line.lots : -line.lots, units),
      payment: moneyOfAtoms(line.amount, units),
      ratePercent: formatScaled(line.ratePpb, 7),
    };
  });
}

export function tradingHistoryOf(collateral: Asset, stats: WireAccountStats): PerpsTradingHistory {
  const periods = (from: readonly WireTradingPeriod[]): readonly PerpsTradingPeriod[] =>
    from.map((period) => ({
      start: instantOf(BigInt(period.startMs)),
      fills: period.fills,
      unstatedFills: period.unstated,
      volume: formatScaled(period.volume, collateral.decimals),
      fees: formatScaled(period.fees, collateral.decimals),
      closedPnl: formatScaled(period.closedPnl, collateral.decimals),
      funding: formatScaled(period.funding, collateral.decimals),
    }));
  return {
    currency: collateral,
    readAt: instantOf(BigInt(stats.nowMs)),
    wholeSince: stats.wholeSinceMs === null ? null : instantOf(BigInt(stats.wholeSinceMs)),
    hours: periods(stats.hours),
    days: periods(stats.days),
    span: { from: stats.spanOriginMs === null ? null : instantOf(BigInt(stats.spanOriginMs)), bucketMs: stats.spanWidthMs, buckets: periods(stats.span) },
  };
}

export function orderHistoryOf(markets: readonly MarketState[], route: string, records: readonly WireOrderRecord[]): readonly PerpsOrderRecord[] {
  return records.map((record) => {
    const { wire, units } = marketOfRow(markets, route, record.market);
    return {
      id: record.id === null ? null : record.id.toString(),
      market: wire.market,
      symbol: wire.symbol,
      side: record.side,
      type: record.type === "trigger" ? "stop" : record.type,
      size: sizeOfLots(record.lots, units),
      filledSize: sizeOfLots(record.filled, units),
      averagePrice: record.filled === 0n || record.valueMissing ? null : formatScaled(divRound(record.value * units.lotsPerUnit, record.filled, "half-up"), units.decimals),
      limitPrice: record.limitPrice === 0n ? null : priceOfAtoms(record.limitPrice, units),
      triggerPrice: record.triggerPrice === null ? null : priceOfAtoms(record.triggerPrice, units),
      triggerDirection: record.triggerAbove === null ? null : record.triggerAbove ? "above" : "below",
      reduceOnly: record.reduceOnly,
      placedAt: instantOf(BigInt(record.placedAtMs)),
      closedAt: record.closedAtMs === null ? null : instantOf(BigInt(record.closedAtMs)),
      state: ORDER_STATES[record.state],
    };
  });
}

export function fillsOf(markets: readonly MarketState[], route: string, fills: readonly WireFill[]): readonly PerpsFill[] {
  return fills.map((fill) => fillOf(marketOfRow(markets, route, fill.market), fill));
}
