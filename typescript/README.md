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
await sdk.perps.registerAgent({ address: ownerAddress, agentPublicKey: agent.publicKey }, ownerWalletSigner);
const grants = await sdk.perps.agents({ address: ownerAddress });
if (!grants.ready || !grants.agents.some(g => g.publicKey === agent.publicKey && g.authorized)) {
  throw new Error("Engine has not adopted the grant yet; retry the agents read.");
}
```

For a new account, fund it first using the funding section below. The owner signs authorization
and money transfers; the agent signs trades and cannot withdraw. Always pass the owner's address.
Agent listing requires an engine deployment with `GET /v1/agents` support.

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
For an additional key on a funded account, use `registerAgent` instead of funding again.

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
await sdk.perps.revokeAgent({ address: ownerAddress, agentPublicKey: agent.publicKey }, ownerWalletSigner);
```

Funding requires collateral tokens and transaction fees in the owner's wallet.
Confirm engine adoption of authorization changes through `agents`.

For development, run `npm run verify`. The public SDK is maintained manually alongside the private SDK.
