import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { schnorr } from "@noble/curves/secp256k1.js";

import { createPerpsSdk, isReadError, isTransactionError, type Fetch } from "../../src/index.js";
import { MAINNET } from "../../src/defaults.js";
import { agentSigner, approveApiKeyChallenge, approveBuilderFeeChallenge, encodeOrder, messageDigest, type WireOrder } from "../../src/internal/perps/message.js";
import { hexToBytes } from "../../src/internal/chain/bytes.js";

const OWNER = "11".repeat(32), BUILDER = "33".repeat(32), KEY = "22".repeat(32);
const NOW = 1_795_063_625_539;
const MARKET = JSON.parse(readFileSync(new URL("../fixtures/v2-markets.json", import.meta.url), "utf8")) as readonly object[];
const exchange = hexToBytes(MAINNET.perps!.exchange);

function scenario({ lost = false, wrongOwner = false } = {}) {
  const calls: { path: string; body: Record<string, unknown> | null }[] = [];
  const keys = { account: wrongOwner ? BUILDER : OWNER, keys: [], browser: null, nonce: "4", max_keys: 64, checked_at_ms: String(NOW) };
  const builders = { account: OWNER, builders: [], nonce: "7", max_builders: 10, max_fee_ppm: 1000, checked_at_ms: String(NOW) };
  const fetch: Fetch = (url, request) => {
    const path = new URL(url).pathname;
    expect(path.startsWith("/v2/")).toBe(true);
    const body = request?.body === undefined ? null : JSON.parse(request.body) as Record<string, unknown>;
    calls.push({ path, body });
    if (body !== null && lost) throw new Error("response lost");
    let value: unknown;
    if (path === "/v2/markets") value = MARKET;
    else if (path.startsWith("/v2/api-keys")) value = keys;
    else if (path === "/v2/builders/earnings") value = { builder: BUILDER, total: "0", fills: "0", days: [], days_kept: 366, checked_at_ms: String(NOW) };
    else if (path.startsWith("/v2/builders")) value = builders;
    else if (path === "/v2/rfq") value = { account: OWNER, id: 50, market: 0, lots: 10, bid: 6367459, ask: 6368733, expires_at_ms: NOW + 1500 };
    else if (path === "/v2/batch") value = { outcomes: (body!["actions"] as unknown[]).map((_, i) => i === 0 ? {} : { status: "resting", order_id: i, fills: [] }), account: null };
    else if (path === "/v2/orders") value = { status: "resting", order_id: 1, fills: [], account: null };
    else value = { account: null };
    return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(value)) });
  };
  const sdk = createPerpsSdk({ networkId: "mainnet", fetch, perps: { baseUrl: "https://engine.test", builder: { address: BUILDER, feePpm: 500 } }, validatorRpc: { baseUrl: "https://node.test" }, indexerRpc: { baseUrl: "https://indexer.test/rpc" }, indexerRest: { baseUrl: "https://indexer.test" }, clock: () => 1 });
  return { sdk, calls, keys, builders };
}

const agent = { secretKey: "11".repeat(32) };

describe("public v2 protocol", () => {
  it("reads summaries without levels and requests an already priced quote once", async () => {
    const { sdk, calls } = scenario();
    expect((await sdk.perps.markets())[0]).toMatchObject({ id: 0, bid: "63674.59", ask: "63687.33" });
    expect((await sdk.perps.markets())[0]).not.toHaveProperty("tiers");
    const quote = await sdk.perps.requestQuote({ address: OWNER, market: 0, size: "0.001" }, agent);
    expect(quote).toMatchObject({ id: "50", bid: "63674.59", ask: "63687.33" });
    expect(calls.filter(c => c.path.startsWith("/v2/rfq"))).toHaveLength(1);
  });

  it("signs API-key approvals and revocations from the engine's clock", async () => {
    const { sdk, calls } = scenario();
    let challenge = "";
    const wallet = (asked: string) => { challenge = asked; return Promise.resolve("11".repeat(64)); };
    await sdk.perps.approveApiKey({ address: OWNER, agentPublicKey: KEY, validUntil: null }, wallet);
    const body = calls.at(-1)!.body!;
    expect(body).toEqual({ account: OWNER, agent: KEY, valid_until_ms: 0, expires_at_ms: NOW + 300000, nonce: 5, signature: "11".repeat(64) });
    expect(challenge).toBe(approveApiKeyChallenge(exchange, { account: OWNER, agent: KEY, valid_until_ms: 0, expires_at_ms: NOW + 300000, nonce: 5 }));
    await sdk.perps.revokeApiKey({ address: OWNER, agentPublicKey: KEY }, wallet);
    expect(calls.at(-1)!.path).toBe("/v2/api-keys/revoke");
  });

  it("signs builder approvals with a separate engine nonce and reads earnings", async () => {
    const { sdk, calls } = scenario();
    let challenge = "";
    await sdk.perps.approveBuilderFee({ address: OWNER, builder: BUILDER, maxFeePpm: 500 }, asked => { challenge = asked; return Promise.resolve("11".repeat(64)); });
    expect(challenge).toBe(approveBuilderFeeChallenge(exchange, { account: OWNER, builder: BUILDER, max_fee_ppm: 500, expires_at_ms: NOW + 300000, nonce: 8 }));
    expect(calls.at(-1)!.path).toBe("/v2/builders/approve");
    expect(await sdk.perps.builderEarnings({ address: BUILDER })).toMatchObject({ builder: BUILDER, total: "0", fills: "0" });
  });

  it("includes the configured builder in v2 order signatures", async () => {
    const { sdk, calls } = scenario();
    await sdk.perps.placeOrder({ address: OWNER, market: 0, side: "buy", size: "0.001", type: "limit", limitPrice: "60000" }, agent);
    const batch = calls.find(c => c.path === "/v2/batch")!.body!;
    const signed = (batch["actions"] as { action: { order?: WireOrder & { signer: string; signature: string } } }[]).find(a => a.action.order)?.action.order;
    expect(signed?.builder).toEqual({ builder: BUILDER, fee_ppm: 500 });
    const { signer, signature, ...order } = signed!;
    expect(signer).toBe(agentSigner(agent, exchange).publicKey);
    expect(schnorr.verify(hexToBytes(signature), messageDigest("arch-perps/order/v2", exchange, encodeOrder(order)), hexToBytes(signer))).toBe(true);
  });

  it("rejects an API-key list for another owner before asking the wallet", async () => {
    const { sdk } = scenario({ wrongOwner: true });
    let asked = false;
    await expect(sdk.perps.approveApiKey({ address: OWNER, agentPublicKey: KEY }, () => { asked = true; return Promise.resolve("11".repeat(64)); })).rejects.toSatisfy((e: unknown) => isReadError(e) && e.kind === "malformed-response");
    expect(asked).toBe(false);
  });

  it("never replays an uncertain approval or a cancelled wallet prompt", async () => {
    const { sdk, calls } = scenario({ lost: true });
    await expect(sdk.perps.approveApiKey({ address: OWNER, agentPublicKey: KEY }, () => Promise.resolve("11".repeat(64)))).rejects.toSatisfy(isReadError);
    expect(calls.filter(c => c.body !== null)).toHaveLength(1);
    const fresh = scenario();
    await expect(fresh.sdk.perps.revokeApiKey({ address: OWNER, agentPublicKey: KEY }, () => Promise.resolve(""))).rejects.toSatisfy(isTransactionError);
    expect(fresh.calls.filter(c => c.body !== null)).toHaveLength(0);
  });
});
