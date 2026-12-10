import copy
import json
from pathlib import Path

import httpx
import pytest
from coincurve import PublicKeyXOnly

from arch_perps_sdk import Agent, PerpsSdk, ReadError, TransactionError
from arch_perps_sdk.crypto import encode_message, message_digest
from arch_perps_sdk import math
from test_trading import engine
from test_reads import environment
from test_stream import Socket

OWNER = "11" * 32
BUILDER = "33" * 32
AGENT = Agent("11" * 32)
NOW = 1795063625539
VECTORS = json.loads((Path(__file__).parent / "fixtures/signatures.json").read_text())


@pytest.mark.parametrize("case", VECTORS["owner_messages"], ids=lambda c: c["name"])
def test_rust_owner_challenges(case):
    encoded = encode_message(case["tag"], case["body"])
    assert encoded.hex() == case["borsh"]
    assert (
        message_digest(case["tag"], VECTORS["exchange"], encoded).hex()
        == case["challenge"]
    )


@pytest.fixture
async def approvals():
    state = {
        "keys": [],
        "builders": [],
        "key_nonce": 4,
        "builder_nonce": 7,
        "calls": [],
        "challenges": [],
        "lost": False,
        "owner": OWNER,
        "now": NOW,
    }

    def keys():
        return {
            "account": state["owner"],
            "keys": copy.deepcopy(state["keys"]),
            "browser": None,
            "nonce": str(state["key_nonce"]),
            "max_keys": 64,
            "checked_at_ms": str(state["now"]),
        }

    def builders():
        return {
            "account": state["owner"],
            "builders": copy.deepcopy(state["builders"]),
            "nonce": str(state["builder_nonce"]),
            "max_builders": 10,
            "max_fee_ppm": 1000,
            "checked_at_ms": str(state["now"]),
        }

    async def handler(request):
        assert request.url.path.startswith("/v2/")
        body = json.loads(request.content) if request.content else None
        state["calls"].append((request.url.path, body))
        if request.method == "POST":
            if state["lost"]:
                raise httpx.ReadTimeout("lost owner change")
            assert body["signature"] == "11" * 64
            assert "signer" not in body
            message = {k: v for k, v in body.items() if k != "signature"}
            tag = (
                "arch-perps/"
                + (
                    "api-key-approve"
                    if request.url.path.endswith("api-keys/approve")
                    else (
                        "api-key-revoke"
                        if request.url.path.endswith("api-keys/revoke")
                        else "builder-fee-approve"
                    )
                )
                + "/v1"
            )
            assert (
                message_digest(tag, sdk._exchange, encode_message(tag, message)).hex()
                == state["challenges"][-1]
            )
            if "/api-keys/" in request.url.path:
                assert body["nonce"] == state["key_nonce"] + 1
                state["key_nonce"] += 1
                state["keys"] = (
                    []
                    if request.url.path.endswith("revoke")
                    else [
                        {
                            "public_key": body["agent"],
                            "valid_until_ms": (
                                None
                                if body["valid_until_ms"] == 0
                                else str(body["valid_until_ms"])
                            ),
                            "approved_at_ms": str(state["now"]),
                            "expired": False,
                        }
                    ]
                )
                return httpx.Response(200, json=keys())
            assert body["nonce"] == state["builder_nonce"] + 1
            state["builder_nonce"] += 1
            state["builders"] = (
                []
                if body["max_fee_ppm"] == 0
                else [
                    {
                        "builder": body["builder"],
                        "max_fee_ppm": body["max_fee_ppm"],
                        "approved_at_ms": str(state["now"]),
                    }
                ]
            )
            return httpx.Response(200, json=builders())
        return httpx.Response(
            200, json=keys() if request.url.path.endswith("api-keys") else builders()
        )

    async def signer(challenge):
        state["challenges"].append(challenge)
        return "11" * 64

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        async with PerpsSdk(
            validator_rpc="https://node.test",
            indexer_rpc="https://indexer.test/rpc",
            indexer_rest="https://indexer.test",
            perps_url="https://engine.test",
            http_client=client,
            clock=lambda: 1,
        ) as sdk:
            yield sdk, state, signer


async def test_api_key_lifetime_uses_engine_clock_and_revokes(approvals):
    sdk, state, signer = approvals
    result = await sdk.approve_api_key(OWNER, AGENT.public_key, signer)
    body = state["calls"][-1][1]
    assert body["expires_at_ms"] == NOW + 300000
    assert body["valid_until_ms"] == NOW + 30 * 86400000
    assert result["keys"][0]["public_key"] == AGENT.public_key
    assert not (await sdk.revoke_api_key(OWNER, AGENT.public_key, signer))["keys"]


async def test_nonexpiring_api_key_and_digest_signer(approvals):
    sdk, state, _ = approvals

    class Signer:
        async def sign_digest(self, digest):
            state["challenges"].append(bytes.fromhex(digest).decode("ascii"))
            return "11" * 64

    result = await sdk.approve_api_key(
        OWNER, AGENT.public_key, Signer(), valid_until=None
    )
    assert result["keys"][0]["valid_until"] is None
    assert state["calls"][-1][1]["valid_until_ms"] == 0


@pytest.mark.parametrize(
    "options",
    [
        {"valid_until": None, "lifetime_ms": 1},
        {"lifetime_ms": 0},
        {"valid_until": "garbage"},
    ],
)
async def test_invalid_approval_is_refused_before_read(approvals, options):
    sdk, state, signer = approvals
    with pytest.raises(ReadError):
        await sdk.approve_api_key(OWNER, AGENT.public_key, signer, **options)
    assert not state["calls"] and not state["challenges"]


async def test_owner_binding_prevents_signing(approvals):
    sdk, state, signer = approvals
    state["owner"] = BUILDER
    with pytest.raises(ReadError):
        await sdk.approve_api_key(OWNER, AGENT.public_key, signer)
    assert not state["challenges"]


async def test_builder_approval_and_withdrawal(approvals):
    sdk, state, signer = approvals
    result = await sdk.approve_builder_fee(OWNER, BUILDER, 500, signer)
    assert result["builders"][0]["max_fee_ppm"] == 500
    assert not (await sdk.approve_builder_fee(OWNER, BUILDER, 0, signer))["builders"]


@pytest.mark.parametrize("change", ["key", "builder"])
async def test_lost_owner_change_is_not_retried(approvals, change):
    sdk, state, signer = approvals
    state["lost"] = True
    with pytest.raises(ReadError):
        if change == "key":
            await sdk.approve_api_key(OWNER, AGENT.public_key, signer)
        else:
            await sdk.approve_builder_fee(OWNER, BUILDER, 500, signer)
    assert len([c for c in state["calls"] if c[1] is not None]) == 1
    assert len(state["challenges"]) == 1


async def test_wallet_rejection_never_submits(approvals):
    sdk, state, _ = approvals

    async def declined(_):
        return ""

    with pytest.raises(TransactionError):
        await sdk.approve_api_key(OWNER, AGENT.public_key, declined)
    assert not [c for c in state["calls"] if c[1] is not None]


async def test_builder_is_signed_into_orders_and_exits(engine):
    sdk, state = engine
    sdk._builder = sdk._builder_fee({"address": BUILDER, "fee_ppm": 500})
    # The mock verifies every BIP340 signature against the current message layout.
    await sdk.place_order(
        state["owner"],
        0,
        "buy",
        "0.001",
        AGENT,
        type="limit",
        limit_price="60000",
        margin={"mode": "isolated", "leverage": "5"},
    )
    assert state["orders"][-1]["builder"] == {"builder": BUILDER, "fee_ppm": 500}


async def test_v2_rfq_cannot_have_null_prices(engine):
    sdk, state = engine
    original = sdk._request

    async def malformed(route, *args, **kwargs):
        result = await original(route, *args, **kwargs)
        if route == "/v2/rfq":
            result["bid"] = None
        return result

    sdk._request = malformed
    with pytest.raises(ReadError) as caught:
        await sdk.request_quote(state["owner"], 0, "0.001", AGENT)
    assert caught.value.kind == "malformed-response"
    assert not state["quote_reads"]


def maker_wire():
    return {
        "type": "maker_quotes",
        "version": 2,
        "market": 0,
        "at_ms": NOW,
        "age_ms": 10,
        "valid_for_ms": 1000,
        "lots_per_unit": 10000,
        "max_lots": 10000,
        "model": {
            "mid": 63680.96,
            "buy_bps": 1,
            "sell_bps": 1,
            "bps_per_100k": 1,
            "impact_k": 0,
        },
    }


async def test_maker_stream_compensates_for_delayed_frames(environment):
    sdk, state = environment
    clock = [NOW + 20]
    sdk.clock = lambda: clock[0]
    first = maker_wire()
    second = {**first, "at_ms": NOW + 100}
    socket = Socket([json.dumps(first), json.dumps(second)])
    sdk.websocket_connect = lambda _: socket
    sdk.stream_url = "wss://engine.test/v2/ws"
    stream = sdk.stream_maker_quotes(0)
    first_view = await anext(stream)
    clock[0] += 300
    second_view = await anext(stream)
    assert first_view["valid_for_ms"] == 990
    assert second_view["valid_for_ms"] == 790
    assert socket.sent == ['{"subscribe":"maker_quotes","market":0}']
    await stream.aclose()
    assert socket.closed
    market = (await sdk.markets())[0]
    prices = math.maker_order_prices(market, first_view)
    assert prices is not None
    assert math.ratio(math.quoted_price(market, "buy", "0.1", prices)) > math.ratio(
        market["mark_price"]
    )
    assert math.quoted_price(market, "buy", "2", prices) is None


async def test_zero_lot_write_reply_is_typed_and_not_replayed(engine):
    sdk, state = engine
    original = sdk._request

    async def malformed(route, *args, **kwargs):
        result = await original(route, *args, **kwargs)
        if route == "/v2/orders":
            result["fills"][0]["lots"] = 0
        return result

    sdk._request = malformed
    with pytest.raises(ReadError) as caught:
        await sdk.trade(state["owner"], 0, "buy", "0.001", "63680.96", "1", AGENT)
    assert caught.value.kind == "malformed-response"
    assert len([c for c in state["calls"] if c[0] == "/v2/orders"]) == 1


async def test_split_suppresses_snapshot_but_keeps_success(engine):
    sdk, state = engine
    state["raw"]["/v2/markets"][0]["split"] = {
        "close_at_ms": NOW + 10000,
        "reopen_at_ms": NOW + 20000,
        "shares_after": 10,
        "shares_before": 1,
        "closed": False,
    }
    result = await sdk.place_order(
        state["owner"], 0, "buy", "0.001", AGENT, type="limit", limit_price="60000"
    )
    assert result["status"] == "resting"
    assert "trading" not in result


@pytest.mark.parametrize("sell_bps", [10000, 11000])
async def test_nonpositive_maker_bids_are_not_usable(environment, sell_bps):
    sdk, state = environment
    market = (await sdk.markets())[0]
    wire = maker_wire()
    wire["model"].update(sell_bps=sell_bps, bps_per_100k=0)
    assert math.maker_order_prices(market, sdk._maker_quotes(wire)) is None
