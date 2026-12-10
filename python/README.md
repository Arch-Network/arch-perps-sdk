# Arch Perps Python SDK

Native async Python client for Arch perpetual futures: markets, positions, orders, agent keys,
funding, withdrawals, and price updates. Requires Python 3.11+. No Node.js runtime is needed.

## Install

The package is not published yet. Install it from this repository:

```sh
python -m pip install /path/to/arch-perps-sdk/python
```

## Connect and read positions

Supply your indexer endpoints and the **owner's** Arch public key, as 64 hex characters or
canonical base58. HTTP and WebSocket engine URLs are explicit; neither defaults to mainnet.
The registry defaults to the mainnet deployment; set `network_id="testnet"` and the corresponding
endpoints for testnet. A `registry` override replaces the deployment snapshot in `defaults.py`.

```python
import asyncio
import os
from arch_perps_sdk import PerpsSdk

async def main():
    async with PerpsSdk(
        network_id="mainnet",
        validator_rpc="https://rpc.mainnet.arch.network",
        indexer_rpc=os.environ["ARCH_INDEXER_RPC_URL"],
        indexer_rest=os.environ["ARCH_INDEXER_REST_URL"],
        perps_url="https://perps.arch.network",
        stream_url="wss://perps.arch.network/v2/ws",
    ) as sdk:
        owner = os.environ["ARCH_OWNER_PUBLIC_KEY"]
        markets = await sdk.markets()
        portfolio = await sdk.portfolio(owner)
        print(markets)
        if portfolio.get("trading") is not None:
            print(portfolio["trading"]["positions"])
            print(portfolio["trading"]["orders"])

asyncio.run(main())
```

The snippets below run inside the same async context. All sizes, amounts, prices, and leverage
values are **decimal strings**. Results are dictionaries with `snake_case` keys; market IDs are
integers and order IDs are strings. Reads use the owner's address and need no signature.

## Create and authorize an agent

```python
agent = sdk.create_agent()
# Save agent.secret_key in your secret manager before proceeding.
# Restore it later with: Agent(saved_secret_key)
```

The SDK does not persist keys. `repr(agent)` excludes the secret; explicitly accessing
`agent.secret_key` returns its 64-character hex value. Keep the owner key separate from agent keys.

Wallet actions take an owner signer supplied by your application: a sync or async callback
receiving a 64-character challenge string and returning its wallet signature as BIP-322 witness
base64 or raw hex. An object with `sign_digest(digest_hex)` is also accepted; that method receives
the challenge's ASCII bytes encoded as 128 hex characters, matching the TypeScript digest signer.
The wallet integration owns signing; a perp agent is not an owner wallet signer.

For an existing funded account, add a key without replacing its browser agent:

```python
await sdk.approve_api_key(owner, agent.public_key, owner_wallet_signer)
keys = await sdk.api_keys(owner)
print(keys["keys"])
```

`owner_wallet_signer` is your wallet callback described above. Approvals default to thirty days
from the engine's clock. Pass `valid_until=None` for a key
that stays approved until revoked, an RFC 3339 `valid_until` for a fixed end, or `lifetime_ms`
for a duration; do not combine these options. API-key changes are owner-signed messages held
by the engine and return its key view, without a chain transaction. For a new account, fund it
first. Agents sign trades and cannot withdraw.

## Place, cancel, and close

These operations submit real orders. Choose the size and price before running them.

```python
market = next(m for m in await sdk.markets() if m["symbol"] == "BTC-PERP")
order = await sdk.place_order(
    owner, market["id"], "buy", "0.001", agent,
    type="limit", limit_price="60000",
)
if order["status"] == "resting":
    await sdk.cancel_order(owner, order["order_id"], agent)
```

For a bounded market trade, use `trade` with a reference price and maximum slippage percentage:

```python
result = await sdk.trade(
    owner, market["id"], "buy", "0.001", "63680.96", "1", agent,
)
print(result["order"])
```

To close an existing position, run this separately. It closes the current position, including
exposure from earlier trades:

```python
current = await sdk.portfolio(owner, agent)
position = next(
    (p for p in current["trading"]["positions"] if p["market"] == market["id"]), None,
)
if position is not None:
    closed = await sdk.close_all(owner, [{
        "market": position["market"], "side": position["side"], "size": position["size"],
        "at": "limit", "limit_price": "60000",
    }], agent)
    print(closed["outcomes"])
```

Cancellation removes an unfilled remainder. A close is reduce-only; a limit close can rest until
filled. Inspect each batch outcome. For isolated orders, pass `margin={"mode": "isolated",
"leverage": "3"}`. `take_profit_price` and `stop_loss_price` attach exits to an entry.

## Fund, withdraw, and revoke

Funding creates a missing perps account and sets or replaces its legacy trading key. For an
additional key on a funded account, use `approve_api_key` instead of funding again.

```python
preview = await sdk.preview_fund(owner, "10", agent.public_key)
await sdk.fund(preview["prepared"], owner_wallet_signer)
```

The wallet needs collateral tokens and transaction fees. Withdrawals require an initialized wallet
nonce account and engine co-signing, matching TypeScript:

```python
await sdk.withdraw(owner, "1", owner_wallet_signer)
```

Revoke an agent without removing existing orders or positions:

```python
await sdk.revoke_api_key(owner, agent.public_key, owner_wallet_signer)
```

Read `api_keys` to inspect current approvals. The delayed exit path is also
available through `request_exit`, `cancel_exit`, and `execute_exit`.

## Other operations

The Python methods mirror the TypeScript SDK's native perps operations, using positional account
arguments and keyword options instead of request objects. `sdk.perps` is an alias for `sdk`.

| Operations | Python methods |
| --- | --- |
| Market data | `markets`, `day_volume`, `day_change`, `candles`, `funding_history`, `market_trades`, `funding_seconds_left` |
| Account data | `account`, `portfolio`, `api_keys`, `fills`, `order_history`, `funding_payments`, `trading_history` |
| Agent authority | `create_agent`, `approve_api_key`, `revoke_api_key`, `enable_trading` (sets the legacy key) |
| Orders and positions | `place_order`, `trade`, `request_quote`, `cancel_order`, `cancel_all`, `close_all`, `reverse` |
| Builder fees | `builders`, `approve_builder_fee`, `builder_earnings` |
| Risk and exits | `set_tp_sl`, `move_tp_sl`, `adjust_margin`, `set_leverage` |
| Wallet collateral | `fund_sources`, `preview_fund`, `fund`, `withdraw`, `request_exit`, `cancel_exit`, `execute_exit` |
| Live prices | `stream_prices`, `merge_prices`, `with_prices`, `prices_cover`, `maker_quotes`, `stream_maker_quotes` |

`stream_prices()` is an async iterator. Reconnect explicitly after a stream error. Merge updates
with `sdk.merge_prices(held, update)` and apply them with `sdk.with_prices(markets, held)`.
Closing the SDK closes its active streams. An injected `httpx.AsyncClient` remains caller-owned;
`headers` applies only to engine HTTP requests.

Pure helpers are available under `arch_perps_sdk.math`: TypeScript `perpsOrderSize` becomes
`math.order_size`, `perpsLiquidationPrice` becomes `math.liquidation_price`, and so on.
`trades(markets, fills, positions, leverage=None)` reconstructs trades;
`trading_summary(history, "1M")` derives ranged account statistics. Both are package exports.

`ReadError` and `TransactionError` expose `kind` and `detail`. A submitted transaction's uncertain
outcome carries `detail["outcome"] == "unknown"`; a known transaction ID is in `detail["txid"]`.
The client submits wallet transactions once, polls confirmation, and consults the indexer's
signature-keyed REST record after three no-record probes. Expiry requires two checks of both the
validity bound and the validator's explicit absence of the transaction. Optional `on_phase`
callbacks report progress and enable delayed confirmation polling beyond the ordinary timeout.

After an uncertain write, read positions and order history before issuing another intent. The
client never replays an uncertain order or batch. Processes sharing an account must coordinate
trading nonces; wallet writes sharing a durable nonce must also be serialized.

## Development

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install '.[test]'
python -m pytest
python -m build
```

Tests include Rust signature vectors, TypeScript math/read/history/transaction fixtures, mocked
wallet and engine failure paths, streams, and an isolated wheel installation. Both public SDKs
are maintained manually; test CI checks them independently. Publishing is a separate step.

## V2 migration

All engine HTTP requests use `/v2/*`; configure WebSockets at `/v2/ws`. Point `perps_url` to the
engine directly: the Arch Prime frontend proxy currently exposes only some v2 routes.

The original `agents`, `register_agent`, and `revoke_agent` methods were replaced by `api_keys`,
`approve_api_key`, and `revoke_api_key`. The browser's legacy chain agent still uses
`enable_trading` or funding; `api_keys` reports it separately as `browser`.
`portfolio["agent_authorized"]` reports that legacy slot.

Market summaries contain `bid` and `ask` and no `tiers`. RFQs are priced in one request; there
is no polling or automatic re-quoting. `math.tiers_up_to` was removed, and notional sizing
results no longer have the old `bound` field. Build a size-specific indicative price source:

```python
from arch_perps_sdk import math

snapshot = await sdk.maker_quotes(market["id"])
prices = math.maker_order_prices(market, snapshot)
price = math.quoted_price(market, "buy", "0.001", prices)
```

Pass this source to `math.quoted_size_for_notional`, `math.max_market_size`, `math.order_fit`,
and `math.slippage_percent`. Without a source, helpers that need size-specific prices report
no price. Indicative curves use the backend's floating-point model; amounts, margins, and
signed order units use exact integer/rational arithmetic.

For optional builder fees, construct the SDK with `builder={"address": builder_address,
"fee_ppm": 100}`. The owner must first call `await sdk.approve_builder_fee(owner,
builder_address, 100, owner_wallet_signer)`. Every signed order then names that builder and
fee, in addition to the exchange fee. Approve `0` to revoke a builder's approval.
