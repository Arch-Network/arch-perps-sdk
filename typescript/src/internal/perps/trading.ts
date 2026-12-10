import { bytesToHex } from "../chain/bytes.js";
import { compareDecimals, ratioOf, type Ratio } from "../domain/decimal.js";
import type { ReadOptions } from "../transport/http.js";
import { isReadError, type ReadError } from "../transport/read-error.js";
import { readAgentRegistry, accountOf, apiOf, deploymentOf, fillOf, fillsOf, fundingPaymentsOf, instantOf, marketNamed, orderHistoryOf, ownerOf, perpsAgentAuthorized, readMarkets, readOwnerState, readPressMarkets, readSharedMarkets, tradingAccountOf, type Deployment, type MarketState, type PerpsDeps } from "./reads.js";
import type { PerpsApi, WireAccount, WireBatchAction, WireBatchAnswer, WireBatchOutcome, WireOrderOutcome, WireRfq } from "./api.js";
import { CANCEL_ALL_MAX, CLOSE_ALL_MAX, QUOTE_POLL_MS, QUOTE_WAIT_MAX_MS, RESTING_ORDER_TTL_MS, SIGNED_TTL_MS } from "./constants.js";
import { invalid, LAST_LOOK, malformed, MARKET_CHANGED, NO_QUOTE, perpsFailure, refusal, UNKNOWN_RFQ } from "./errors.js";
import { parseAmount } from "../domain/amount.js";
import { atomsOfPrice, averagePrice, isolatedMarginAtoms, leverageHundredths, orderLots, perpsTpSlMovable, perpsTpSlOrders, priceOfAtoms, sizeOfLots, worstPriceAtoms } from "./math.js";
import { agentSigner, signAdjustMargin, signCancel, signOrder, signOrderWithExits, signRfqRequest, signSetLeverage, type AgentSigner, type Signed, type WireOrder, type WireOrderKind, type WireOrderWithExits } from "./message.js";
import type { PerpsAccountRequest, PerpsAgentKey, PerpsAnswered, PerpsCancelAllRequest, PerpsCancelAllResult, PerpsCancelOutcome, PerpsCloseAllResult, PerpsFillOutcome, PerpsCancelRequest, PerpsCloseAllRequest, PerpsCloseOutcome, PerpsFill, PerpsFundingPayment, PerpsLeverageRequest, PerpsMarginRequest, PerpsOrderRecord, PerpsOrderRequest, PerpsOrderResult, PerpsPortfolio, PerpsQuote, PerpsQuoteRequest, PerpsFailure, PerpsReverseRequest, PerpsReverseResult, PerpsSide, PerpsTpSlLeg, PerpsTpSlMoveRequest, PerpsTpSlMoveResult, PerpsTpSlRequest, PerpsTpSlResult, PerpsTradeRequest, PerpsTradeResult, PerpsTradingAccount } from "./core-types.js";

// The account's reads, unsigned by its owner's key, and what the agent signs: quote requests, orders and cancels. No
// wallet prompt and no chain transaction, so nothing here runs through the runner: each is one exchange with the
// engine, and a refusal is a `ReadError` carrying the engine's label.

export interface TradingDeps extends PerpsDeps {
  /** Unique per account among its unexpired orders: the clock's millisecond and a counter this instance keeps. */
  readonly nonce: () => number;
}

interface Session {
  readonly deployment: Deployment;
  readonly api: PerpsApi;
  /** The owner's key, 64 hex characters: the `account` every message names. */
  readonly account: string;
  readonly signer: AgentSigner;
}

function sessionOf(deps: PerpsDeps, address: unknown, agent: PerpsAgentKey): Session {
  const deployment = deploymentOf(deps.registry);
  return { deployment, api: apiOf(deps), account: bytesToHex(ownerOf(address)), signer: agentSigner(agent, deployment.keys.exchange) };
}

function serverCodeOf(error: unknown): string | undefined {
  return isReadError(error) ? error.detail.serverCode : undefined;
}

export async function getPortfolio(deps: PerpsDeps, request: PerpsAccountRequest, agent: PerpsAgentKey | null, options: ReadOptions = {}): Promise<PerpsPortfolio> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const owner = ownerOf(request.address);
  // The engine's view is asked beside the chain's, not after it: it is read by the owner's key, which the request names.
  const engine = Promise.all([readSharedMarkets(deps, deployment, options), api.account(bytesToHex(owner), options)]);
  // Held until the chain's answer, which reports first: a failed engine read is not left unhandled meanwhile.
  engine.catch(() => undefined);
  let state: Awaited<ReturnType<typeof readOwnerState>>;
  try {
    state = await readOwnerState(deps.chain, deployment, owner, options);
  } catch (chainFailure) {
    // The engine's view is not the chain's to lose: a validator that does not answer leaves the chain's part unstated.
    // An answer the SDK cannot read as the program's account is no outage, and fails the read as it fails `account`.
    if (!isReadError(chainFailure) || chainFailure.kind === "aborted" || chainFailure.kind === "malformed-response") throw chainFailure;
    let answered: Awaited<typeof engine>;
    try {
      answered = await engine;
    } catch {
      throw chainFailure;
    }
    return { account: null, agentAuthorized: null, trading: tradingAccountOf(deployment, answered[0], answered[1]) };
  }
  const account = accountOf(deployment, state, deps.chain.clock());
  // An agent key is read only against a registration there is: a stored key no registration names is never derived,
  // so one that cannot be leaves the account's read standing.
  const registered = account.agent !== null && !account.agent.expired;
  let agentAuthorized: boolean | null = perpsAgentAuthorized(account, agent === null || !registered ? null : agentSigner(agent, deployment.keys.exchange).publicKey);
  if (agent !== null && !agentAuthorized && account.exists) {
    try {
      const registry = await readAgentRegistry(deps.chain, deployment, owner, options);
      const now = BigInt(Math.floor(deps.chain.clock() / 1000));
      const grants = registry?.grants.filter((grant) => grant.agent.some((byte) => byte !== 0) && grant.expiresAt > now) ?? [];
      if (grants.length > 0) {
        const publicKey = agentSigner(agent, deployment.keys.exchange).publicKey;
        agentAuthorized = grants.some((grant) => bytesToHex(grant.agent) === publicKey);
      }
    } catch (error) {
      if (!isReadError(error) || error.kind === "aborted" || error.kind === "malformed-response" || error.kind === "invalid-argument") throw error;
      agentAuthorized = null;
    }
  }
  try {
    const [markets, wire] = await engine;
    return { account, agentAuthorized, trading: tradingAccountOf(deployment, markets, wire) };
  } catch (error) {
    // The engine reads the chain a moment behind it: an account it has not seen yet is not a failure.
    if (serverCodeOf(error) !== "unknown_account") throw error;
    // Not one the engine comes to see by waiting, where it says so beneath the label: it takes no account past its limit.
    const full = isReadError(error) && error.detail.serverDiagnostic === "accounts_full";
    return { account, agentAuthorized, trading: null, ...(full ? { full } : {}) };
  }
}

export async function getFills(deps: PerpsDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<readonly PerpsFill[]> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const account = bytesToHex(ownerOf(request.address));
  const [markets, fills] = await Promise.all([readSharedMarkets(deps, deployment, options), api.fills(account, options)]);
  return fillsOf(markets, "/v1/fills", fills);
}

export async function getOrderHistory(deps: PerpsDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<readonly PerpsOrderRecord[]> {
  const deployment = deploymentOf(deps.registry);
  const api = apiOf(deps);
  const account = bytesToHex(ownerOf(request.address));
  const [markets, records] = await Promise.all([readSharedMarkets(deps, deployment, options), api.orderHistory(account, options)]);
  return orderHistoryOf(markets, "/v1/orders/history", records);
}

export async function getFundingPayments(deps: PerpsDeps, request: PerpsAccountRequest, options: ReadOptions = {}): Promise<readonly PerpsFundingPayment[]> {
  const deployment = deploymentOf(deps.registry);
  return fundingPaymentsOf(deployment.asset, "/v1/funding/payments", await apiOf(deps).fundingPayments(bytesToHex(ownerOf(request.address)), options));
}

function lotsOf(market: MarketState, size: unknown): bigint {
  const checked = typeof size === "string" ? orderLots(size, market.units, market.wire.maxOrderLots) : ({ ok: false, reason: "malformed" } as const);
  if (!checked.ok) throw invalid("size", checked.reason === "malformed" ? "is not a non-negative decimal" : checked.reason === "zero" ? "is under one lot" : "is over the market's largest order");
  return checked.lots;
}

function sideOf(side: unknown): PerpsSide {
  if (side !== "buy" && side !== "sell") throw invalid("side", "is neither buy nor sell");
  return side;
}

type PricedRfq = WireRfq & { readonly bid: bigint; readonly ask: bigint };

function isPriced(rfq: WireRfq): rfq is PricedRfq {
  return rfq.priced && rfq.bid !== null && rfq.ask !== null;
}

/** That `rfq` is the request this account made for this market and size: an answer for another is no answer to it. */
function sameRequest(session: Session, market: MarketState, lots: bigint, rfq: WireRfq): void {
  if (rfq.account !== session.account || rfq.market !== market.wire.market) throw refusal("quote-mismatch", "the quote is another request's, or for another account or market than the one asked");
  if (rfq.lots !== lots) throw refusal("quote-mismatch", "the quote is for another size than the one asked");
}

/**
 * A request the maker's standing tiers cover is priced in the answer. A larger one goes to the maker and is read back
 * until it is priced or gone: the engine forgets a request at its expiry, which the device's clock may run behind. The
 * id the first answer states is the one read back, through `QUOTE_WAIT_MAX_MS` of pauses at most, and every answer is
 * held to it and to the account, market and size asked.
 */
async function pricedQuote(deps: TradingDeps, session: Session, market: MarketState, lots: bigint, options: ReadOptions): Promise<PricedRfq> {
  const unpriced = perpsFailure("insufficient-liquidity", { reason: "quote-not-priced" }, "the maker did not price the request before it expired");
  let rfq = await session.api.requestQuote(signRfqRequest(session.signer, { account: session.account, market: market.wire.market, lots: Number(lots), nonce: deps.nonce() }), options);
  sameRequest(session, market, lots, rfq);
  const id = rfq.id;
  for (let waitedMs = 0; !isPriced(rfq); waitedMs += QUOTE_POLL_MS) {
    if (deps.chain.clock() >= rfq.expiresAtMs || waitedMs >= QUOTE_WAIT_MAX_MS) throw unpriced;
    await deps.chain.sleep(QUOTE_POLL_MS);
    try {
      rfq = await session.api.quote(id, options);
    } catch (error) {
      if (serverCodeOf(error) === "unknown_rfq") throw unpriced;
      throw error;
    }
    if (rfq.id !== id) throw refusal("quote-mismatch", "the quote read back is another request's");
    sameRequest(session, market, lots, rfq);
  }
  return rfq;
}

function quoteOf(market: MarketState, rfq: PricedRfq): PerpsQuote {
  return { id: rfq.id.toString(), market: rfq.market, size: sizeOfLots(rfq.lots, market.units), bid: priceOfAtoms(rfq.bid, market.units), ask: priceOfAtoms(rfq.ask, market.units), expiresAt: instantOf(BigInt(rfq.expiresAtMs)) };
}

export async function requestQuote(deps: TradingDeps, request: PerpsQuoteRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsQuote> {
  const session = sessionOf(deps, request.address, agent);
  const asked = { market: request.market, size: request.size };
  const market = marketNamed(await readMarkets(deps, session.deployment, options), asked.market);
  return quoteOf(market, await pricedQuote(deps, session, market, lotsOf(market, asked.size), options));
}

/**
 * The account an order's answer carried, or none where it states one no read would: the order's own outcome stands. A
 * position or order in a market the list states a split for is in units the list may no longer hold, so the account is
 * left to the read after.
 */
function answeredTrading(session: Session, markets: readonly MarketState[], account: WireAccount | null): { readonly trading?: PerpsTradingAccount } {
  if (account === null) return {};
  const splitting = new Set(markets.filter((market) => market.wire.split !== null).map((market) => market.wire.market));
  if ([...account.positions, ...account.orders].some((held) => splitting.has(held.market))) return {};
  try {
    return { trading: tradingAccountOf(session.deployment, markets, account) };
  } catch {
    return {};
  }
}

function resultOf(session: Session, markets: readonly MarketState[], market: MarketState, outcome: WireOrderOutcome): PerpsOrderResult {
  // Read under the lock that took the order, so it holds what the order did: an engine before it sent none.
  const trading = answeredTrading(session, markets, outcome.account);
  if (outcome.status === "resting") return { status: "resting", orderId: outcome.orderId.toString(), ...trading };
  const fills = outcome.fills.map((fill) => ({ lots: fill.lots < 0n ? -fill.lots : fill.lots, price: fill.price }));
  const lots = fills.reduce((sum, fill) => sum + fill.lots, 0n);
  if (lots === 0n) throw malformed("/v1/orders", "fills", "is empty on a filled order");
  return { status: "filled", size: sizeOfLots(lots, market.units), price: averagePrice(fills, market.units), fills: outcome.fills.map((fill) => fillOf(market, fill)), ...trading };
}

/** The leverage of an isolated order, or `null` for cross; a choice that is neither is refused before anything is asked. */
function leverageOf(margin: unknown): string | null {
  if (margin === undefined) return null;
  const choice = typeof margin === "object" && margin !== null ? (margin as { readonly mode?: unknown; readonly leverage?: unknown }) : {};
  if (choice.mode === "cross") return null;
  if (choice.mode !== "isolated") throw invalid("margin", "is neither cross nor isolated");
  if (typeof choice.leverage !== "string") throw invalid("margin", "names no leverage for an isolated order");
  return choice.leverage;
}

/**
 * What an order of `lots` sets aside when it may fill as far as `price`, at the mark the market read states, and the part
 * of it for slippage where `price` is the order's limit: nothing for cross, or for an order that only shrinks a
 * position. A leverage the market does not allow is refused.
 */
function isolatedMarginOf(market: MarketState, leverage: string | null, reduceOnly: boolean, side: PerpsSide, lots: bigint, price: bigint, bounded: boolean): Pick<WireOrder, "isolated_margin" | "slippage_margin"> {
  if (leverage === null) return { isolated_margin: 0 };
  const margin = isolatedMarginAtoms(side, lots, price, market.wire.markPrice, leverage, market.wire.initialMarginPpm);
  if (!margin.ok) throw invalid("margin", margin.reason === "malformed" ? "names a leverage that is no positive decimal" : "names a leverage above the market's largest");
  if (reduceOnly) return { isolated_margin: 0 };
  if (margin.atoms === 0n || margin.atoms > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid("margin", "comes to no amount the engine takes");
  return bounded && margin.slippageAtoms > 0n ? { isolated_margin: Number(margin.atoms), slippage_margin: Number(margin.slippageAtoms) } : { isolated_margin: Number(margin.atoms) };
}

type OrderTerms = Pick<WireOrder, "side" | "lots" | "kind" | "limit_price" | "reduce_only" | "isolated_margin" | "slippage_margin">;

function signedUntil(deps: TradingDeps, session: Session, market: MarketState, order: OrderTerms, expiresAtMs: number): Signed<WireOrder> {
  return signOrder(session.signer, { account: session.account, market: market.wire.market, ...order, expires_at_ms: expiresAtMs, nonce: deps.nonce() });
}

function signedOrder(deps: TradingDeps, session: Session, market: MarketState, order: OrderTerms, ttlMs: number): Signed<WireOrder> {
  return signedUntil(deps, session, market, order, deps.chain.clock() + ttlMs);
}

async function submit(deps: TradingDeps, session: Session, markets: readonly MarketState[], market: MarketState, order: OrderTerms, ttlMs: number, options: ReadOptions): Promise<PerpsOrderResult> {
  return resultOf(session, markets, market, await session.api.order(signedOrder(deps, session, market, order, ttlMs), options));
}

/** An order and its exits signed as one message: the engine takes both or neither. */
function signedWithExits(deps: TradingDeps, session: Session, market: MarketState, order: OrderTerms, triggers: TpSlTriggers): Signed<WireOrderWithExits> {
  return signOrderWithExits(session.signer, {
    order: { account: session.account, market: market.wire.market, ...order, expires_at_ms: deps.chain.clock() + RESTING_ORDER_TTL_MS, nonce: deps.nonce() },
    take_profit: triggers.takeProfit ?? 0,
    stop_loss: triggers.stopLoss ?? 0,
  });
}

/** One action of a batch, and whether a refusal of it leaves every action after it untaken. */
interface BatchItem {
  readonly action: WireBatchAction;
  readonly stop: boolean;
}

/** The most actions one exchange carries: the engine's `BATCH_MAX` (`perps/crates/server/src/api.rs`). */
const BATCH_MAX = 64;

function chunked<T>(items: readonly T[], size: number = BATCH_MAX): T[][] {
  const chunks: T[][] = [];
  for (let at = 0; at < items.length; at += size) chunks.push(items.slice(at, at + size));
  return chunks;
}

/**
 * Sends `items` as one exchange: one account's actions taken in order under one lock, each refused as it would be
 * alone. No action is ever sent again alone: an answer that does not state the batch's outcomes, a 404 among them,
 * says nothing of what was taken; the engine serves the route before any app that sends it.
 */
function sendBatch(session: Session, items: readonly BatchItem[], options: ReadOptions): Promise<WireBatchAnswer> {
  return session.api.batch({ actions: items.map((item) => ({ action: item.action, stop_if_refused: item.stop })) }, options);
}

/** Why the action at `outcome` was not taken, or `undefined` where it was. */
function refusalAt(outcome: WireBatchOutcome | undefined): ReadError | undefined {
  if (outcome === undefined) return malformed("/v1/batch", "outcomes", "answers fewer actions than were sent");
  if (outcome.kind === "refused") return outcome.error;
  if (outcome.kind === "skipped") return refusal("not-sent", "an action before it in the batch was refused, so it was not sent");
  return undefined;
}

/** The order at `outcome`, as `submit` resolves it, or its refusal thrown as `submit` throws one. */
function orderAt(session: Session, markets: readonly MarketState[], market: MarketState, outcome: WireBatchOutcome | undefined): PerpsOrderResult {
  const refused = refusalAt(outcome);
  if (refused !== undefined) throw refused;
  if (outcome?.kind !== "order") throw malformed("/v1/batch", "outcomes", "answers no order's outcome for an order");
  return resultOf(session, markets, market, outcome.outcome);
}

/** That `market` is counted as it was read, with its mark strictly between `above` and `below` where given. */
function marketCheck(market: MarketState, above: number | null, below: number | null): BatchItem {
  return { action: { market: { market: market.wire.market, lots_per_unit: Number(market.units.lotsPerUnit), mark_above: above, mark_below: below } }, stop: true };
}

/** The marks between which neither exit of a `side` position has fired. */
function exitCheck(market: MarketState, side: "long" | "short", triggers: TpSlTriggers): BatchItem {
  return side === "long" ? marketCheck(market, triggers.stopLoss, triggers.takeProfit) : marketCheck(market, triggers.takeProfit, triggers.stopLoss);
}

/**
 * Sends what `build` makes of `markets`, led by its checks of the markets (one unless it says how many). A check
 * refused `market_changed` leaves everything after it untaken: the list is read again and built once more, and what
 * that build refuses, or a second refusal of a check, rejects.
 */
async function sendChecked<B extends { readonly items: readonly BatchItem[]; readonly checks?: number }>(deps: TradingDeps, session: Session, markets: readonly MarketState[], build: (markets: readonly MarketState[]) => B, options: ReadOptions): Promise<{ readonly built: B; readonly markets: readonly MarketState[]; readonly answer: WireBatchAnswer }> {
  let list = markets;
  for (let attempt = 0; ; attempt += 1) {
    const built = build(list);
    if (built.items.length === 0) return { built, markets: list, answer: { outcomes: [], account: null } };
    const answer = await sendBatch(session, built.items, options);
    const check = answer.outcomes.slice(0, built.checks ?? 1).reduce<ReadError | undefined>((refused, outcome) => refused ?? refusalAt(outcome), undefined);
    if (check === undefined) return { built, markets: list, answer };
    if (attempt > 0 || check.detail.serverCode !== MARKET_CHANGED) throw check;
    list = await readMarkets(deps, session.deployment, options);
  }
}

/** A typed price on the engine's grid, rounded so the order never accepts worse than was typed; a price the grid reads as zero is refused, since zero means no limit. */
function priceOf(field: string, value: unknown, market: MarketState, rounding: "floor" | "ceil" | "half-up"): number {
  const atoms = typeof value === "string" ? atomsOfPrice(value, market.units, rounding) : null;
  if (atoms === null || atoms <= 0n) throw invalid(field, "is not a positive price on the market's grid");
  if (atoms > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid(field, "is beyond any price the engine takes");
  return Number(atoms);
}

function quoteIdOf(value: unknown): number {
  const id = typeof value === "string" && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id)) throw invalid("quoteId", "is not a quote's id");
  return id;
}

/**
 * `lotsPerUnit`, where given, is the lot a caller checked the order against: a market read that states another (a share
 * split reopened the market since) refuses the order before it is signed, since its size and price would be read on
 * other shares.
 */
function sameLot(market: MarketState, lotsPerUnit: bigint | undefined): void {
  if (lotsPerUnit !== undefined && market.units.lotsPerUnit !== lotsPerUnit) throw refusal("lot-changed", "the market's lot changed since the order was checked, so its size and price would be read on other shares");
}

export async function placeOrder(deps: TradingDeps, request: PerpsOrderRequest, agent: PerpsAgentKey, options: ReadOptions = {}, lotsPerUnit?: bigint): Promise<PerpsOrderResult> {
  const session = sessionOf(deps, request.address, agent);
  const side = sideOf(request.side);
  const type: unknown = request.type;
  if (type !== "market" && type !== "limit" && type !== "stop") throw invalid("type", "is none of market, limit, stop");
  // The order's terms read once, before anything is awaited: what is signed is what was checked, whatever the caller's
  // object does while a read is out.
  const order = { market: request.market, size: request.size, limitPrice: request.limitPrice, triggerPrice: request.triggerPrice, quoteId: request.quoteId, takeProfitPrice: request.takeProfitPrice, stopLossPrice: request.stopLossPrice };
  if (order.quoteId !== undefined && type !== "market") throw invalid("quoteId", "is taken by a market order alone");
  if (type === "limit" && order.limitPrice === undefined) throw invalid("limitPrice", "is required of a limit order");
  const leverage = leverageOf(request.margin);
  const reduceOnly = request.reduceOnly === true;
  // A stop's direction is the one the press was shown, from the first list: a list read anew whose mark has passed the
  // trigger refuses it rather than turn it around.
  let rises: boolean | undefined;
  const build = (markets: readonly MarketState[]) => {
    const market = marketNamed(markets, order.market);
    sameLot(market, lotsPerUnit);
    const lots = lotsOf(market, order.size);
    const limit = order.limitPrice === undefined ? 0 : priceOf("limitPrice", order.limitPrice, market, side === "buy" ? "floor" : "ceil");
    let kind: WireOrderKind;
    // The price with no worst one stated: a stop's trigger, a market order's the maker's standing one, or the mark.
    let unbounded: bigint;
    // A stop fires from the side of its trigger the mark is on, so the mark is checked to be there still.
    let check = marketCheck(market, null, null);
    if (type === "stop") {
      const trigger = priceOf("triggerPrice", order.triggerPrice, market, "half-up");
      const above = (rises ??= BigInt(trigger) >= market.wire.markPrice);
      // The engine fires a stop whose trigger the mark is at or beyond (`trigger_hit`, `perps/crates/engine/src/engine.rs`).
      // A mark read here can trail the engine's, so a rising stop level with it is sent for the engine to weigh, held
      // by the check below to a mark still short of its trigger.
      if (above ? market.wire.markPrice > BigInt(trigger) : market.wire.markPrice <= BigInt(trigger)) throw invalid("triggerPrice", "is one the mark is at or has passed, so it would fire at once");
      kind = { type: "trigger", trigger_price: trigger, above };
      unbounded = BigInt(trigger);
      check = above ? marketCheck(market, null, trigger) : marketCheck(market, trigger, null);
    } else if (type === "limit") {
      kind = { type: "limit" };
      unbounded = BigInt(limit);
    } else {
      // The engine holds an order to the request it names: its account, market and size (`rfq_mismatch`), whether the
      // maker priced it and its life, all read under the lock that takes the order.
      kind = order.quoteId === undefined ? { type: "market" } : { type: "rfq", rfq_id: quoteIdOf(order.quoteId) };
      const tier = market.wire.levels.find((level) => level.maxLots >= lots);
      unbounded = tier === undefined ? market.wire.markPrice : side === "buy" ? tier.ask : tier.bid;
    }
    // An isolated order's margin covers a fill as far as the worst price it allows.
    const margin = isolatedMarginOf(market, leverage, reduceOnly, side, lots, limit === 0 ? unbounded : BigInt(limit), limit !== 0);
    const terms: OrderTerms = { side, lots: Number(lots), kind, limit_price: limit, reduce_only: reduceOnly, ...margin };
    const ttlMs = type === "market" ? SIGNED_TTL_MS : RESTING_ORDER_TTL_MS;
    if (order.takeProfitPrice === undefined && order.stopLossPrice === undefined) return { market, items: [check, { action: { order: signedOrder(deps, session, market, terms, ttlMs) }, stop: true }] };
    const field = order.takeProfitPrice === undefined ? "stopLossPrice" : "takeProfitPrice";
    if (type === "market") throw invalid(field, "is taken by a limit order or a stop; a market order's are trade's");
    if (reduceOnly) throw invalid("reduceOnly", "takes no take-profit or stop-loss: the order opens no position for them to close");
    // Counted from the worst price the order may open at, as the engine counts them: its limit, or a stop's trigger.
    const entry = limit === 0 ? unbounded : BigInt(limit);
    const triggers = tpSlTriggersOf(market, side === "buy" ? "long" : "short", order, entry);
    return { market, items: [check, { action: { order_with_exits: signedWithExits(deps, session, market, terms, triggers) }, stop: true }] };
  };
  // An isolated order's margin is counted from the mark, so it reads the list for the press; any other is checked
  // against the engine's own lot and mark in the exchange that sends it.
  const isolated = leverage !== null && !reduceOnly;
  const markets = isolated ? await readMarkets(deps, session.deployment, options) : await readPressMarkets(deps, session.deployment, [order.market], options);
  const sent = await sendChecked(deps, session, markets, build, options);
  return { ...orderAt(session, sent.markets, sent.built.market, sent.answer.outcomes[1]), ...answeredTrading(session, sent.markets, sent.answer.account) };
}

/**
 * `build` on the held list, or on one read anew where the held list's mark refuses an exit `build` checks: the held
 * mark can be on the other side of a tight exit than the engine's, which checks it again in the exchange.
 */
async function onListForExits<T>(deps: TradingDeps, session: Session, held: readonly MarketState[], build: (list: readonly MarketState[]) => T, options: ReadOptions): Promise<{ readonly list: readonly MarketState[]; readonly built: T }> {
  try {
    return { list: held, built: build(held) };
  } catch (error) {
    if (!(isReadError(error) && error.kind === "invalid-argument" && (error.detail.reason === "takeProfitPrice" || error.detail.reason === "stopLossPrice"))) throw error;
    const list = await readMarkets(deps, session.deployment, options);
    return { list, built: build(list) };
  }
}

/** The triggers of the take-profit and the stop-loss a request names, in atoms a lot; `null` for one it does not name. */
interface TpSlTriggers {
  readonly takeProfit: number | null;
  readonly stopLoss: number | null;
}

/**
 * Reads both prices before anything is sent. A long's take-profit and a short's stop-loss fire on a rising mark, the
 * other two on a falling one, so one the mark read here has already reached would fire at once and is refused. An
 * order's exits, placed once it fills, are held clear of the order's own price (`entry`) instead.
 */
function tpSlTriggersOf(market: MarketState, side: "long" | "short", request: { readonly takeProfitPrice?: unknown; readonly stopLossPrice?: unknown }, entry?: bigint): TpSlTriggers {
  const triggerOf = (field: "takeProfitPrice" | "stopLossPrice", rises: boolean): number | null => (request[field] === undefined ? null : tpSlTriggerOf(market, field, request[field], rises, entry));
  return { takeProfit: triggerOf("takeProfitPrice", side === "long"), stopLoss: triggerOf("stopLossPrice", side === "short") };
}

function tpSlTriggerOf(market: MarketState, field: string, value: unknown, rises: boolean, entry?: bigint): number {
  const trigger = priceOf(field, value, market, "half-up");
  const from = entry ?? market.wire.markPrice;
  if (rises ? BigInt(trigger) <= from : BigInt(trigger) >= from) throw invalid(field, entry === undefined ? `is not ${rises ? "above" : "below"} the mark, so it would fire at once` : `is not ${rises ? "above" : "below"} the order's price`);
  return trigger;
}

function tpSlLegTerms(side: "long" | "short", lots: bigint, trigger: number, above: boolean): OrderTerms {
  return { side: side === "long" ? "sell" : "buy", lots: Number(lots), kind: { type: "trigger", trigger_price: trigger, above }, limit_price: 0, reduce_only: true, isolated_margin: 0 };
}

/** The stop-loss, then the take-profit: reduce-only stops on the position's closing side, each refused alone. */
function tpSlItems(deps: TradingDeps, session: Session, market: MarketState, side: "long" | "short", lots: bigint, triggers: TpSlTriggers): BatchItem[] {
  const leg = (trigger: number | null, above: boolean): BatchItem[] => (trigger === null ? [] : [{ action: { order: signedOrder(deps, session, market, tpSlLegTerms(side, lots, trigger, above), RESTING_ORDER_TTL_MS) }, stop: false }]);
  return [...leg(triggers.stopLoss, side === "short"), ...leg(triggers.takeProfit, side === "long")];
}

function tpSlLegAt(outcome: WireBatchOutcome | undefined): PerpsTpSlLeg {
  const refused = refusalAt(outcome);
  if (refused !== undefined) return { status: "failed", error: refused };
  if (outcome?.kind !== "order" || outcome.outcome.status !== "resting") return { status: "failed", error: malformed("/v1/batch", "status", "is not resting for a stop") };
  return { status: "resting", orderId: outcome.outcome.orderId.toString() };
}

/** The legs `tpSlItems` sent, from their outcomes in order. */
function tpSlLegsAt(outcomes: readonly WireBatchOutcome[], triggers: TpSlTriggers): Pick<PerpsTpSlResult, "takeProfit" | "stopLoss"> {
  let at = 0;
  const leg = (trigger: number | null): PerpsTpSlLeg | null => (trigger === null ? null : tpSlLegAt(outcomes[at++]));
  const stopLoss = leg(triggers.stopLoss);
  return { stopLoss, takeProfit: leg(triggers.takeProfit) };
}

/**
 * The exits of a position just opened, in one exchange behind a check of the market's lot alone: the fill they follow
 * has been taken, so a mark that has since reached one of them refuses neither, and the other still rests. Never
 * thrown: each failure, a lost answer's too, is its leg's own outcome.
 */
async function placeTpSl(deps: TradingDeps, session: Session, markets: readonly MarketState[], market: MarketState, side: "long" | "short", lots: bigint, triggers: TpSlTriggers, options: ReadOptions): Promise<PerpsTpSlResult> {
  const leg = (trigger: number | null, error: ReadError): PerpsTpSlLeg | null => (trigger === null ? null : { status: "failed", error });
  const failed = (error: ReadError): PerpsTpSlResult => ({ stopLoss: leg(triggers.stopLoss, error), takeProfit: leg(triggers.takeProfit, error) });
  let answer: WireBatchAnswer;
  try {
    answer = await sendBatch(session, [marketCheck(market, null, null), ...tpSlItems(deps, session, market, side, lots, triggers)], options);
  } catch (error) {
    return failed(sentFailure(error, "the order could not be sent"));
  }
  const check = refusalAt(answer.outcomes[0]);
  if (check !== undefined) return failed(check);
  return { ...tpSlLegsAt(answer.outcomes.slice(1), triggers), ...answeredTrading(session, markets, answer.account) };
}

function plainFailure(error: ReadError): PerpsFailure {
  return { kind: error.kind, detail: { ...error.detail } };
}

function sentFailure(error: unknown, words: string): ReadError {
  return isReadError(error) ? error : perpsFailure("unavailable", { reason: error instanceof Error ? error.message.slice(0, 240) : "unknown" }, words);
}

export async function setTpSl(deps: TradingDeps, request: PerpsTpSlRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsTpSlResult> {
  const session = sessionOf(deps, request.address, agent);
  const side: unknown = request.side;
  if (side !== "long" && side !== "short") throw invalid("side", "is neither long nor short");
  const exits = { market: request.market, size: request.size, takeProfitPrice: request.takeProfitPrice, stopLossPrice: request.stopLossPrice };
  if (exits.takeProfitPrice === undefined && exits.stopLossPrice === undefined) throw invalid("takeProfitPrice", "or stopLossPrice is required");
  const held = await readPressMarkets(deps, session.deployment, [exits.market], options);
  const { list: markets } = await onListForExits(deps, session, held, (list) => tpSlTriggersOf(marketNamed(list, exits.market), side, exits), options);
  const sent = await sendChecked(
    deps,
    session,
    markets,
    (list) => {
      const market = marketNamed(list, exits.market);
      const lots = lotsOf(market, exits.size);
      const triggers = tpSlTriggersOf(market, side, exits);
      return { triggers, items: [exitCheck(market, side, triggers), ...tpSlItems(deps, session, market, side, lots, triggers)] };
    },
    options,
  );
  return { ...tpSlLegsAt(sent.answer.outcomes.slice(1), sent.built.triggers), ...answeredTrading(session, sent.markets, sent.answer.account) };
}

export async function moveTpSl(deps: TradingDeps, request: PerpsTpSlMoveRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsTpSlMoveResult> {
  const session = sessionOf(deps, request.address, agent);
  const replaced = orderIdOf(request.orderId);
  const triggerPrice: unknown = request.triggerPrice;
  const [markets, wire] = await Promise.all([readMarkets(deps, session.deployment, options), session.api.account(session.account, options)]);
  const account = tradingAccountOf(session.deployment, markets, wire);
  const order = account.orders.find((open) => open.id === String(replaced));
  const position = order === undefined ? undefined : account.positions.find((held) => held.market === order.market);
  const exits = position === undefined ? null : perpsTpSlOrders(position, account.orders);
  const isExit = exits !== null && [...exits.takeProfit, ...exits.stopLoss].some((exit) => exit.id === order?.id);
  if (order === undefined || position === undefined || !isExit) throw invalid("orderId", "is no take-profit or stop-loss resting on a position");
  if (!perpsTpSlMovable(position, order, account.orders)) throw invalid("orderId", "has triggered, carries a limit, closes less than the position holds, was placed with the order that opened it, or rests beside an order that could grow it");
  // The instant the replaced stop expires at, carried as it stands: no clock read between here and the signature moves it.
  const expiresAtMs = Date.parse(order.expiresAt);
  if (!(expiresAtMs > deps.chain.clock())) throw invalid("orderId", "has expired");
  const market = marketNamed(markets, order.market);
  const rises = order.triggerDirection === "above";
  const trigger = tpSlTriggerOf(market, "triggerPrice", triggerPrice, rises);
  const leg: BatchItem = { action: { order: signedUntil(deps, session, market, tpSlLegTerms(position.side, lotsOf(market, order.remaining), trigger, rises), expiresAtMs) }, stop: true };
  // The engine's mark has not reached the new trigger, so the stop rests rather than fire as it is placed.
  const check = rises ? marketCheck(market, null, trigger) : marketCheck(market, trigger, null);
  let answer: WireBatchAnswer;
  try {
    answer = await sendBatch(session, [check, leg, { action: { cancel: signCancel(session.signer, { account: session.account, order_id: replaced }) }, stop: false }], options);
  } catch (error) {
    // An exchange that states no outcomes, whatever answered it, says nothing of either action.
    return { status: "unknown", error: plainFailure(sentFailure(error, "the order could not be sent")) };
  }
  const trading = answeredTrading(session, markets, answer.account);
  const checked = refusalAt(answer.outcomes[0]);
  if (checked !== undefined) return { status: "not-placed", error: plainFailure(checked), ...trading };
  const placed = tpSlLegAt(answer.outcomes[1]);
  // An answer for the new stop that is neither its refusal nor its resting says nothing of either action.
  if (placed.status === "failed") return { status: answer.outcomes[1]?.kind === "refused" ? "not-placed" : "unknown", error: plainFailure(placed.error), ...trading };
  const cancel = answer.outcomes[2];
  const cancelled = cancel?.kind === "done" ? undefined : (refusalAt(cancel) ?? malformed("/v1/batch", "outcomes", "answers no cancel's outcome for a cancel"));
  if (cancelled !== undefined) return { status: "not-cancelled", orderId: placed.orderId, error: plainFailure(cancelled), ...trading };
  return { status: "moved", orderId: placed.orderId, ...trading };
}

function ratio(field: string, value: unknown, positive: boolean): Ratio {
  let parsed: Ratio | null = null;
  try {
    parsed = typeof value === "string" ? ratioOf(value.trim()) : null;
  } catch {
    parsed = null;
  }
  if (parsed === null || parsed.n < 0n || (positive && parsed.n === 0n)) throw invalid(field, positive ? "is not a positive decimal" : "is not a non-negative decimal");
  return parsed;
}

/**
 * The limit a market order signs: the worst price the tolerance allows past the reference, on the engine's grid. The
 * engine reads a limit of 0 as none, so a buy's that rounds to 0 is refused; a sell's is the whole tolerance, no floor.
 */
function slippageBoundOf(side: PerpsSide, reference: Ratio, slippage: Ratio, market: MarketState): bigint {
  const worst = worstPriceAtoms(side, reference, slippage, market.units);
  if (worst > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid("referencePrice", "is beyond any price the engine takes");
  if (side === "buy" && worst === 0n) throw invalid("referencePrice", "is under the market's price step, which would leave a buy no limit");
  return worst;
}

/** The engine refused the order before it filled any of it (422) with one of `codes`; a 5xx carrying a code may have filled. */
function refusedWith(error: unknown, codes: readonly string[]): boolean {
  return isReadError(error) && error.detail.status === 422 && error.detail.serverCode !== undefined && codes.includes(error.detail.serverCode);
}

/** `answered`'s account, where it states one. */
function tradingOf(answered: PerpsAnswered): PerpsAnswered {
  return answered.trading === undefined ? {} : { trading: answered.trading };
}

/** `markets`, where given, is the list the order prices on in place of a read of its own. */
export async function trade(deps: TradingDeps, request: PerpsTradeRequest, agent: PerpsAgentKey, options: ReadOptions = {}, lotsPerUnit?: bigint, markets?: readonly MarketState[]): Promise<PerpsTradeResult> {
  const session = sessionOf(deps, request.address, agent);
  const side = sideOf(request.side);
  // Read once, before anything is awaited: every build, a retry's too, signs what the press named.
  const asked = { market: request.market, size: request.size, slippagePercent: request.slippagePercent, takeProfitPrice: request.takeProfitPrice, stopLossPrice: request.stopLossPrice };
  const reference = ratio("referencePrice", request.referencePrice, true);
  const slippage = ratio("slippagePercent", asked.slippagePercent, false);
  const leverage = leverageOf(request.margin);
  const reduceOnly = request.reduceOnly === true;
  const position = side === "buy" ? "long" : "short";
  const build = (markets: readonly MarketState[]) => {
    const market = marketNamed(markets, asked.market);
    sameLot(market, lotsPerUnit);
    const lots = lotsOf(market, asked.size);
    const worst = slippageBoundOf(side, reference, slippage, market);
    // Counted at the worst price the order allows, so the engine's test passes wherever inside the tolerance the fill
    // lands; a leverage the market does not allow is refused here, before anything is sent.
    const margin = isolatedMarginOf(market, leverage, reduceOnly, side, lots, worst, worst !== 0n);
    const triggers = tpSlTriggersOf(market, position, asked);
    const protects = triggers.takeProfit !== null || triggers.stopLoss !== null;
    if (protects && reduceOnly) throw invalid("reduceOnly", "takes no take-profit or stop-loss: the order opens no position for them to close");
    const terms = { side, lots: Number(lots), limit_price: Number(worst), reduce_only: reduceOnly, ...margin };
    return { markets, market, lots, worst, triggers, protects, terms, standing: market.wire.levels.some((level) => level.maxLots >= lots) };
  };
  type Built = ReturnType<typeof build>;
  // The engine fills a market order at the best price when it arrives, the maker's standing one or a resting order's
  // that beats it, so nothing is held between a price and the order. It answers `no_quote` before any fill where no
  // tier covers the size or the quote lapsed.
  const atStanding = async (built: Built): Promise<PerpsOrderResult | null> => {
    try {
      return await submit(deps, session, built.markets, built.market, { ...built.terms, kind: { type: "market" } }, SIGNED_TTL_MS, options);
    } catch (error) {
      if (refusedWith(error, [NO_QUOTE])) return null;
      throw error;
    }
  };
  // A size past the standing tiers is priced by the maker on request, and the order must name that quote before the
  // engine forgets it.
  const takeQuote = async ({ markets, market, lots, worst, terms }: Built): Promise<PerpsOrderResult> => {
    const rfq = await pricedQuote(deps, session, market, lots, options);
    if (side === "buy" ? rfq.ask > worst : rfq.bid < worst) {
      const quote = quoteOf(market, rfq);
      throw refusal("price-moved", `the maker's ${side === "buy" ? `ask ${quote.ask}` : `bid ${quote.bid}`} is past the reference price by more than ${String(asked.slippagePercent)}%`);
    }
    return submit(deps, session, markets, market, { ...terms, kind: { type: "rfq", rfq_id: Number(rfq.id) } }, SIGNED_TTL_MS, options);
  };
  const quoted = async (built: Built): Promise<PerpsOrderResult> => {
    try {
      return await takeQuote(built);
    } catch (error) {
      // Refused before any fill, so one new quote is asked for: the last look declined the quote, or it expired first.
      if (!refusedWith(error, [LAST_LOOK, UNKNOWN_RFQ])) throw error;
      return takeQuote(built);
    }
  };
  // The order filled whole, so the position holds its lots for its exits to close: they follow it on their own.
  const quotedWithExits = async (built: Built): Promise<PerpsTradeResult> => {
    const order = await quoted(built);
    const tpSl = await placeTpSl(deps, session, built.markets, built.market, position, built.lots, built.triggers, options);
    return { order, tpSl, ...tradingOf(tpSl) };
  };

  // An isolated open's margin is counted from the mark, so it reads the list for the press; an exit's side is checked
  // against the engine's own mark in the exchange that sends it.
  const isolated = leverage !== null && !reduceOnly;
  const fresh = markets !== undefined || isolated;
  const given = markets ?? (isolated ? await readMarkets(deps, session.deployment, options) : await readPressMarkets(deps, session.deployment, [asked.market], options));
  const { list: read, built: first } = fresh ? { list: given, built: build(given) } : await onListForExits(deps, session, given, build, options);
  if (!first.protects) {
    const order = (first.standing ? await atStanding(first) : null) ?? (await quoted(first));
    return { order, ...tradingOf(order) };
  }
  // A quoted order goes alone, with no check of its lot by the engine, so with exits it prices on a list of its own,
  // whose tiers then choose the route.
  const own = first.standing || fresh || read !== given ? null : await readMarkets(deps, session.deployment, options);
  const chosen = own === null ? first : build(own);
  if (!chosen.standing) return quotedWithExits(chosen);
  // The order and its exits in one exchange, behind a check that the mark has reached neither: the exits are taken only
  // once the order has filled.
  const { built, answer } = await sendChecked(
    deps,
    session,
    own ?? read,
    (markets) => {
      const made = build(markets);
      const opening: BatchItem = { action: { order: signedOrder(deps, session, made.market, { ...made.terms, kind: { type: "market" } }, SIGNED_TTL_MS) }, stop: true };
      return { ...made, items: [exitCheck(made.market, position, made.triggers), opening, ...tpSlItems(deps, session, made.market, position, made.lots, made.triggers)] };
    },
    options,
  );
  const placed = answer.outcomes[1];
  if (placed?.kind === "refused" && refusedWith(placed.error, [NO_QUOTE])) return quotedWithExits(built);
  const order = orderAt(session, built.markets, built.market, placed);
  return { order, tpSl: tpSlLegsAt(answer.outcomes.slice(2), built.triggers), ...answeredTrading(session, built.markets, answer.account) };
}

export async function reverse(deps: TradingDeps, request: PerpsReverseRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsReverseResult> {
  const held: unknown = request.side;
  if (held !== "long" && held !== "short") throw invalid("side", "is neither long nor short");
  const order = { address: request.address, market: request.market, side: held === "long" ? "sell" : "buy", size: request.size, referencePrice: request.referencePrice, slippagePercent: request.slippagePercent } as const;
  const session = sessionOf(deps, order.address, agent);
  // The key as handed, for the trades that stand in for the exchange.
  const key: PerpsAgentKey = { secretKey: agent.secretKey };
  const reference = ratio("referencePrice", order.referencePrice, true);
  const slippage = ratio("slippagePercent", order.slippagePercent, false);
  // One exchange: a check that the market's lot is the one the size was counted on, and that the account holds the
  // position the press was shown, exactly; the close, reduce-only for its whole size; and the open, cross, at the
  // leverage the account has set, taken only once the close has filled.
  const build = (list: readonly MarketState[]) => {
    const market = marketNamed(list, order.market);
    const lots = lotsOf(market, order.size);
    // A size no standing tier covers takes a quote for each side, one after the other: nothing goes in the exchange.
    if (!market.wire.levels.some((level) => level.maxLots >= lots)) return { market, standing: false, checks: 2, items: [] };
    const worst = slippageBoundOf(order.side, reference, slippage, market);
    const terms = { side: order.side, lots: Number(lots), kind: { type: "market" }, limit_price: Number(worst), isolated_margin: 0 } as const;
    const items: BatchItem[] = [
      marketCheck(market, null, null),
      { action: { holds: { market: market.wire.market, lots: Number(held === "long" ? lots : -lots) } }, stop: true },
      { action: { order: signedOrder(deps, session, market, { ...terms, reduce_only: true }, SIGNED_TTL_MS) }, stop: true },
      { action: { order: signedOrder(deps, session, market, { ...terms, reduce_only: false }, SIGNED_TTL_MS) }, stop: false },
    ];
    return { market, standing: true, checks: 2, items };
  };
  const { built, markets, answer } = await sendChecked(deps, session, await readPressMarkets(deps, session.deployment, [order.market], options), build, options);
  const market = built.market;
  // The trades that stand in for the exchange price on the list it was built on, never on a held one it replaced.
  if (!built.standing) return reverseInTurn(deps, order, key, options, markets);
  const [, , close, open] = answer.outcomes;
  if (close?.kind === "refused" && refusedWith(close.error, [NO_QUOTE])) return reverseInTurn(deps, order, key, options, markets);
  const closed = orderAt(session, markets, market, close);
  if (closed.status !== "filled") throw malformed("/v1/batch", "status", "is not filled for a market order");
  const trading = answeredTrading(session, markets, answer.account);
  if (open?.kind === "refused" && refusedWith(open.error, [NO_QUOTE])) {
    try {
      const opened = (await trade(deps, order, key, options, undefined, markets)).order;
      return { status: onto(opened) === null ? "reversed" : "merged", closed, opened, ...tradingOf(opened) };
    } catch (error) {
      return { status: "closed", closed, error: plainFailure(sentFailure(error, "perps: the order that opens the other side failed")) };
    }
  }
  try {
    const opened = orderAt(session, markets, market, open);
    return { status: onto(opened) === null ? "reversed" : "merged", closed, opened, ...trading };
  } catch (error) {
    return { status: "closed", closed, error: plainFailure(sentFailure(error, "perps: the order that opens the other side failed")), ...trading };
  }
}

/** Another of the account's orders can fill between a close and an open: the open then met a position, and added to it. */
function onto(opened: PerpsOrderResult): PerpsFillOutcome["before"] {
  return opened.status === "filled" ? (opened.fills[0]?.outcome?.before ?? null) : null;
}

/** The reverse as two `trade`s, for a size the standing tiers do not cover. */
async function reverseInTurn(deps: TradingDeps, order: PerpsTradeRequest & { readonly side: PerpsSide }, agent: PerpsAgentKey, options: ReadOptions, markets: readonly MarketState[]): Promise<PerpsReverseResult> {
  // Reduce-only for the whole size: the engine fills it only against a position of at least that size on that side.
  const closed = (await trade(deps, { ...order, reduceOnly: true }, agent, options, undefined, markets)).order;
  if (closed.status !== "filled") throw malformed("/v1/orders", "status", "is not filled for a market order");
  // A position that grew since the press was shown is only shrunk by the close: a second order would not turn it around.
  const met = closed.fills[0]?.outcome?.before ?? null;
  if (met !== null && compareDecimals(met.size, closed.size) !== 0) {
    return { status: "closed", closed, error: plainFailure(refusal("position-changed", `the position held ${met.size}, not the ${closed.size} the reverse was asked for`)) };
  }
  try {
    const opened = (await trade(deps, order, agent, options, undefined, markets)).order;
    return { status: onto(opened) === null ? "reversed" : "merged", closed, opened, ...tradingOf(opened) };
  } catch (error) {
    return { status: "closed", closed, error: plainFailure(sentFailure(error, "perps: the order that opens the other side failed")) };
  }
}

/** The list an account a write answered with is read against: none where it cannot be had, which leaves the write taken. */
function answerMarkets(deps: PerpsDeps, session: Session, options: ReadOptions): Promise<readonly MarketState[] | null> {
  return readPressMarkets(deps, session.deployment, [], options).catch(() => null);
}

function writeAnswered(session: Session, markets: readonly MarketState[] | null, account: WireAccount | null): PerpsAnswered {
  return markets === null ? {} : answeredTrading(session, markets, account);
}

export async function cancelOrder(deps: PerpsDeps, request: PerpsCancelRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsAnswered> {
  const session = sessionOf(deps, request.address, agent);
  const cancel = signCancel(session.signer, { account: session.account, order_id: orderIdOf(request.orderId) });
  const [account, markets] = await Promise.all([session.api.cancel(cancel, options), answerMarkets(deps, session, options)]);
  return writeAnswered(session, markets, account);
}

/** A close as the request named it, its fields read once, before anything is awaited. */
interface CloseEntry {
  readonly market: unknown;
  readonly side: unknown;
  readonly size: unknown;
  readonly at: unknown;
  readonly referencePrice: unknown;
  readonly slippagePercent: unknown;
  readonly limitPrice: unknown;
}

/**
 * The length of a list a caller handed, read once: the number its cap is checked against is the number its slots are
 * read up to, so a list that states another the second time (a getter, a proxy) is read no further. 0 for no list.
 */
function lengthOf(listed: unknown): number {
  const length: unknown = Array.isArray(listed) ? (listed as readonly unknown[]).length : 0;
  return typeof length === "number" && length > 0 ? length : 0;
}

/**
 * The first `length` slots of a caller's list as the SDK's own records, each made by `read` as its slot is visited: a
 * later slot changes no record already made, a list that grows as it is read adds nothing, and a hole is read as
 * `undefined`, which `map` would skip.
 */
function slotsOf<Entry>(listed: unknown, length: number, read: (slot: unknown) => Entry): Entry[] {
  const records: Entry[] = [];
  for (let at = 0; at < length; at += 1) records.push(read((listed as readonly unknown[])[at]));
  return records;
}

function closeEntryOf(entry: unknown): CloseEntry {
  if (typeof entry !== "object" || entry === null) throw invalid("closes", "names something that is no close");
  const close = entry as Partial<CloseEntry>;
  return { market: close.market, side: close.side, size: close.size, at: close.at, referencePrice: close.referencePrice, slippagePercent: close.slippagePercent, limitPrice: close.limitPrice };
}

export async function closeAll(deps: TradingDeps, request: PerpsCloseAllRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsCloseAllResult> {
  const listed: unknown = request.closes;
  const length = lengthOf(listed);
  if (length === 0) throw invalid("closes", "names no position to close");
  if (length > CLOSE_ALL_MAX) throw invalid("closes", `names more than ${String(CLOSE_ALL_MAX)} positions`);
  // Every slot read into the SDK's own records before the first await: what is sent is what was checked, whatever the
  // caller's list or its entries do meanwhile.
  const entries = slotsOf(listed, length, closeEntryOf);
  const address = request.address;
  const session = sessionOf(deps, address, agent);
  // The key as handed, for every leg: what the caller does with its own object meanwhile reaches none of them.
  const key: PerpsAgentKey = { secretKey: agent.secretKey };
  const markets = await readPressMarkets(deps, session.deployment, entries.map((close) => close.market), options);
  const seen = new Set<number>();
  const closes = entries.map((close) => {
    const market = marketNamed(markets, close.market);
    const id = market.wire.market;
    if (seen.has(id)) throw invalid("closes", "names a market twice");
    seen.add(id);
    if (close.side !== "long" && close.side !== "short") throw invalid("side", "is neither long nor short");
    const side: PerpsSide = close.side === "long" ? "sell" : "buy";
    const order = { address, market: id, side, size: close.size as string, reduceOnly: true } as const;
    const lot = market.units.lotsPerUnit;
    const lots = Number(lotsOf(market, close.size));
    if (close.at === "market") {
      // The bound `trade` signs, checked as it checks it, so a close it would refuse fails the batch before any is sent.
      const worst = slippageBoundOf(side, ratio("referencePrice", close.referencePrice, true), ratio("slippagePercent", close.slippagePercent, false), market);
      const terms: OrderTerms = { side, lots, kind: { type: "market" }, limit_price: Number(worst), reduce_only: true, isolated_margin: 0 };
      return { id, lot, at: "market", terms, ttlMs: SIGNED_TTL_MS, request: { ...order, referencePrice: close.referencePrice as string, slippagePercent: close.slippagePercent as string } } as const;
    }
    if (close.at === "limit") {
      const terms: OrderTerms = { side, lots, kind: { type: "limit" }, limit_price: priceOf("limitPrice", close.limitPrice, market, side === "buy" ? "floor" : "ceil"), reduce_only: true, isolated_margin: 0 };
      return { id, lot, at: "limit", terms, ttlMs: RESTING_ORDER_TTL_MS, request: { ...order, type: "limit", limitPrice: close.limitPrice as string } } as const;
    }
    throw invalid("at", "is neither market nor limit");
  });
  type Close = (typeof closes)[number];
  const failed = (close: Close, error: unknown): PerpsCloseOutcome => ({ market: close.id, status: "failed", error: plainFailure(sentFailure(error, "perps: the close could not be sent")) });
  const lotChanged = refusal("lot-changed", "the market's lot changed since the order was checked, so its size and price would be read on other shares");
  // Every close in one exchange, each refused alone, behind a check of each market's lot: a close whose market reads
  // another lot by then (a share split reopened it) is not sent. A close the standing tiers no longer cover is refused
  // `no_quote` before any fill, and sent again as `trade` sends one, which takes a quote.
  const outcomes: PerpsCloseOutcome[] = [];
  let latest: PerpsAnswered = {};
  // Once an exchange's answer is lost, no later account states what the call did.
  let lost = false;
  // Half an exchange each: a close and its check.
  for (const chunk of chunked(closes, BATCH_MAX / 2)) {
    const build = (list: readonly MarketState[]) => {
      const legs = chunk.map((close) => ({ close, market: marketNamed(list, close.id) }));
      const sent = legs.filter((leg) => leg.market.units.lotsPerUnit === leg.close.lot);
      return {
        legs,
        sent,
        checks: sent.length,
        items: [...sent.map((leg) => marketCheck(leg.market, null, null)), ...sent.map((leg) => ({ action: { order: signedOrder(deps, session, leg.market, leg.close.terms, leg.close.ttlMs) }, stop: false }))],
      };
    };
    let answered: Awaited<ReturnType<typeof sendChecked<ReturnType<typeof build>>>>;
    try {
      answered = await sendChecked(deps, session, markets, build, options);
    } catch (error) {
      for (const close of chunk) outcomes.push(failed(close, error));
      lost = true;
      continue;
    }
    const { built, answer } = answered;
    latest = answeredTrading(session, answered.markets, answer.account);
    for (const { close, market } of built.legs) {
      const at = built.sent.findIndex((leg) => leg.close === close);
      if (at < 0) {
        outcomes.push(failed(close, lotChanged));
        continue;
      }
      const outcome = answer.outcomes[built.checks + at];
      if (close.at === "market" && outcome?.kind === "refused" && refusedWith(outcome.error, [NO_QUOTE])) {
        try {
          const sent = (await trade(deps, close.request, key, options, close.lot)).order;
          outcomes.push({ market: close.id, status: "sent", order: sent });
          latest = tradingOf(sent);
        } catch (error) {
          outcomes.push(failed(close, error));
          lost = true;
        }
        continue;
      }
      try {
        outcomes.push({ market: close.id, status: "sent", order: orderAt(session, answered.markets, market, outcome) });
      } catch (error) {
        outcomes.push(failed(close, error));
      }
    }
  }
  return { outcomes, ...(lost ? {} : latest) };
}

export async function cancelAll(deps: PerpsDeps, request: PerpsCancelAllRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsCancelAllResult> {
  const listed: unknown = request.orderIds;
  const length = lengthOf(listed);
  if (length === 0) throw invalid("orderIds", "names no order to cancel");
  if (length > CANCEL_ALL_MAX) throw invalid("orderIds", `names more than ${String(CANCEL_ALL_MAX)} orders`);
  const seen = new Set<number>();
  const sends = slotsOf(listed, length, (orderId) => {
    let id: number;
    try {
      id = orderIdOf(orderId);
    } catch {
      throw invalid("orderIds", `names ${orderId === undefined ? "nothing" : JSON.stringify(orderId)}, which is not an order's id`);
    }
    if (seen.has(id)) throw invalid("orderIds", "names an order twice");
    seen.add(id);
    return { orderId: orderId as string, id };
  });
  const session = sessionOf(deps, request.address, agent);
  const read = answerMarkets(deps, session, options);
  const outcomes: PerpsCancelOutcome[] = [];
  let account: WireAccount | null = null;
  // Once an exchange's answer is lost, no later account states what the call did.
  let lost = false;
  for (const chunk of chunked(sends)) {
    let answer: WireBatchAnswer;
    try {
      answer = await sendBatch(session, chunk.map(({ id }) => ({ action: { cancel: signCancel(session.signer, { account: session.account, order_id: id }) }, stop: false })), options);
    } catch (error) {
      const failure = plainFailure(sentFailure(error, "perps: the cancel could not be sent"));
      for (const { orderId } of chunk) outcomes.push({ orderId, status: "failed", error: failure });
      lost = true;
      continue;
    }
    account = answer.account;
    for (const [at, { orderId }] of chunk.entries()) {
      const refused = refusalAt(answer.outcomes[at]);
      outcomes.push(refused === undefined ? { orderId, status: "cancelled" } : { orderId, status: "failed", error: plainFailure(refused) });
    }
  }
  return { outcomes, ...writeAnswered(session, await read, lost ? null : account) };
}

function orderIdOf(value: unknown): number {
  const orderId = typeof value === "string" && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(orderId)) throw invalid("orderId", "is not an order's id");
  return orderId;
}

export async function adjustMargin(deps: TradingDeps, request: PerpsMarginRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsAnswered> {
  const session = sessionOf(deps, request.address, agent);
  const market: unknown = request.market;
  const direction: unknown = request.direction;
  const amount: unknown = request.amount;
  if (typeof market !== "number" || !Number.isSafeInteger(market) || market < 0 || market > 0xffff) throw invalid("market", "is not a market's id");
  if (direction !== "add" && direction !== "remove") throw invalid("direction", "is neither add nor remove");
  const parsed = typeof amount === "string" ? parseAmount(amount, session.deployment.asset) : null;
  if (parsed === null) throw invalid("amount", "must be a decimal string");
  if (!parsed.ok) throw invalid("amount", `is ${parsed.reason}: ${JSON.stringify(amount)}`);
  const atoms = parsed.amount.atoms;
  if (atoms <= 0n) throw invalid("amount", "must be greater than zero");
  if (atoms > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid("amount", "is beyond any amount the engine takes");
  const adjust = signAdjustMargin(session.signer, { account: session.account, market, delta: direction === "add" ? Number(atoms) : -Number(atoms), nonce: deps.nonce() });
  const [account, markets] = await Promise.all([session.api.adjustMargin(adjust, options), answerMarkets(deps, session, options)]);
  return writeAnswered(session, markets, account);
}

/** The leverage checked against the market list a screen read, as a cross market order is priced, then the one signed exchange. */
export async function setLeverage(deps: TradingDeps, request: PerpsLeverageRequest, agent: PerpsAgentKey, options: ReadOptions = {}): Promise<PerpsAnswered> {
  const session = sessionOf(deps, request.address, agent);
  const asked = { market: request.market, leverage: request.leverage };
  const markets = await readPressMarkets(deps, session.deployment, [asked.market], options);
  const market = marketNamed(markets, asked.market);
  const leverage = leverageHundredths(asked.leverage, market.wire.initialMarginPpm);
  if (!leverage.ok) throw invalid("leverage", leverage.reason === "malformed" ? "is not a positive decimal of at most two places" : leverage.reason === "below-min" ? "is under 1x" : "is above the market's largest");
  const account = await session.api.setLeverage(signSetLeverage(session.signer, { account: session.account, market: market.wire.market, leverage_x100: Number(leverage.hundredths), nonce: deps.nonce() }), options);
  return answeredTrading(session, markets, account);
}
