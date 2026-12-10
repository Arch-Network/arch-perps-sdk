import copy
import json
from pathlib import Path

import httpx
import pytest
from coincurve import PublicKeyXOnly

from arch_perps_sdk import Agent, PerpsSdk, ReadError
from arch_perps_sdk.crypto import encode_message, message_digest

FIXTURE = json.loads((Path(__file__).parent / "fixtures/reads-parity.json").read_text())
AGENT = Agent("11" * 32)


@pytest.fixture
async def engine():
    state = copy.deepcopy(FIXTURE)
    state.update(
        {
            "calls": [],
            "orders": [],
            "next_id": 10,
            "change_once": False,
            "drop_batch": False,
            "no_quote": False,
            "drop_order": False,
            "fail_exit_batch": False,
            "bad_quote": False,
            "pending_quote": False,
            "quote_reads": 0,
            "wrong_hold": False,
            "no_batch": False,
        }
    )
    state["positions"] = {
        p["market"]: p["size"] for p in state["raw"]["/v2/account"]["positions"]
    }

    def verify(tag, signed):
        message = {k: v for k, v in signed.items() if k not in ("signer", "signature")}
        assert signed["signer"] == AGENT.public_key
        assert "secret_key" not in signed
        assert PublicKeyXOnly(bytes.fromhex(signed["signer"])).verify(
            bytes.fromhex(signed["signature"]),
            message_digest(tag, state["exchange"], encode_message(tag, message)),
        )
        return message

    def take_order(signed):
        message = verify(
            (
                "arch-perps/order/v2"
                if signed.get("slippage_margin") or signed.get("builder") is not None
                else "arch-perps/order/v1"
            ),
            signed,
        )
        state["orders"].append(message)
        if message["kind"]["type"] in ("limit", "trigger"):
            state["next_id"] += 1
            return {"status": "resting", "order_id": state["next_id"], "fills": []}
        if state["no_quote"] and message["kind"]["type"] == "market":
            return {"error": "no_quote", "message": "No quote"}
        before = state["positions"].get(message["market"], 0)
        lots = message["lots"] * (1 if message["side"] == "buy" else -1)
        state["positions"][message["market"]] = before + lots
        state["next_id"] += 1
        fill = {
            "id": state["next_id"],
            "time_ms": state["now"],
            "market": message["market"],
            "lots": lots,
            "price": 6368096,
            "kind": "maker",
            "order_id": None,
            "index_price": 6368096,
            "isolated_margin": message["isolated_margin"],
            "outcome": {
                "position_before": before,
                "entry_price": 6300000,
                "closed_pnl": 0,
                "fee": 0,
                "funding": 0,
                "opened_fill": 1 if before else state["next_id"],
            },
        }
        return {"status": "filled", "order_id": None, "fills": [fill]}

    async def handler(request):
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        state["calls"].append((path, copy.deepcopy(body)))
        if path == "/rpc":
            result = [state["held"].get(bytes(key).hex()) for key in body["params"]]
            return httpx.Response(
                200, json={"jsonrpc": "2.0", "id": body["id"], "result": result}
            )
        if request.method == "GET":
            if path.startswith("/v2/rfq/"):
                state["quote_reads"] += 1
                quote = {
                    **state["quote"],
                    "priced": True,
                    "bid": 6367459,
                    "ask": 6368733,
                }
                return httpx.Response(200, json=quote)
            return httpx.Response(200, json=state["raw"][path])
        if path == "/v2/rfq":
            message = verify("arch-perps/rfq/v1", body)
            state["quote"] = {
                "id": 50,
                "account": "ff" * 32 if state["bad_quote"] else message["account"],
                "market": message["market"],
                "lots": message["lots"],
                "priced": not state["pending_quote"],
                "bid": 6367459,
                "ask": 6368733,
                "expires_at_ms": state["now"] + 1500,
            }
            return httpx.Response(200, json=state["quote"])
        if path == "/v2/batch":
            if state["no_batch"]:
                return httpx.Response(
                    404, json={"error": "not_found", "message": "No route"}
                )
            if state["drop_batch"]:
                raise httpx.ReadTimeout("lost")
            if state["fail_exit_batch"] and any(
                "order" in value["action"]
                and value["action"]["order"]["kind"]["type"] == "trigger"
                for value in body["actions"]
            ):
                raise httpx.ReadTimeout("lost exits")
            outcomes = []
            stopped = False
            for value in body["actions"]:
                action = value["action"]
                if stopped:
                    outcomes.append({"skipped": True})
                    continue
                if "market" in action:
                    if state["change_once"]:
                        outcome = {"error": "market_changed", "message": "Changed"}
                        state["change_once"] = False
                    else:
                        outcome = {}
                elif "holds" in action:
                    asked = action["holds"]
                    matches = (
                        not state["wrong_hold"]
                        and state["positions"].get(asked["market"], 0) == asked["lots"]
                    )
                    outcome = (
                        {}
                        if matches
                        else {"error": "position_changed", "message": "Changed"}
                    )
                elif "cancel" in action:
                    verify("arch-perps/cancel/v1", action["cancel"])
                    outcome = {}
                elif "order_with_exits" in action:
                    signed = action["order_with_exits"]
                    verify(
                        (
                            "arch-perps/order-with-exits/v2"
                            if signed["order"].get("slippage_margin")
                            or signed["order"].get("builder") is not None
                            else "arch-perps/order-with-exits/v1"
                        ),
                        signed,
                    )
                    state["next_id"] += 1
                    state["orders"].append(signed["order"])
                    outcome = {
                        "status": "resting",
                        "order_id": state["next_id"],
                        "fills": [],
                    }
                else:
                    outcome = take_order(action["order"])
                outcomes.append(outcome)
                if "error" in outcome and value["stop_if_refused"]:
                    stopped = True
            return httpx.Response(
                200, json={"outcomes": outcomes, "account": state["raw"]["/v2/account"]}
            )
        if path == "/v2/orders":
            if state["drop_order"]:
                raise httpx.ReadTimeout("lost order")
            outcome = take_order(body)
            return httpx.Response(422 if "error" in outcome else 200, json=outcome)
        if path == "/v2/orders/cancel":
            verify("arch-perps/cancel/v1", body)
        elif path == "/v2/margin":
            verify("arch-perps/margin/v1", body)
        elif path == "/v2/leverage":
            verify("arch-perps/leverage/v1", body)
        else:
            raise AssertionError(path)
        return httpx.Response(200, json={"account": state["raw"]["/v2/account"]})

    from arch_perps_sdk.defaults import MAINNET

    state["exchange"] = MAINNET["exchange"]

    async def sleep(_):
        pass

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    sdk = PerpsSdk(
        validator_rpc="https://node.test/rpc",
        indexer_rpc="https://indexer.test/rpc",
        indexer_rest="https://indexer.test",
        perps_url="https://engine.test",
        http_client=client,
        clock=lambda: state["now"],
        sleep=sleep,
    )
    yield sdk, state
    await sdk.aclose()
    await client.aclose()


async def test_limit_order_uses_checked_batch_and_correct_units(engine):
    sdk, state = engine
    result = await sdk.place_order(
        state["owner"], 0, "buy", "0.001", AGENT, type="limit", limit_price="63680.965"
    )
    assert result["status"] == "resting"
    assert state["orders"][0]["lots"] == 10
    assert state["orders"][0]["limit_price"] == 6368096
    assert len([c for c in state["calls"] if c[0] == "/v2/batch"]) == 1
    assert not [c for c in state["calls"] if c[0] == "/v2/orders"]


async def test_market_check_can_retry_only_after_explicit_untaken_refusal(engine):
    sdk, state = engine
    state["change_once"] = True
    await sdk.place_order(
        state["owner"], 0, "buy", "0.001", AGENT, type="limit", limit_price="60000"
    )
    assert len([c for c in state["calls"] if c[0] == "/v2/batch"]) == 2
    assert len(state["orders"]) == 1
    assert len([c for c in state["calls"] if c[0] == "/v2/markets"]) == 2


@pytest.mark.parametrize("flag", ["drop_batch", "no_batch"])
async def test_lost_or_missing_batch_is_never_replayed_as_individual_orders(
    engine, flag
):
    sdk, state = engine
    state[flag] = True
    with pytest.raises(ReadError):
        await sdk.place_order(
            state["owner"], 0, "buy", "0.001", AGENT, type="limit", limit_price="60000"
        )
    assert len([c for c in state["calls"] if c[0] == "/v2/batch"]) == 1
    assert not [c for c in state["calls"] if c[0] == "/v2/orders"]


async def test_isolated_margin_and_v2_signing(engine):
    sdk, state = engine
    await sdk.place_order(
        state["owner"],
        0,
        "buy",
        "0.001",
        AGENT,
        type="limit",
        limit_price="64000",
        margin={"mode": "isolated", "leverage": "5"},
    )
    order = state["orders"][0]
    assert order["isolated_margin"] > 0 and order["slippage_margin"] > 0


async def test_resting_order_bracket_is_one_signed_submission(engine):
    sdk, state = engine
    await sdk.place_order(
        state["owner"],
        0,
        "buy",
        "0.001",
        AGENT,
        type="limit",
        limit_price="64000",
        take_profit_price="70000",
        stop_loss_price="60000",
    )
    batch = next(body for path, body in state["calls"] if path == "/v2/batch")
    assert "order_with_exits" in batch["actions"][1]["action"]


async def test_trade_with_exits_has_one_checked_exchange(engine):
    sdk, state = engine
    result = await sdk.trade(
        state["owner"],
        0,
        "buy",
        "0.001",
        "63680.96",
        "1",
        AGENT,
        take_profit_price="70000",
        stop_loss_price="60000",
    )
    assert result["order"]["status"] == "filled"
    assert result["tp_sl"]["take_profit"]["status"] == "resting"
    assert result["tp_sl"]["stop_loss"]["status"] == "resting"
    batch = next(body for path, body in state["calls"] if path == "/v2/batch")
    assert len(batch["actions"]) == 4
    assert not [c for c in state["calls"] if c[0] == "/v2/orders"]


async def test_trade_lost_answer_is_not_retried(engine):
    sdk, state = engine
    state["drop_order"] = True
    with pytest.raises(ReadError):
        await sdk.trade(state["owner"], 0, "buy", "0.001", "63680.96", "1", AGENT)
    assert len([c for c in state["calls"] if c[0] == "/v2/orders"]) == 1
    assert not [c for c in state["calls"] if c[0] == "/v2/rfq"]


async def test_v2_rfq_is_priced_in_one_request(engine):
    sdk, state = engine
    state["pending_quote"] = True
    result = await sdk.request_quote(state["owner"], 0, "0.001", AGENT)
    assert result["id"] == "50"
    assert result["bid"] == "63674.59"
    assert state["quote_reads"] == 0
    assert len([c for c in state["calls"] if c[0] == "/v2/rfq"]) == 1


async def test_bad_quote_owner_is_refused_before_order(engine):
    sdk, state = engine
    state["bad_quote"] = True
    with pytest.raises(ReadError) as error:
        await sdk.request_quote(state["owner"], 0, "0.001", AGENT)
    assert error.value.detail["server_code"] == "quote-mismatch"
    assert not state["orders"]


async def test_protected_trade_lost_answer_is_unknown_and_never_replayed(engine):
    sdk, state = engine
    state["fail_exit_batch"] = True
    with pytest.raises(ReadError):
        await sdk.trade(
            state["owner"],
            0,
            "buy",
            "0.001",
            "63680.96",
            "1",
            AGENT,
            take_profit_price="70000",
            stop_loss_price="60000",
        )
    assert len([c for c in state["calls"] if c[0] == "/v2/batch"]) == 1
    assert not [c for c in state["calls"] if c[0] in ("/v2/orders", "/v2/rfq")]


async def test_cancel_margin_and_leverage_signing(engine):
    sdk, state = engine
    await sdk.cancel_order(state["owner"], "3", AGENT)
    await sdk.adjust_margin(state["owner"], 0, "1", "remove", AGENT)
    await sdk.set_leverage(state["owner"], 0, "3.33", AGENT)
    margin = next(body for path, body in state["calls"] if path == "/v2/margin")
    leverage = next(body for path, body in state["calls"] if path == "/v2/leverage")
    assert margin["delta"] == -1000000 and leverage["leverage_x100"] == 333
    assert leverage["nonce"] > margin["nonce"]


async def test_cancel_all_batches_at_protocol_limit(engine):
    sdk, state = engine
    result = await sdk.cancel_all(state["owner"], [str(i) for i in range(65)], AGENT)
    assert len(result["outcomes"]) == 65
    assert all(v["status"] == "cancelled" for v in result["outcomes"])
    assert [
        len(body["actions"]) for path, body in state["calls"] if path == "/v2/batch"
    ] == [64, 1]


async def test_close_all_is_reduce_only_and_validates_whole_intent(engine):
    sdk, state = engine
    with pytest.raises(ReadError):
        await sdk.close_all(
            state["owner"],
            [
                {
                    "market": 0,
                    "side": "long",
                    "size": "0.001",
                    "at": "limit",
                    "limit_price": "60000",
                },
                {
                    "market": 0,
                    "side": "long",
                    "size": "0.001",
                    "at": "limit",
                    "limit_price": "60000",
                },
            ],
            AGENT,
        )
    assert not state["orders"]
    result = await sdk.close_all(
        state["owner"],
        [
            {
                "market": 0,
                "side": "long",
                "size": "0.001",
                "at": "limit",
                "limit_price": "60000",
            }
        ],
        AGENT,
    )
    assert result["outcomes"][0]["status"] == "sent"
    assert state["orders"][0]["reduce_only"] and state["orders"][0]["side"] == "sell"


async def test_reverse_checks_current_position_and_then_opens_other_side(engine):
    sdk, state = engine
    result = await sdk.reverse(
        state["owner"], 0, "long", "0.1234", "63680.96", "1", AGENT
    )
    assert result["status"] == "reversed"
    assert [order["reduce_only"] for order in state["orders"]] == [True, False]
    assert all(order["side"] == "sell" for order in state["orders"])


async def test_reverse_of_changed_position_sends_no_orders(engine):
    sdk, state = engine
    state["wrong_hold"] = True
    with pytest.raises(ReadError):
        await sdk.reverse(state["owner"], 0, "long", "0.1234", "63680.96", "1", AGENT)
    assert not state["orders"]


async def test_set_and_move_exit_preserve_reduce_only_protection(engine):
    sdk, state = engine
    result = await sdk.set_tp_sl(
        state["owner"],
        0,
        "long",
        "0.1234",
        AGENT,
        take_profit_price="70000",
        stop_loss_price="60000",
    )
    assert result["take_profit"]["status"] == "resting"
    moved = await sdk.move_tp_sl(state["owner"], "4", "70000", AGENT)
    assert moved["status"] == "moved"
    last = next(body for path, body in reversed(state["calls"]) if path == "/v2/batch")
    assert len(last["actions"]) == 3
    assert last["actions"][1]["stop_if_refused"]
    assert "cancel" in last["actions"][2]["action"]
