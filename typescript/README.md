# Arch Perps TypeScript SDK

Markets, positions, orders, agent keys, and wallet funding/withdrawals on Arch. Requires Node.js
22.12+ and uses `@arch-network/arch-sdk` for chain primitives.

## Install

The package is not published yet. Build it here, then install its tarball in your project:

```sh
npm ci
npm run build
npm pack
# In your project:
npm install /path/to/arch-perps-sdk/typescript/arch-network-perps-sdk-0.1.0.tgz
```

## Connect

```ts
import { createPerpsSdk } from "@arch-network/perps-sdk";

const sdk = createPerpsSdk({
  networkId: "mainnet",
  fetch: (url, request) => fetch(url, {
    ...request, signal: (request.signal as AbortSignal | undefined) ?? null,
  }),
  perps: { baseUrl: "https://perps.arch.network" },
  validatorRpc: { baseUrl: "https://rpc.mainnet.arch.network" },
  indexerRpc: { baseUrl: YOUR_INDEXER_RPC_URL },
  indexerRest: { baseUrl: YOUR_INDEXER_REST_URL },
});
```

Supply your indexer URLs, `ownerAddress` (the owner's 64-character hex public key), and
`ownerWalletSigner`. The signer is a `TransactionSigner`: a callback receiving the challenge
string and returning a wallet signature (BIP-322 witness base64 or raw hex), or an object with
`signDigest(digestHex)`. The SDK never stores keys.

## Create and authorize an agent

```ts
const agent = sdk.perps.createAgent();
// Save agent.secretKey securely before proceeding.
```

For an existing funded perps account, add this key without replacing its browser agent:

```ts
await sdk.perps.approveApiKey({ address: ownerAddress, agentPublicKey: agent.publicKey }, ownerWalletSigner);
const keys = await sdk.perps.apiKeys({ address: ownerAddress });
console.log(keys.keys);
```

For a new account, fund it first using the funding section below. The owner signs authorization
and money transfers; the agent signs trades and cannot withdraw. Always pass the owner's address.
API-key changes use owner-signed messages and are stored by the engine. They do not create chain transactions.

## Read, place, and cancel

These examples submit real orders. Choose your size and limit price before running them.

```ts
const markets = await sdk.perps.markets();
const market = markets.find(m => m.symbol === "BTC-PERP");
if (!market) throw new Error("Market unavailable");

const portfolio = await sdk.perps.portfolio({ address: ownerAddress }, agent);
console.log(portfolio.trading?.positions, portfolio.trading?.orders);

const order = await sdk.perps.placeOrder({
  address: ownerAddress, market: market.id,
  side: "buy", size: "0.001", type: "limit", limitPrice: "60000",
}, agent);
if (order.status === "resting") {
  await sdk.perps.cancelOrder({ address: ownerAddress, orderId: order.orderId }, agent);
}
```

To close your entire current BTC position, including exposure from earlier trades, run this separately:

```ts
const current = await sdk.perps.portfolio({ address: ownerAddress }, agent);
const position = current.trading?.positions.find(p => p.market === market.id);
if (position) {
  const closed = await sdk.perps.closeAll({ address: ownerAddress, closes: [{
    market: position.market, side: position.side, size: position.size,
    at: "limit", limitPrice: "60000",
  }] }, agent);
  console.log(closed.outcomes);
}
```

Cancellation removes only an unfilled remainder. A close is reduce-only; a limit close may rest
until it fills. Inspect each close outcome. Amounts, sizes, and prices are decimal strings.
After an uncertain write outcome, read positions and order history before submitting another intent.
Processes sharing an account must coordinate its trading nonces.

## Fund, withdraw, and revoke

Funding from the owner's wallet creates a missing perps account and sets or replaces its legacy
trading key. For a new account, generate and save `agent` as above, then fund it before trading.
For an additional key on a funded account, use `approveApiKey` instead of funding again.

```ts
const preview = await sdk.perps.previewFund({
  address: ownerAddress, amount: "10", agentPublicKey: agent.publicKey,
});
await sdk.perps.fund(preview.prepared, ownerWalletSigner);
```

To withdraw collateral to the owner's wallet:

```ts
await sdk.perps.withdraw({ address: ownerAddress, amount: "1" }, ownerWalletSigner);
```

To revoke the agent's trading authority (existing orders and positions remain):

```ts
await sdk.perps.revokeApiKey({ address: ownerAddress, agentPublicKey: agent.publicKey }, ownerWalletSigner);
```

Funding requires collateral tokens and transaction fees in the owner's wallet.
Read `apiKeys` to inspect approved keys and their expiry.

For development, run `npm run verify`. The public SDK is maintained manually alongside the private SDK.

## V2 API

All engine HTTP calls use `/v2/*`. Configure a price stream at `/v2/ws` with your WebSocket
factory. Markets expose summary `bid`/`ask` prices; RFQs return a priced quote directly. For a
size-specific indicative price, read `sdk.perps.makerQuotes(market.id)`, or subscribe with
`streamMakerQuotes`, then use `perpsMakerOrderPrices(market, snapshot)` with sizing helpers such
as `perpsQuotedPrice`. Without a current quote source, those sizing helpers report no price.

Builder fees are optional. Set `perps.builder: { address: builderAddress, feePpm: 100 }` when
constructing the SDK to include the builder in every signed order. Before trading, the account
owner must authorize that fee with `approveBuilderFee({ address: ownerAddress, builder:
builderAddress, maxFeePpm: 100 }, ownerWalletSigner)`. `maxFeePpm: 0` revokes the approval.
`builders` lists approvals; `builderEarnings` reads fees received by a builder account. Builder
fees are additional to the exchange's trading fee.

Migrating from the initial public SDK:

- Replace `agents`, `registerAgent`, and `revokeAgent` with `apiKeys`, `approveApiKey`, and
  `revokeApiKey`. These use the current engine registry and return its key view, without a txid.
- Key approvals default to thirty days from the engine's clock. `validUntil: null` approves a
  key until revoked; `lifetimeMs` selects a duration. Supply only one of `validUntil` and
  `lifetimeMs`.
- The browser's legacy chain agent is still set by `enableTrading` or funding. The API-key list
  reports that slot separately as `browser`. `portfolio.agentAuthorized` reports this legacy slot.
- Market `tiers` and `perpsTiersUpTo` were removed. Use `makerQuotes` and an order-price source
  for size-dependent prices. Notional sizing results no longer contain the old `bound` field.
- RFQ polling and automatic re-quoting were removed. V2 market orders are priced by the engine
  at submission, within the signed limit; a refusal is returned directly.

Use the engine base URL for the public SDK. Arch Prime's frontend proxy currently forwards only
some v2 routes and cannot serve this complete API surface.
