import { describe, expect, it } from "vitest";

import { createSdk, mergePerpsPrices, type Fetch, type NetworkRegistry, type PerpsMarketPrices, type PerpsPriceStreamEnd, type Sdk, type WebSocketEvents, type WebSocketFactory } from "../../src/index.js";
import { recordedRegistry } from "../fixtures/recorded-registry.js";

// The engine's `prices` stream (`perps/crates/server/src/app.rs`, `MarketPrices`) through `createSdk` over a scripted
// socket, and the overlay of what it streams on the market list `GET /v1/markets` answers.

const MINT = "ab".repeat(32);
const REGISTRY: NetworkRegistry = {
  ...recordedRegistry("mainnet"),
  tokens: [...recordedRegistry("mainnet").tokens, { symbol: "pUSD", decimals: 6, mint: MINT }],
  perps: { programId: "7a".repeat(32), exchange: "9a".repeat(32), collateralToken: "pUSD" },
};

const MARKED_AT = 1_795_063_625_539;
const NOW = MARKED_AT + 2_000;

/** `GET /v1/markets` as the local engine answered it on 2026-11-19, with open interest and a day's candles set. */
const BTC = { market: 0, symbol: "BTC-PERP", lots_per_unit: 10000, index_price: 6368096, mark_price: 6368096, mark_at_ms: MARKED_AT, levels: [{ max_lots: 10000, bid: 6367459, ask: 6368733 }], funding_rate_ppm_per_hour: -12, long_lots: 25000, short_lots: 5000, initial_margin_ppm: 50000, maintenance_margin_ppm: 25000, max_order_lots: 100000, max_position_lots: 1000000, open_24h: 6200000, open_24h_at_ms: MARKED_AT - 86_400_000, high_24h: 6400000, low_24h: 6100000 };
const ETH = { market: 1, symbol: "ETH-PERP", lots_per_unit: 1000, index_price: 1804331, mark_price: 1804331, mark_at_ms: MARKED_AT, levels: [], funding_rate_ppm_per_hour: 0, long_lots: 0, short_lots: 0, initial_margin_ppm: 50000, maintenance_margin_ppm: 25000, max_order_lots: 250000, max_position_lots: 2500000 };

interface ScriptedSocket {
  readonly url: string;
  readonly events: WebSocketEvents;
  readonly sent: string[];
  closed: { code: number; reason: string } | null;
}

function scripted(): { readonly factory: WebSocketFactory; readonly sockets: ScriptedSocket[] } {
  const sockets: ScriptedSocket[] = [];
  const factory: WebSocketFactory = (url, events) => {
    const socket: ScriptedSocket = { url, events, sent: [], closed: null };
    sockets.push(socket);
    return {
      send: (text) => void socket.sent.push(text),
      close: (code, reason) => {
        socket.closed = { code, reason };
      },
    };
  };
  return { factory, sockets };
}

function sdkOver(markets: readonly object[], webSocket?: WebSocketFactory, now = NOW): Sdk {
  const fetch: Fetch = (url) => Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(url.endsWith("/v1/markets") ? JSON.stringify(markets) : "{}") });
  return createSdk({
    networkId: "mainnet",
    fetch,
    indexerRpc: { baseUrl: "https://rpc.test" },
    indexerRest: { baseUrl: "https://rest.test" },
    validatorRpc: { baseUrl: "https://node.test" },
    perps: { baseUrl: "https://perps.test", streamUrl: "wss://perps.test/v1/ws" },
    ...(webSocket === undefined ? {} : { webSocket }),
    registry: REGISTRY,
    clock: () => now,
  });
}

function pricesMessage(...markets: readonly object[]): string {
  return JSON.stringify({ type: "prices", markets });
}

const BTC_TICK = { market: 0, lots_per_unit: 10000, index_price: 6400000, mark_price: 6400000, mark_at_ms: MARKED_AT + 1_000, funding_rate_ppm_per_hour: -15 };

describe("sdk.perps.streamPrices", () => {
  it("subscribes once the socket opens and hands each prices message over in the collateral per unit", () => {
    const { factory, sockets } = scripted();
    const received: (readonly PerpsMarketPrices[])[] = [];
    const ends: PerpsPriceStreamEnd[] = [];
    const stream = sdkOver([BTC], factory).perps.streamPrices({ onPrices: (prices) => void received.push(prices), onEnd: (end) => void ends.push(end) });
    expect(stream).not.toBeNull();
    const [socket] = sockets;
    expect(socket?.url).toBe("wss://perps.test/v1/ws");
    expect(socket?.sent).toEqual([]);
    socket?.events.onOpen();
    expect(socket?.sent).toEqual(['{"subscribe":"prices"}']);
    socket?.events.onMessage(pricesMessage(BTC_TICK));
    expect(received).toEqual([
      [
        {
          market: 0,
          lotSize: "0.0001",
          indexPrice: "64000",
          markPrice: "64000",
          markAt: "2026-11-19T04:47:06.539Z",
          fundingRatePercentPerHour: "-0.0015",
          fundingRatePercentPer8Hours: "-0.012",
          fundingRatePercentPerYear: "-13.14",
        },
      ],
    ]);
    expect(ends).toEqual([]);
  });

  it("passes over a message of another type, and reads the engine's refusal from its close frame", () => {
    const { factory, sockets } = scripted();
    const ends: PerpsPriceStreamEnd[] = [];
    sdkOver([BTC], factory).perps.streamPrices({ onPrices: () => expect.unreachable(), onEnd: (end) => void ends.push(end) });
    const [socket] = sockets;
    socket?.events.onOpen();
    socket?.events.onMessage(JSON.stringify({ type: "error", error: "expected a subscribe message" }));
    socket?.events.onClose(1008, "expected a subscribe message");
    socket?.events.onClose(1006, "");
    expect(ends).toEqual([{ kind: "refused", code: 1008, reason: "expected a subscribe message" }]);
  });

  it("tells a stopping engine and a dropped connection apart", () => {
    const { factory, sockets } = scripted();
    const ends: PerpsPriceStreamEnd[] = [];
    const sdk = sdkOver([BTC], factory);
    sdk.perps.streamPrices({ onPrices: () => undefined, onEnd: (end) => void ends.push(end) });
    sdk.perps.streamPrices({ onPrices: () => undefined, onEnd: (end) => void ends.push(end) });
    sockets[0]?.events.onClose(1012, "stopping");
    sockets[1]?.events.onClose(1006, "");
    expect(ends.map((end) => end.kind)).toEqual(["stopping", "dropped"]);
  });

  it("reads an engine with no place for the stream, or one it fell behind on, as a connection to open again", () => {
    const { factory, sockets } = scripted();
    const ends: PerpsPriceStreamEnd[] = [];
    const sdk = sdkOver([BTC], factory);
    sdk.perps.streamPrices({ onPrices: () => undefined, onEnd: (end) => void ends.push(end) });
    sdk.perps.streamPrices({ onPrices: () => undefined, onEnd: (end) => void ends.push(end) });
    sockets[0]?.events.onMessage(JSON.stringify({ type: "error", error: "busy" }));
    sockets[0]?.events.onClose(1013, "busy");
    sockets[1]?.events.onClose(1013, "lagged");
    expect(ends).toEqual([
      { kind: "dropped", code: 1013, reason: "busy" },
      { kind: "dropped", code: 1013, reason: "lagged" },
    ]);
  });

  it("ends a stream whose message it cannot read, and closes the socket", () => {
    const { factory, sockets } = scripted();
    const ends: PerpsPriceStreamEnd[] = [];
    sdkOver([BTC], factory).perps.streamPrices({ onPrices: () => expect.unreachable(), onEnd: (end) => void ends.push(end) });
    const [socket] = sockets;
    socket?.events.onOpen();
    socket?.events.onMessage(pricesMessage({ ...BTC_TICK, index_price: -1 }));
    socket?.events.onMessage(pricesMessage(BTC_TICK));
    expect(ends.map((end) => end.kind)).toEqual(["malformed"]);
    expect(ends[0]?.code).toBe(1003);
    expect(socket?.closed?.code).toBe(1000);
  });

  it("says nothing of a stream the app closed", () => {
    const { factory, sockets } = scripted();
    const stream = sdkOver([BTC], factory).perps.streamPrices({ onPrices: () => expect.unreachable(), onEnd: () => expect.unreachable() });
    stream?.close();
    sockets[0]?.events.onOpen();
    sockets[0]?.events.onMessage(pricesMessage(BTC_TICK));
    sockets[0]?.events.onClose(1000, "");
    expect(sockets[0]?.closed).toEqual({ code: 1000, reason: "" });
    expect(sockets[0]?.sent).toEqual([]);
  });

  it("closes a socket whose platform delivers an unreadable message before the socket is handed back", () => {
    const closes: number[] = [];
    const ends: PerpsPriceStreamEnd[] = [];
    const eager: WebSocketFactory = (_url, events) => {
      events.onOpen();
      events.onMessage("not json");
      return { send: () => expect.unreachable(), close: (code) => void closes.push(code) };
    };
    sdkOver([BTC], eager).perps.streamPrices({ onPrices: () => expect.unreachable(), onEnd: (end) => void ends.push(end) });
    expect(ends.map((end) => end.kind)).toEqual(["malformed"]);
    expect(closes).toEqual([1000]);
  });

  it("opens nothing on an instance without the platform's socket", () => {
    expect(sdkOver([BTC]).perps.streamPrices({ onPrices: () => undefined, onEnd: () => undefined })).toBeNull();
  });
});

describe("sdk.perps.fundingSecondsLeft", () => {
  it("counts to the next turn of the UTC hour on the SDK's clock", () => {
    const hour = Date.parse("2026-12-08T14:00:00.000Z");
    expect(sdkOver([], undefined, hour + 55 * 60_000).perps.fundingSecondsLeft()).toBe(300);
    expect(sdkOver([], undefined, hour).perps.fundingSecondsLeft()).toBe(3600);
  });
});

describe("sdk.perps.withPrices", () => {
  async function streamed(...ticks: readonly object[]): Promise<readonly PerpsMarketPrices[]> {
    const { factory, sockets } = scripted();
    let received: readonly PerpsMarketPrices[] = [];
    sdkOver([BTC], factory).perps.streamPrices({ onPrices: (prices) => void (received = prices), onEnd: () => undefined });
    sockets[0]?.events.onMessage(pricesMessage(...ticks));
    return Promise.resolve(received);
  }

  it("states a market at a later tick exactly as the engine's list at that tick would", async () => {
    const read = await sdkOver([BTC, ETH]).perps.markets();
    const prices = mergePerpsPrices(null, await streamed(BTC_TICK));
    const later = await sdkOver([{ ...BTC, index_price: BTC_TICK.index_price, mark_price: BTC_TICK.mark_price, mark_at_ms: BTC_TICK.mark_at_ms, funding_rate_ppm_per_hour: BTC_TICK.funding_rate_ppm_per_hour }, ETH]).perps.markets();
    const shown = sdkOver([BTC, ETH]).perps.withPrices(read, prices);
    expect(shown).toEqual(later);
    expect(shown[0]?.change24h?.percent).toBe("3.23");
    expect(shown[0]?.openInterestValue).toBe("192000");
    expect(shown[1]).toBe(read[1]);
  });

  it("keeps the list's prices where the stream's are no later, or in another lot", async () => {
    const read = await sdkOver([BTC]).perps.markets();
    const sdk = sdkOver([BTC]);
    const earlier = mergePerpsPrices(null, await streamed({ ...BTC_TICK, mark_at_ms: MARKED_AT }));
    expect(sdk.perps.withPrices(read, earlier)[0]).toBe(read[0]);
    const cut = mergePerpsPrices(null, await streamed({ ...BTC_TICK, lots_per_unit: 100000, index_price: 640000, mark_price: 640000 }));
    expect(sdk.perps.withPrices(read, cut)[0]).toBe(read[0]);
  });
});

describe("sdk.perps.withPrices across a split and over time", () => {
  async function pricesOf(...ticks: readonly object[]): Promise<ReturnType<typeof mergePerpsPrices>> {
    const { factory, sockets } = scripted();
    let received: readonly PerpsMarketPrices[] = [];
    sdkOver([BTC], factory).perps.streamPrices({ onPrices: (prices) => void (received = prices), onEnd: () => undefined });
    sockets[0]?.events.onMessage(pricesMessage(...ticks));
    return Promise.resolve(mergePerpsPrices(null, received));
  }

  it("takes no price marked at or after a declared split's reopening, though the lot is the same", async () => {
    const reopensAt = MARKED_AT + 1_000;
    const splitting = { ...BTC, split: { close_at_ms: MARKED_AT - 1_000, reopen_at_ms: reopensAt, shares_after: 3, shares_before: 1, closed: true } };
    const sdk = sdkOver([splitting]);
    const read = await sdk.perps.markets();
    const after = await pricesOf({ ...BTC_TICK, mark_at_ms: reopensAt, index_price: 2133333, mark_price: 2133333 });
    expect(sdk.perps.withPrices(read, after)[0]).toBe(read[0]);
    expect(sdk.perps.pricesCover(read, after)).toBe(false);
    const before = await pricesOf({ ...BTC_TICK, mark_at_ms: reopensAt - 1 });
    expect(sdk.perps.withPrices(read, before)[0]?.indexPrice).toBe("64000");
    expect(sdk.perps.pricesCover(read, before)).toBe(true);
  });

  it("drops the day's move once the anchor the list read is too far behind the price", async () => {
    const read = await sdkOver([BTC]).perps.markets();
    const late = MARKED_AT + 3_600_000;
    const prices = await pricesOf({ ...BTC_TICK, mark_at_ms: late });
    const shown = sdkOver([BTC], undefined, late + 1_000).perps.withPrices(read, prices);
    expect(shown[0]?.indexPrice).toBe("64000");
    expect(shown[0]?.change24h).toBeNull();
  });

  it("drops the day's move of a market no price reaches once its mark is a quarter of an hour old", async () => {
    const read = await sdkOver([BTC, ETH]).perps.markets();
    const prices = await pricesOf({ ...BTC_TICK, mark_at_ms: MARKED_AT + 600_000 });
    const later = sdkOver([BTC, ETH], undefined, MARKED_AT + 1_000_000);
    const [btc, eth] = later.perps.withPrices(read, prices);
    expect(btc?.change24h).not.toBeNull();
    expect(read[1]?.change24h).toBeNull();
    expect(eth).toBe(read[1]);
    const ethDay = await sdkOver([{ ...ETH, open_24h: 1700000, open_24h_at_ms: MARKED_AT - 86_400_000, high_24h: 1900000, low_24h: 1600000 }]).perps.markets();
    expect(ethDay[0]?.change24h).not.toBeNull();
    expect(later.perps.withPrices(ethDay, prices)[0]?.change24h).toBeNull();
    expect(sdkOver([BTC, ETH]).perps.pricesCover(read, prices)).toBe(false);
  });
});

describe("sdk.perps.pricesCover", () => {
  it("stops vouching for a market that has stopped ticking while another goes on", async () => {
    const sdk = sdkOver([BTC, ETH]);
    const read = await sdk.perps.markets();
    const { factory, sockets } = scripted();
    const stream = { held: mergePerpsPrices(null, []) };
    sdkOver([BTC], factory).perps.streamPrices({ onPrices: (prices) => void (stream.held = mergePerpsPrices(stream.held, prices)), onEnd: () => undefined });
    const eth = { ...BTC_TICK, market: 1, lots_per_unit: 1000, index_price: 1810000, mark_price: 1810000 };
    sockets[0]?.events.onMessage(pricesMessage(BTC_TICK, eth));
    expect(sdk.perps.pricesCover(read, stream.held)).toBe(true);
    sockets[0]?.events.onMessage(pricesMessage({ ...BTC_TICK, mark_at_ms: BTC_TICK.mark_at_ms + 10_000 }));
    expect(sdk.perps.pricesCover(read, stream.held)).toBe(true);
    sockets[0]?.events.onMessage(pricesMessage({ ...BTC_TICK, mark_at_ms: BTC_TICK.mark_at_ms + 10_001 }));
    expect(sdk.perps.pricesCover(read, stream.held)).toBe(false);
    expect(sdk.perps.withPrices(read, stream.held)[1]?.indexPrice).toBe("1810");
  });
});

describe("mergePerpsPrices", () => {
  it("keeps each market's latest mark, whichever order the ticks arrive in", async () => {
    const { factory, sockets } = scripted();
    const ticks: (readonly PerpsMarketPrices[])[] = [];
    sdkOver([BTC], factory).perps.streamPrices({ onPrices: (prices) => void ticks.push(prices), onEnd: () => undefined });
    sockets[0]?.events.onMessage(pricesMessage(BTC_TICK, { ...BTC_TICK, market: 1, lots_per_unit: 1000 }));
    sockets[0]?.events.onMessage(pricesMessage({ ...BTC_TICK, mark_at_ms: MARKED_AT, index_price: 6300000 }));
    const [first, stale] = ticks;
    const held = mergePerpsPrices(mergePerpsPrices(null, first ?? []), stale ?? []);
    expect(held["0"]?.indexPrice).toBe("64000");
    expect(Object.keys(held)).toEqual(["0", "1"]);
    await Promise.resolve();
  });

  it("holds no market the engine cannot index, so what a tab keeps is one entry a market at most", async () => {
    const { factory, sockets } = scripted();
    const ticks: (readonly PerpsMarketPrices[])[] = [];
    const ends: PerpsPriceStreamEnd[] = [];
    sdkOver([BTC], factory).perps.streamPrices({ onPrices: (prices) => void ticks.push(prices), onEnd: (end) => void ends.push(end) });
    sockets[0]?.events.onMessage(pricesMessage(BTC_TICK));
    const [tick] = ticks[0] ?? [];
    if (tick === undefined) throw new Error("no tick was streamed");
    const held = mergePerpsPrices(null, [tick, { ...tick, market: 65_536 }, { ...tick, market: -1 }, { ...tick, market: 1.5 }]);
    expect(Object.keys(held)).toEqual(["0"]);
    // The stream itself refuses the message: a market past the engine's last, or more markets than it can hold.
    sockets[0]?.events.onMessage(pricesMessage({ ...BTC_TICK, market: 65_536 }));
    expect(ends.map((end) => end.kind)).toEqual(["malformed"]);
    const second = scripted();
    const longEnds: PerpsPriceStreamEnd[] = [];
    sdkOver([BTC], second.factory).perps.streamPrices({ onPrices: () => undefined, onEnd: (end) => void longEnds.push(end) });
    second.sockets[0]?.events.onMessage(JSON.stringify({ type: "prices", markets: Array.from({ length: 65_536 }, () => ({})) }));
    expect(longEnds.map((end) => end.kind)).toEqual(["malformed"]);
    await Promise.resolve();
  });
});
