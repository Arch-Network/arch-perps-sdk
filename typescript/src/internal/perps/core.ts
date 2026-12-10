import type { ChainContext } from "../chain/context.js";
import type { WebSocketFactory } from "../transport/socket.js";
import type { PerpsApi } from "./api.js";
import type { PerpsNativeOperations } from "./core-types.js";
import { perpsFundingSecondsLeft } from "./math.js";
import { createAgent } from "./message.js";
import { accountOf, deploymentOf, marketAtPrices, marketOf, ownerOf, perpsDayVolumeOf, pricesCover, readAgents, readCandles, readDayChange, readFundingHistory, readMarketTrades, readOwnerState, readSharedMarkets, readTradingHistory } from "./reads.js";
import type { NetworkRegistry } from "./registry.js";
import { openPriceStream } from "./stream.js";
import { adjustMargin, cancelAll, cancelOrder, closeAll, getFills, getFundingPayments, getOrderHistory, getPortfolio, moveTpSl, placeOrder, requestQuote, reverse, setLeverage, setTpSl, trade, type TradingDeps } from "./trading.js";
import { executeCancelExit, executeEnableTrading, executeExecuteExit, executeFund, executeRegisterAgent, executeRequestExit, executeRevokeAgent, executeWithdraw, previewFund, readFundSources } from "./wallet.js";

/** The engine's WebSocket and the platform's socket to open it with. */
export interface PerpsStreamUpstream {
  readonly url: string;
  readonly webSocket: WebSocketFactory;
}

/** `api` is `null` without the `perps` upstream: what asks the engine then rejects before any request, and what the chain alone answers still reads. */
export function createPerpsNativeOperations(chain: ChainContext, registry: NetworkRegistry, api: PerpsApi | null, stream: PerpsStreamUpstream | null = null): PerpsNativeOperations {
  // Two instances in one millisecond (two tabs) start apart.
  let sequence = Math.floor(chain.clock() * 1_000) % 1_000;
  const deps: TradingDeps = {
    chain,
    registry,
    api,
    // Per instance (ARCHITECTURE.md 5.6): the engine refuses a nonce an account's unexpired order already used, and a
    // margin adjustment or a leverage whose nonce is not above the account's last of either. The clock's millisecond
    // leads the number, so a later request's is the higher one.
    nonce: () => {
      sequence = (sequence + 1) % 1_000;
      return Math.floor(chain.clock()) * 1_000 + sequence;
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
    agents: (request, options) => readAgents(deps, request, options),
    registerAgent: (request, signer, options) => executeRegisterAgent(deps, request, signer, options),
    revokeAgent: (request, signer, options) => executeRevokeAgent(deps, request, signer, options),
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
