import type { ChainContext } from "../chain/context.js";
import type { NetworkRegistry } from "./registry.js";
import type { PerpsApi } from "./api.js";
import { approveApiKey, readApiKeys, revokeApiKey } from "./api-keys.js";
import { approveBuilderFee, readBuilderEarnings, readBuilders } from "./builders.js";
import { executeCancelExit, executeEnableTrading, executeExecuteExit, executeFund, executeRequestExit, executeWithdraw, previewFund, readFundSources } from "./wallet.js";
import { perpsFundingSecondsLeft } from "./math.js";
import { createAgent } from "./message.js";
import { accountOf, apiOf, deploymentOf, marketAtPrices, marketOf, ownerOf, perpsDayVolumeOf, pricesCover, readCandles, readDayChange, readFundingHistory, readMarketTrades, readOwnerState, readTradingHistory, readSharedMarkets } from "./reads.js";
import { adjustMargin, cancelAll, cancelOrder, closeAll, getFills, getFundingPayments, getOrderHistory, getPortfolio, moveTpSl, placeOrder, requestQuote, reverse, setLeverage, setTpSl, trade, type TradingDeps } from "./trading.js";
import { makerQuotesOf, openMakerQuoteStream, openPriceStream } from "./stream.js";
import { malformed } from "./errors.js";
import { randomBytes } from "../platform/host.js";
import type { PerpsBuilderCode, PerpsNativeOperations } from "./core-types.js";
import type { WebSocketFactory } from "../transport/socket.js";

/** The engine's WebSocket and the platform's socket to open it with. */
export interface PerpsStreamUpstream {
  readonly url: string;
  readonly webSocket: WebSocketFactory;
}

/** `api` is `null` without the `perps` upstream: what asks the engine then rejects before any request, and what the chain alone answers still reads. */
/** `builder`: the builder code every order this instance signs carries (`PerpsUpstreamOptions.builder`). */
export function createPerpsNativeOperations(chain: ChainContext, registry: NetworkRegistry, api: PerpsApi | null, stream: PerpsStreamUpstream | null = null, builder?: PerpsBuilderCode): PerpsNativeOperations {
  // Two instances signing with one key (two tabs) take a random offset into the millisecond, so their orders in one
  // millisecond rarely share a nonce: a clock reads whole milliseconds and cannot set them apart. Each API key has
  // nonces of its own in the engine, so instances signing with different keys never collide.
  // A host with no CSPRNG falls back to `Math.random`: the offset keeps instances apart, it guards nothing.
  const entropy = randomBytes(2);
  const offset = entropy === null ? Math.floor(Math.random() * 1_000) : ((entropy[0] ?? 0) * 256 + (entropy[1] ?? 0)) % 1_000;
  let last = 0;
  const deps: TradingDeps = {
    chain,
    registry,
    api,
    builder,
    // Per instance (ARCHITECTURE.md 5.6): the engine refuses a nonce an unexpired order of the signer's already used, and
    // a margin adjustment or a leverage whose nonce is not above the signer's last of either; the owner and the browser's
    // agent share the account's, and each API key has its own. The clock's millisecond leads the number and it never
    // falls, so a later request's is the higher one.
    nonce: () => {
      last = Math.max(last + 1, Math.floor(chain.clock()) * 1_000 + offset);
      return last;
    },
  };
  return {
    createAgent,
    async markets(options = {}) {
      const deployment = deploymentOf(registry);
      return (await readSharedMarkets(deps, deployment, options)).map((market) => marketOf(deployment, market, chain.clock()));
    },
    async dayVolume(options = {}) {
      const deployment = deploymentOf(registry);
      return perpsDayVolumeOf(deployment, await readSharedMarkets(deps, deployment, options), chain.clock());
    },
    streamPrices(events) {
      if (stream === null || registry.perps == null) return null;
      return openPriceStream(stream.webSocket, stream.url, deploymentOf(registry), events);
    },
    streamMakerQuotes(market, events) {
      if (stream === null || registry.perps == null) return null;
      return openMakerQuoteStream(stream.webSocket, stream.url, deploymentOf(registry), market, chain.clock, events);
    },
    async makerQuotes(market, options = {}) {
      const started = chain.clock();
      const quote = await apiOf(deps).makerQuotes(market, options);
      if (quote.market !== market) throw malformed("v2/maker-quotes", "market", "does not match the requested market");
      return makerQuotesOf(quote, deploymentOf(registry), Math.max(0, chain.clock() - started));
    },
    withPrices(markets, prices) {
      const nowMs = chain.clock();
      return markets.map((market) => marketAtPrices(market, prices[String(market.id)], nowMs));
    },
    pricesCover,
    fundingSecondsLeft: () => perpsFundingSecondsLeft(chain.clock()),
    candles: (request, options) => readCandles(deps, request, options),
    dayChange: (request, options) => readDayChange(deps, request, options),
    fundingHistory: (request, options) => readFundingHistory(deps, request, options),
    marketTrades: (request, options) => readMarketTrades(deps, request, options),
    async account(request, options = {}) {
      const deployment = deploymentOf(registry);
      return accountOf(deployment, await readOwnerState(chain, deployment, ownerOf(request.address), options), chain.clock());
    },
    portfolio: (request, agent, options) => getPortfolio(deps, request, agent, options),
    fills: (request, options) => getFills(deps, request, options),
    orderHistory: (request, options) => getOrderHistory(deps, request, options),
    fundingPayments: (request, options) => getFundingPayments(deps, request, options),
    tradingHistory: (request, options) => readTradingHistory(deps, request, options),
    fundSources: (request, options) => readFundSources(deps, request, options),
    previewFund: (request, options) => previewFund(deps, request, options),
    fund: (prepared, signer, options) => executeFund(deps, prepared, signer, options),
    enableTrading: (request, signer, options) => executeEnableTrading(deps, request, signer, options),
    apiKeys: (request, options) => readApiKeys(deps, request, options),
    approveApiKey: (request, signer, options) => approveApiKey(deps, request, signer, options),
    revokeApiKey: (request, signer, options) => revokeApiKey(deps, request, signer, options),
    builders: (request, options) => readBuilders(deps, request, options),
    builderEarnings: (request, options) => readBuilderEarnings(deps, request, options),
    approveBuilderFee: (request, signer, options) => approveBuilderFee(deps, request, signer, options),
    withdraw: (request, signer, options) => executeWithdraw(deps, request, signer, options),
    requestExit: (request, signer, options) => executeRequestExit(deps, request, signer, options),
    cancelExit: (request, signer, options) => executeCancelExit(deps, request, signer, options),
    executeExit: (request, signer, options) => executeExecuteExit(deps, request, signer, options),
    requestQuote: (request, agent, options) => requestQuote(deps, request, agent, options),
    placeOrder: (request, agent, options) => placeOrder(deps, request, agent, options),
    trade: (request, agent, options) => trade(deps, request, agent, options),
    setTpSl: (request, agent, options) => setTpSl(deps, request, agent, options),
    moveTpSl: (request, agent, options) => moveTpSl(deps, request, agent, options),
    reverse: (request, agent, options) => reverse(deps, request, agent, options),
    cancelOrder: (request, agent, options) => cancelOrder(deps, request, agent, options),
    closeAll: (request, agent, options) => closeAll(deps, request, agent, options),
    cancelAll: (request, agent, options) => cancelAll(deps, request, agent, options),
    adjustMargin: (request, agent, options) => adjustMargin(deps, request, agent, options),
    setLeverage: (request, agent, options) => setLeverage(deps, request, agent, options),
  };
}
