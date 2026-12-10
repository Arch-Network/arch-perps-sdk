import { isReadError } from "../transport/read-error.js";
import type { WebSocketFactory, WebSocketHandle } from "../transport/socket.js";
import { MAKER_QUOTES_STREAM, parseMakerQuotesMessage, parsePricesMessage, type WireMakerQuotes } from "./api.js";
import { malformed } from "./errors.js";
import { marketUnits, sizeOfLots } from "./math.js";
import { pricesOf, type Deployment } from "./reads.js";
import type { PerpsMakerQuotes, PerpsMakerQuoteStreamEvents, PerpsPriceStream, PerpsPriceStreamEnd, PerpsPriceStreamEvents } from "./core-types.js";

const SUBSCRIBE_PRICES = JSON.stringify({ subscribe: "prices" });
/** The close frames the engine sends (`perps/README.md`, the table under the stream): a refusal, and a stop. Its 1013 (`busy`, `lagged`) is a stream to open again, as a dropped one is. */
const REFUSED = 1008;
const STOPPING = 1012;
const UNREADABLE = 1003;

function endOf(code: number, reason: string): PerpsPriceStreamEnd {
  return { kind: code === REFUSED ? "refused" : code === STOPPING ? "stopping" : "dropped", code, reason };
}

export function openPriceStream(webSocket: WebSocketFactory, url: string, deployment: Deployment, events: PerpsPriceStreamEvents): PerpsPriceStream {
  return openStream(webSocket, url, SUBSCRIBE_PRICES, (data) => {
    const wire = parsePricesMessage(data);
    return wire === null ? null : pricesOf(deployment, wire);
  }, events.onPrices, events.onEnd);
}

export function openMakerQuoteStream(webSocket: WebSocketFactory, url: string, deployment: Deployment, market: number, clock: () => number, events: PerpsMakerQuoteStreamEvents): PerpsPriceStream {
  let fastestOffset = Infinity;
  return openStream<PerpsMakerQuotes>(webSocket, url, JSON.stringify({ subscribe: "maker_quotes", market }), (data) => {
    const wire = parseMakerQuotesMessage(data);
    if (wire === null || wire.market !== market) return null;
    const { asOfMs } = wire;
    // Server and client wall clocks can differ. Use the quickest arrival on this connection as
    // the baseline so later frames delayed by the network lose only their excess transit time.
    const offset = clock() - asOfMs - wire.ageMs;
    fastestOffset = Math.min(fastestOffset, offset);
    const age = offset - fastestOffset;
    return makerQuotesOf(wire, deployment, age);
  }, events.onQuotes, events.onEnd);
}

export function makerQuotesOf(wire: WireMakerQuotes, deployment: Deployment, age: number): PerpsMakerQuotes {
  const { market, asOfMs, model } = wire;
  const validForMs = Math.max(0, wire.validForMs - wire.ageMs - age);
  if (model === null || validForMs === 0) return { market, asOfMs, validForMs: 0, lotSize: null, maxSize: null, model: null };
  const units = marketUnits(wire.lotsPerUnit, deployment.asset.decimals);
  if (units === null || wire.maxLots === 0n) throw malformed(MAKER_QUOTES_STREAM, "max_lots", "does not name a usable quote size");
  return { market, asOfMs, validForMs, lotSize: sizeOfLots(1n, units), maxSize: sizeOfLots(wire.maxLots, units), model };
}

function openStream<T>(webSocket: WebSocketFactory, url: string, subscription: string, parse: (data: unknown) => T | null, onMessage: (value: T) => void, onEnd: (end: PerpsPriceStreamEnd) => void): PerpsPriceStream {
  let ended = false;
  let socket: WebSocketHandle | null = null;
  // A platform may open before the factory returns; the subscription is sent once both have happened.
  let opened = false;
  // Set from inside the platform's callbacks, which the compiler cannot follow.
  const pending = { close: false };
  const subscribe = (): void => {
    if (!ended && opened && socket !== null) socket.send(subscription);
  };
  const end = (outcome: PerpsPriceStreamEnd): void => {
    if (ended) return;
    ended = true;
    onEnd(outcome);
  };
  socket = webSocket(url, {
    onOpen: () => {
      opened = true;
      subscribe();
    },
    onMessage: (data) => {
      if (ended) return;
      let result;
      try {
        result = parse(data);
      } catch (error) {
        if (!isReadError(error)) throw error;
        end({ kind: "malformed", code: UNREADABLE, reason: error.message });
        // A browser lets a page close with 1000 or 3000-4999 alone; the end reported is the SDK's reading. A platform
        // that delivers before the factory returns is closed once it has.
        if (socket === null) pending.close = true;
        else socket.close(1000, "malformed");
        return;
      }
      if (result !== null) onMessage(result);
    },
    onClose: (code, reason) => end(endOf(code, reason)),
  });
  if (pending.close) socket.close(1000, "malformed");
  subscribe();
  const handle = socket;
  return {
    close() {
      if (ended) return;
      ended = true;
      handle.close(1000, "");
    },
  };
}
