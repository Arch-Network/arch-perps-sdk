import asyncio
import struct

import pytest

from arch_perps_sdk import Agent, PerpsSdk, ReadError, TransactionError
from arch_perps_sdk.chain import Chain, SYSTEM, pda
from test_wallet import wallet_environment, OWNER, AGENT
from test_reads import environment
from test_trading import engine


async def test_cancellation_after_submission_retains_transaction_id(wallet_environment):
    sdk, state, signer = wallet_environment

    async def phase(event):
        if event["phase"] == "submitted":
            raise asyncio.CancelledError()

    with pytest.raises(TransactionError) as caught:
        await sdk.register_agent(OWNER.hex(), AGENT.public_key, signer, on_phase=phase)
    assert caught.value.detail == {"outcome": "unknown", "txid": "0" * 63 + "1"}
    assert len(state["sent"]) == 1


async def test_confirmed_hook_cannot_erase_success(wallet_environment):
    sdk, state, signer = wallet_environment

    async def phase(event):
        if event["phase"] == "confirmed":
            raise asyncio.CancelledError()

    result = await sdk.register_agent(
        OWNER.hex(), AGENT.public_key, signer, on_phase=phase
    )
    assert result["txid"] == "0" * 63 + "1"
    assert len(state["sent"]) == 1


@pytest.mark.parametrize("reply", [{"status": {"type": None}}, {"status": None}, []])
async def test_malformed_confirmation_stays_unknown(wallet_environment, reply):
    sdk, state, signer = wallet_environment
    state["processed_reply"] = reply
    with pytest.raises(TransactionError) as caught:
        await sdk.register_agent(OWNER.hex(), AGENT.public_key, signer)
    assert caught.value.detail["outcome"] == "unknown"
    assert caught.value.detail["txid"] == "0" * 63 + "1"


async def test_failed_confirmation_with_null_logs_is_known(wallet_environment):
    sdk, state, signer = wallet_environment
    state["processed_reply"] = {
        "status": {"type": "Failed", "message": "instruction rejected"},
        "logs": None,
    }
    with pytest.raises(TransactionError) as caught:
        await sdk.register_agent(OWNER.hex(), AGENT.public_key, signer)
    assert "outcome" not in caught.value.detail
    assert caught.value.detail["logs"] == []
    assert caught.value.detail["txid"] == "0" * 63 + "1"


@pytest.mark.parametrize("code", ["-32001", True, None, 2**60])
async def test_malformed_rpc_refusal_does_not_release_nonce(wallet_environment, code):
    sdk, state, signer = wallet_environment
    state["rpc_error"] = {"code": code, "message": "send failed"}
    with pytest.raises(TransactionError) as caught:
        await sdk.register_agent(OWNER.hex(), AGENT.public_key, signer)
    assert caught.value.detail["outcome"] == "unknown"
    assert sdk._chain.spent[Chain.nonce_address(OWNER)]
    assert len(state["sent"]) == 1


@pytest.mark.parametrize("system", [True, False])
async def test_executable_registry_never_authorizes_agent(environment, system):
    sdk, state = environment
    agent = Agent("11" * 32)
    owner = bytes.fromhex(state["owner"])
    address, bump = pda([b"agents", sdk._exchange, owner], sdk._program)
    data = bytearray(400)
    data[:8] = b"PXAGENT1"
    data[8:40] = sdk._exchange
    data[40:72] = owner
    data[72:74] = bytes([bump, 1])
    data[80:112] = bytes.fromhex(agent.public_key)
    struct.pack_into("<q", data, 112, int(state["now"] / 1000) + 3600)
    state["held"][address.hex()] = {
        "data": [] if system else list(data),
        "owner": list(SYSTEM if system else sdk._program),
        "lamports": 1,
        "is_executable": True,
    }
    with pytest.raises(ReadError) as caught:
        await sdk.portfolio(state["owner"], agent)
    assert caught.value.kind == "malformed-response"


async def test_testnet_does_not_use_a_mainnet_engine():
    async with PerpsSdk(
        validator_rpc="https://node.test",
        indexer_rpc="https://indexer.test/rpc",
        indexer_rest="https://indexer.test",
        network_id="testnet",
    ) as sdk:
        assert sdk.create_agent().public_key
        with pytest.raises(ReadError) as caught:
            await sdk.markets()
        assert caught.value.detail["reason"] == "not-configured"
        with pytest.raises(ReadError):
            await anext(sdk.stream_prices())


async def test_close_fallback_refuses_a_changed_lot(engine, monkeypatch):
    sdk, state = engine
    state["no_quote"] = True
    original = sdk._checked

    async def checked(*args, **kwargs):
        result = await original(*args, **kwargs)
        state["raw"]["/v1/markets"][0]["lots_per_unit"] *= 10
        return result

    monkeypatch.setattr(sdk, "_checked", checked)
    result = await sdk.close_all(
        state["owner"],
        [
            {
                "market": 0,
                "side": "long",
                "size": "0.001",
                "at": "market",
                "reference_price": "63680.96",
                "slippage_percent": "1",
            }
        ],
        AGENT,
    )
    assert result["outcomes"][0]["status"] == "failed"
    assert result["outcomes"][0]["error"]["detail"]["server_code"] == "lot-changed"
    assert len(state["orders"]) == 1
    assert not [c for c in state["calls"] if c[0] == "/v1/rfq"]


async def test_lost_cancel_batch_suppresses_later_snapshot(engine, monkeypatch):
    sdk, state = engine
    original = sdk._batch
    count = 0

    async def batch(*args, **kwargs):
        nonlocal count
        count += 1
        if count == 1:
            raise ReadError("network", {}, "lost batch")
        return await original(*args, **kwargs)

    monkeypatch.setattr(sdk, "_batch", batch)
    result = await sdk.cancel_all(state["owner"], [str(i) for i in range(65)], AGENT)
    assert result["outcomes"][0]["status"] == "failed"
    assert result["outcomes"][-1]["status"] == "cancelled"
    assert "trading" not in result


async def test_close_fallback_uses_latest_snapshot(engine, monkeypatch):
    sdk, state = engine
    state["no_quote"] = True

    async def trade(*args, **kwargs):
        return {
            "order": {"status": "filled"},
            "trading": {"snapshot": "after-fallback"},
        }

    monkeypatch.setattr(sdk, "_trade", trade)
    result = await sdk.close_all(
        state["owner"],
        [
            {
                "market": 0,
                "side": "long",
                "size": "0.001",
                "at": "market",
                "reference_price": "63680.96",
                "slippage_percent": "1",
            }
        ],
        AGENT,
    )
    assert result["trading"] == {"snapshot": "after-fallback"}


async def test_lost_fallback_discards_earlier_snapshot(engine, monkeypatch):
    sdk, state = engine
    state["no_quote"] = True

    async def trade(*args, **kwargs):
        raise ReadError("network", {}, "lost order")

    monkeypatch.setattr(sdk, "_trade", trade)
    result = await sdk.close_all(
        state["owner"],
        [
            {
                "market": 0,
                "side": "long",
                "size": "0.001",
                "at": "market",
                "reference_price": "63680.96",
                "slippage_percent": "1",
            }
        ],
        AGENT,
    )
    assert result["outcomes"][0]["status"] == "failed"
    assert "trading" not in result


async def test_unexpected_post_submit_error_preserves_id(wallet_environment):
    sdk, state, signer = wallet_environment

    async def sleep(_):
        raise RuntimeError("host scheduler stopped")

    sdk._chain.sleep = sleep
    with pytest.raises(TransactionError) as caught:
        await sdk.register_agent(OWNER.hex(), AGENT.public_key, signer)
    assert caught.value.detail["txid"] == "0" * 63 + "1"
    assert caught.value.detail["outcome"] == "unknown"
    assert len(state["sent"]) == 1


async def test_reverse_fallback_uses_latest_snapshot(engine, monkeypatch):
    sdk, state = engine
    original = sdk._checked

    async def checked(*args, **kwargs):
        answer, model, listed = await original(*args, **kwargs)
        answer["outcomes"][3] = {"error": "no_quote", "message": "No quote"}
        return answer, model, listed

    async def trade(*args, **kwargs):
        assert kwargs["expected_lot_size"]
        return {
            "order": {"status": "filled", "fills": [{"outcome": None}]},
            "trading": {"snapshot": "after-open"},
        }

    monkeypatch.setattr(sdk, "_checked", checked)
    monkeypatch.setattr(sdk, "_trade", trade)
    result = await sdk.reverse(
        state["owner"], 0, "long", "0.1234", "63680.96", "1", AGENT
    )
    assert result["status"] == "reversed"
    assert result["trading"] == {"snapshot": "after-open"}


async def test_definite_withdrawal_refusal_releases_unchanged_nonce(wallet_environment):
    sdk, state, signer = wallet_environment
    state["withdraw_error"] = (403, {"error": "not_authorized", "message": "refused"})
    with pytest.raises(TransactionError) as caught:
        await sdk.withdraw(OWNER.hex(), "1", signer)
    assert caught.value.detail["outcome"] == "not-broadcast"
    assert not sdk._chain.spent[Chain.nonce_address(OWNER)]
    result = await sdk.register_agent(OWNER.hex(), AGENT.public_key, signer)
    assert result["txid"] == "0" * 63 + "2"
    assert len(state["wallet_calls"]) == 2
