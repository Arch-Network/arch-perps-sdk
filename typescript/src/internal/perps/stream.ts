import { isReadError } from "../transport/read-error.js";
import type { WebSocketFactory, WebSocketHandle } from "../transport/socket.js";
import { parsePricesMessage } from "./api.js";
import { pricesOf, type Deployment } from "./reads.js";
import type { PerpsPriceStream, PerpsPriceStreamEnd, PerpsPriceStreamEvents } from "./core-types.js";

const SUBSCRIBE_PRICES = JSON.stringify({ subscribe: "prices" });
/** The close frames the engine sends (`perps/README.md`, the table under the stream): a refusal, and a stop. Its 1013 (`busy`, `lagged`) is a stream to open again, as a dropped one is. */
const REFUSED = 1008;
const STOPPING = 1012;
const UNREADABLE = 1003;

function endOf(code: number, reason: string): PerpsPriceStreamEnd {
  return { kind: code === REFUSED ? "refused" : code === STOPPING ? "stopping" : "dropped", code, reason };
}

export function openPriceStream(webSocket: WebSocketFactory, url: string, deployment: Deployment, events: PerpsPriceStreamEvents): PerpsPriceStream {
  let ended = false;
  let socket: WebSocketHandle | null = null;
  // A platform may open before the factory returns; the subscription is sent once both have happened.
  let opened = false;
  // Set from inside the platform's callbacks, which the compiler cannot follow.
  const pending = { close: false };
  const subscribe = (): void => {
    if (!ended && opened && socket !== null) socket.send(SUBSCRIBE_PRICES);
  };
  const end = (outcome: PerpsPriceStreamEnd): void => {
    if (ended) return;
    ended = true;
    events.onEnd(outcome);
  };
  socket = webSocket(url, {
    onOpen: () => {
      opened = true;
      subscribe();
    },
    onMessage: (data) => {
      if (ended) return;
      let prices;
      try {
        const wire = parsePricesMessage(data);
        prices = wire === null ? null : pricesOf(deployment, wire);
      } catch (error) {
        if (!isReadError(error)) throw error;
        end({ kind: "malformed", code: UNREADABLE, reason: error.message });
        // A browser lets a page close with 1000 or 3000-4999 alone; the end reported is the SDK's reading. A platform
        // that delivers before the factory returns is closed once it has.
        if (socket === null) pending.close = true;
        else socket.close(1000, "malformed");
        return;
      }
      if (prices !== null) events.onPrices(prices);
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
