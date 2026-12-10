import { readFileSync } from "node:fs";

import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";

import { bytesToHex, hexToBytes } from "../../src/internal/chain/bytes.js";
import { isReadError } from "../../src/index.js";
import { API_KEY_APPROVE_TAG, API_KEY_REVOKE_TAG, AUTH_TAG, BUILDER_FEE_APPROVE_TAG, CANCEL_TAG, LEVERAGE_TAG, MARGIN_TAG, ORDER_TAG, ORDER_V2_TAG, ORDER_WITH_EXITS_TAG, ORDER_WITH_EXITS_V2_TAG, RFQ_TAG } from "../../src/internal/perps/constants.js";
import { agentSigner, approveApiKeyChallenge, approveBuilderFeeChallenge, encodeAdjustMargin, encodeApproveApiKey, encodeApproveBuilderFee, type WireApproveBuilderFee, encodeRevokeApiKey, revokeApiKeyChallenge, type WireApproveApiKey, type WireRevokeApiKey, encodeAuth, encodeCancel, encodeOrder, encodeOrderWithExits, encodeRfqRequest, encodeSetLeverage, messageDigest, signAdjustMargin, signAuth, signCancel, signOrder, signOrderWithExits, signRfqRequest, signSetLeverage, type Signed, type WireAdjustMargin, type WireAuth, type WireCancel, type WireOrder, type WireOrderWithExits, type WireRfqRequest, type WireSetLeverage } from "../../src/internal/perps/message.js";

// The engine's own test vectors for clients in other languages (`perps/crates/core/tests/vectors.json`, written by
// `perps/crates/core/tests/vectors.rs`): each message's Borsh bytes and its signed JSON form under one key and exchange.

interface Vector {
  readonly name: string;
  readonly tag: string;
  readonly borsh: string;
  readonly signed: Record<string, unknown> & { readonly signer: string; readonly signature: string };
}

interface OwnerVector {
  readonly name: string;
  readonly tag: string;
  readonly borsh: string;
  readonly challenge: string;
  readonly body: Record<string, unknown>;
}

const VECTORS = JSON.parse(readFileSync(new URL("../fixtures/perps/crates/core/tests/vectors.json", import.meta.url), "utf8")) as {
  readonly exchange: string;
  readonly secret_key: string;
  readonly public_key: string;
  readonly messages: readonly Vector[];
  readonly owner_messages: readonly OwnerVector[];
};

const EXCHANGE = hexToBytes(VECTORS.exchange);
const SIGNER = agentSigner({ secretKey: VECTORS.secret_key }, EXCHANGE);

function body<T>(vector: Vector): T {
  return Object.fromEntries(Object.entries(vector.signed).filter(([field]) => field !== "signer" && field !== "signature")) as T;
}

/** The message's Borsh bytes and its signed form, by the vector's tag. */
function reproduce(vector: Vector): { readonly borsh: Uint8Array; readonly signed: Signed<unknown> } {
  switch (vector.tag) {
    case ORDER_TAG:
    case ORDER_V2_TAG:
      return { borsh: encodeOrder(body<WireOrder>(vector)), signed: signOrder(SIGNER, body<WireOrder>(vector)) };
    case ORDER_WITH_EXITS_TAG:
    case ORDER_WITH_EXITS_V2_TAG:
      return { borsh: encodeOrderWithExits(body<WireOrderWithExits>(vector)), signed: signOrderWithExits(SIGNER, body<WireOrderWithExits>(vector)) };
    case RFQ_TAG:
      return { borsh: encodeRfqRequest(body<WireRfqRequest>(vector)), signed: signRfqRequest(SIGNER, body<WireRfqRequest>(vector)) };
    case CANCEL_TAG:
      return { borsh: encodeCancel(body<WireCancel>(vector)), signed: signCancel(SIGNER, body<WireCancel>(vector)) };
    case MARGIN_TAG:
      return { borsh: encodeAdjustMargin(body<WireAdjustMargin>(vector)), signed: signAdjustMargin(SIGNER, body<WireAdjustMargin>(vector)) };
    case LEVERAGE_TAG:
      return { borsh: encodeSetLeverage(body<WireSetLeverage>(vector)), signed: signSetLeverage(SIGNER, body<WireSetLeverage>(vector)) };
    case AUTH_TAG:
      return { borsh: encodeAuth(body<WireAuth>(vector)), signed: signAuth(SIGNER, body<WireAuth>(vector)) };
    default:
      throw new Error(`a vector carries the tag ${vector.tag}, which the SDK signs nothing under`);
  }
}

describe("the engine's signed-message vectors", () => {
  it("holds the seven message types an account signs, an order and an order with exits in both versions", () => {
    expect(SIGNER.publicKey).toBe(VECTORS.public_key);
    expect([...new Set(VECTORS.messages.map((vector) => vector.tag))].sort()).toEqual([AUTH_TAG, CANCEL_TAG, LEVERAGE_TAG, MARGIN_TAG, ORDER_TAG, ORDER_V2_TAG, ORDER_WITH_EXITS_TAG, ORDER_WITH_EXITS_V2_TAG, RFQ_TAG].sort());
    expect(VECTORS.messages.map((vector) => vector.name)).toEqual(["market buy", "rfq sell", "limit buy", "reduce-only stop", "isolated rfq buy", "isolated rfq buy with slippage margin", "rfq request", "cancel", "auth", "add margin", "remove margin", "set leverage", "limit buy with exits", "isolated limit buy with exits and slippage margin", "market buy with a builder", "isolated rfq buy with slippage margin and a builder", "limit buy with exits and a builder"]);
  });

  it("carries an order's isolated margin after its nonce, a margin adjustment's amount as a signed i64 and a leverage as a u32 of hundredths", () => {
    const named = (name: string): Vector => {
      const vector = VECTORS.messages.find((candidate) => candidate.name === name);
      if (vector === undefined) throw new Error(`no vector ${name}`);
      return vector;
    };
    expect([named("market buy").signed["isolated_margin"], named("market buy").borsh.slice(-16)]).toEqual([0, "0000000000000000"]);
    expect([named("isolated rfq buy").signed["isolated_margin"], named("isolated rfq buy").borsh.slice(-16)]).toEqual([123_456_789, "15cd5b0700000000"]);
    // A v2 order carries its slippage margin after the isolated margin, then its builder as a Borsh `Option`, and a v1
    // order neither field nor their bytes.
    const v2 = named("isolated rfq buy with slippage margin");
    expect([v2.tag, v2.signed["slippage_margin"], v2.borsh.slice(-34), v2.borsh.length - named("isolated rfq buy").borsh.length]).toEqual([ORDER_V2_TAG, 1_234_567, "15cd5b070000000087d612000000000000", 18]);
    const coded = named("market buy with a builder");
    expect([coded.tag, coded.signed["builder"], coded.borsh.slice(-90)]).toEqual([ORDER_V2_TAG, { builder: "44".repeat(32), fee_ppm: 500 }, `${"0".repeat(16)}01${"44".repeat(32)}f4010000`]);
    expect([named("isolated rfq buy").tag, "slippage_margin" in named("isolated rfq buy").signed]).toEqual([ORDER_TAG, false]);
    expect([named("add margin").signed["delta"], named("remove margin").signed["delta"]]).toEqual([25_000_000, -25_000_000]);
    expect(named("remove margin").borsh.slice(68, 84)).toBe("c08782feffffffff");
    // 7.5x in market 2: the key, the market as a u16, 750 as a u32, then the nonce, 46 bytes in all.
    expect([named("set leverage").signed["leverage_x100"], named("set leverage").borsh.slice(64, 68), named("set leverage").borsh.slice(68, 76), named("set leverage").borsh.length]).toEqual([750, "0200", "ee020000", 92]);
  });

  it.each(VECTORS.messages.map((vector) => [vector.name, vector] as const))("%s: the Borsh bytes, the signature and the JSON form", (_name, vector) => {
    const { borsh, signed } = reproduce(vector);
    expect(bytesToHex(borsh)).toBe(vector.borsh);
    expect(signed).toEqual(vector.signed);
    expect(schnorr.verify(hexToBytes(vector.signed.signature), messageDigest(vector.tag, EXCHANGE, borsh), hexToBytes(vector.signed.signer))).toBe(true);
  });

  it("holds the messages an owner's wallet signs: an API key's approval and its revocation, and a builder's fee approval", () => {
    expect(VECTORS.owner_messages.map((vector) => [vector.name, vector.tag])).toEqual([
      ["approve api key", API_KEY_APPROVE_TAG],
      ["revoke api key", API_KEY_REVOKE_TAG],
      ["approve builder fee", BUILDER_FEE_APPROVE_TAG],
      ["withdraw builder fee approval", BUILDER_FEE_APPROVE_TAG],
    ]);
  });

  it.each(VECTORS.owner_messages.map((vector) => [vector.name, vector] as const))("%s: the Borsh bytes and the challenge the wallet signs", (_name, vector) => {
    const [borsh, challenge] =
      vector.tag === API_KEY_APPROVE_TAG
        ? [encodeApproveApiKey(vector.body as unknown as WireApproveApiKey), approveApiKeyChallenge(EXCHANGE, vector.body as unknown as WireApproveApiKey)]
        : vector.tag === BUILDER_FEE_APPROVE_TAG
          ? [encodeApproveBuilderFee(vector.body as unknown as WireApproveBuilderFee), approveBuilderFeeChallenge(EXCHANGE, vector.body as unknown as WireApproveBuilderFee)]
          : [encodeRevokeApiKey(vector.body as unknown as WireRevokeApiKey), revokeApiKeyChallenge(EXCHANGE, vector.body as unknown as WireRevokeApiKey)];
    expect([bytesToHex(borsh), challenge]).toEqual([vector.borsh, vector.challenge]);
  });

  it("binds a signature to its exchange and its message type", () => {
    const [order] = VECTORS.messages;
    if (order === undefined) throw new Error("no vector");
    const elsewhere = agentSigner({ secretKey: VECTORS.secret_key }, hexToBytes("33".repeat(32)));
    expect(signOrder(elsewhere, body<WireOrder>(order)).signature).not.toBe(order.signed.signature);
    expect(bytesToHex(messageDigest(ORDER_TAG, EXCHANGE, hexToBytes(order.borsh)))).not.toBe(bytesToHex(messageDigest(CANCEL_TAG, EXCHANGE, hexToBytes(order.borsh))));
  });

  it("signs an order whose slippage margin is zero as v1", () => {
    const order = body<WireOrder>(VECTORS.messages.find((vector) => vector.name === "isolated rfq buy") ?? { name: "", tag: "", borsh: "", signed: { signer: "", signature: "" } });
    const zero = signOrder(SIGNER, { ...order, slippage_margin: 0 });
    expect([bytesToHex(encodeOrder({ ...order, slippage_margin: 0 })), schnorr.verify(hexToBytes(zero.signature), messageDigest(ORDER_TAG, EXCHANGE, encodeOrder(order)), hexToBytes(zero.signer))]).toEqual([bytesToHex(encodeOrder(order)), true]);
  });

  it("refuses a leverage no u32 carries, before it signs", () => {
    const set = body<WireSetLeverage>(VECTORS.messages.find((vector) => vector.tag === LEVERAGE_TAG) ?? { name: "", tag: "", borsh: "", signed: { signer: "", signature: "" } });
    for (const leverage_x100 of [-1, 1.5, 0x1_0000_0000]) expect(() => signSetLeverage(SIGNER, { ...set, leverage_x100 })).toThrow(/u32 out of range/);
  });

  it("refuses an agent key that is no secp256k1 scalar", () => {
    for (const secretKey of ["00".repeat(32), "ff".repeat(32), "abcd", 7]) {
      let refused: unknown;
      try {
        agentSigner({ secretKey } as { secretKey: string }, EXCHANGE);
      } catch (error) {
        refused = error;
      }
      expect(isReadError(refused) && [refused.kind, refused.detail.upstream, refused.detail.reason]).toEqual(["invalid-argument", "perps", "agent"]);
    }
  });
});
