import { describe, expect, it, vi } from "vitest";

import { createPerpsSdk, createSdk, isReadError, perpsFundingSecondsLeft, type Fetch, type PerpsSdkOptions } from "../src/index.js";
import { MAINNET, TESTNET } from "../src/defaults.js";

const unavailable: Fetch = () => Promise.reject(new Error("Unexpected HTTP request"));
const options = (fetch: Fetch = unavailable): PerpsSdkOptions => ({
  networkId: "mainnet", fetch,
  indexerRpc: { baseUrl: "https://indexer.test/rpc" },
  indexerRest: { baseUrl: "https://indexer.test" },
  validatorRpc: { baseUrl: "https://validator.test" },
});

describe("standalone construction", () => {
  it("reads the default clock at call time like the private SDK", () => {
    const sdk = createPerpsSdk(options());
    const now = 1_790_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try { expect(sdk.perps.fundingSecondsLeft()).toBe(perpsFundingSecondsLeft(now)); }
    finally { clock.mockRestore(); }
  });

  it("keeps the perps-only public surface and rejects a different network's registry", () => {
    expect(createSdk).toBe(createPerpsSdk);
    const sdk = createPerpsSdk(options());
    expect(Object.keys(sdk).sort()).toEqual(["perps", "registry"]);
    expect(sdk.registry).toBe(MAINNET);
    expect(Object.keys(sdk.registry).sort()).toEqual(["ataCreateIsIdempotent", "networkId", "nonceSponsor", "perps", "tokens"]);
    expect(sdk.registry.tokens).toHaveLength(1);
    expect("allTimeVolume" in sdk.perps).toBe(false);
    expect(() => createPerpsSdk({ ...options(), registry: TESTNET })).toThrow("registry is for testnet");
    expect(() => createPerpsSdk({ ...options(), registry: { ...MAINNET, nonceSponsor: "bad" } })).toThrow("nonceSponsor");
  });

  it("rejects Prime funding and withdrawal destinations before any request", async () => {
    const sdk = createPerpsSdk({ ...options(), perps: { baseUrl: "https://perps.test" } });
    const owner = "ab".repeat(32);
    const invalid = (error: unknown) => isReadError(error) && error.kind === "invalid-argument";
    // @ts-expect-error Prime lending funding is outside the public perps contract.
    await expect(sdk.perps.previewFund({ address: owner, amount: "1", agentPublicKey: "cd".repeat(32), source: "lending" })).rejects.toSatisfy(invalid);
    // @ts-expect-error Withdrawals go to the owner's wallet, without a Prime supply leg.
    await expect(sdk.perps.withdraw({ address: owner, amount: "1", destination: "lending" }, () => Promise.reject(new Error("Unexpected signing")))).rejects.toSatisfy(invalid);
  });

  it("generates independent agent keys without requiring a configured upstream", async () => {
    const sdk = createPerpsSdk(options());
    const first = sdk.perps.createAgent();
    const second = sdk.perps.createAgent();
    expect(first.secretKey).toMatch(/^[a-f0-9]{64}$/);
    expect(first.publicKey).toMatch(/^[a-f0-9]{64}$/);
    expect(second.publicKey).not.toBe(first.publicKey);
    await expect(sdk.perps.markets()).rejects.toSatisfy((error: unknown) => isReadError(error) && error.detail.reason === "not-configured");
  });

  it("validates agent-list owner binding and preserves engine adoption metadata", async () => {
    const owner = "ab".repeat(32);
    let servedOwner = owner;
    const fetch: Fetch = (url) => {
      expect(url).toBe(`https://perps.test/v1/agents?account=${owner}`);
      return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify({
        account: servedOwner, agents: [], ready: true, legacy_observed: true, registry: "absent",
        observation: { before: "4", after: "5", at_ms: "1790000000000" }, checked_at_ms: "1790000000000", conflict_height: null,
      })) });
    };
    const sdk = createPerpsSdk({ ...options(fetch), perps: { baseUrl: "https://perps.test" } });
    const listed = await sdk.perps.agents({ address: owner });
    expect(listed).toMatchObject({ owner, ready: true, registry: "absent", observation: { fromHeight: "4", throughHeight: "5" } });
    servedOwner = "cd".repeat(32);
    await expect(sdk.perps.agents({ address: owner })).rejects.toSatisfy((error: unknown) => isReadError(error) && error.kind === "malformed-response");
  });
});
