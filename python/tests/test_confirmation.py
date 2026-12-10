import json
import struct

import httpx
import pytest

from arch_perps_sdk import PerpsSdk, TransactionError, ReadError
from arch_perps_sdk.chain import Chain, SYSTEM, compile_transaction, instruction, meta
from arch_perps_sdk.transport import Transport

OWNER = bytes.fromhex("11" * 32)
NONCE = bytes.fromhex("22" * 32)
TXID = "33" * 32
ADDRESS = Chain.nonce_address(OWNER)


@pytest.fixture
async def confirmation():
    state = {
        "probe": None,
        "node_missing": True,
        "tip": 261,
        "anchor": 100,
        "stored": NONCE,
        "record": None,
        "calls": [],
        "methods": [],
    }

    async def handler(request):
        state["calls"].append(str(request.url))
        if request.method == "GET":
            value = (
                {"height": state["anchor"]}
                if "/blocks/" in request.url.path
                else state["record"]
            )
            return httpx.Response(404 if value is None else 200, json=value)
        body = json.loads(request.content)
        envelope = {"jsonrpc": "2.0", "id": body["id"]}
        method = body["method"]
        state["methods"].append((request.url.path, method))
        if method == "get_multiple_accounts":
            stored = state["stored"]
            value = [
                (
                    None
                    if stored is None
                    else {
                        "data": list(struct.pack("<I", 1) + OWNER + stored),
                        "owner": list(SYSTEM),
                        "lamports": 392,
                        "is_executable": False,
                    }
                )
            ]
        elif method == "get_block_count":
            value = state["tip"]
        elif method == "get_processed_transaction":
            if request.url.path == "/node-rpc" and state["node_missing"]:
                return httpx.Response(
                    200,
                    json={**envelope, "error": {"code": 404, "message": "not found"}},
                )
            value = (
                state["probe"]
                if request.url.path == "/indexer-rpc"
                else {"status": {"type": "Processing"}}
            )
            if isinstance(value, dict) and "error" in value:
                return httpx.Response(200, json={**envelope, **value})
        else:
            raise AssertionError(method)
        return httpx.Response(200, json={**envelope, "result": value})

    async def sleep(_):
        pass

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    sdk = PerpsSdk(
        validator_rpc="https://chain.test/node-rpc",
        indexer_rpc="https://chain.test/indexer-rpc",
        indexer_rest="https://chain.test",
        http_client=client,
        sleep=sleep,
        confirmation_timeout=42,
    )
    tx = compile_transaction(
        [instruction(SYSTEM, [meta(OWNER, True)], b"\0")], OWNER, NONCE
    )
    tx["signatures"] = [b"\x44" * 64]
    yield sdk._chain, tx, state
    await sdk.aclose()
    await client.aclose()


@pytest.mark.parametrize(
    "probe",
    [
        None,
        {"error": {"code": 404, "message": "pending"}},
        {"error": {"code": -32602, "message": "forward miss"}},
    ],
)
async def test_signature_fallback_recovers_success(confirmation, probe):
    chain, tx, state = confirmation
    state.update(probe=probe, record={"status": "Processed"})
    await chain.confirm(TXID, tx)
    assert sum("/indexer-rpc" in c for c in state["calls"]) == 3
    assert any("/transactions/" + (b"\x44" * 64).hex() in c for c in state["calls"])


async def test_signature_fallback_failure_is_known(confirmation):
    chain, tx, state = confirmation
    state["record"] = {"status": {"Failed": "instruction rejected"}, "logs": None}
    with pytest.raises(TransactionError) as caught:
        await chain.confirm(TXID, tx)
    assert caught.value.detail["txid"] == TXID
    assert "outcome" not in caught.value.detail
    assert caught.value.detail["logs"] == []


@pytest.mark.parametrize("nonce", [False, True])
async def test_expiry_requires_two_node_misses(confirmation, nonce):
    chain, tx, state = confirmation
    state["stored"] = bytes.fromhex("55" * 32)
    with pytest.raises(TransactionError) as caught:
        await chain.confirm(TXID, tx, ADDRESS if nonce else None)
    assert caught.value.kind == "expired"
    assert "outcome" not in caught.value.detail
    assert state["methods"].count(("/node-rpc", "get_processed_transaction")) == 2


@pytest.mark.parametrize(
    "override",
    [
        {"tip": 260},
        {"anchor": "100"},
        {"node_missing": False},
        {"record": {"status": "Processing"}},
        {"probe": {"status": {"type": None}}},
        {"probe": {"error": {"code": -32001, "message": "network"}}},
    ],
)
async def test_inconclusive_expiry_stays_unknown(confirmation, override):
    chain, tx, state = confirmation
    state.update(override)
    with pytest.raises(TransactionError) as caught:
        await chain.confirm(TXID, tx)
    assert caught.value.kind == "confirm-timeout"
    assert caught.value.detail["outcome"] == "unknown"


async def test_unchanged_nonce_cannot_expire(confirmation):
    chain, tx, state = confirmation
    with pytest.raises(TransactionError) as caught:
        await chain.confirm(TXID, tx, ADDRESS)
    assert caught.value.detail["outcome"] == "unknown"
    assert ("/node-rpc", "get_processed_transaction") not in state["methods"]


@pytest.mark.parametrize(
    "envelope",
    [
        {"jsonrpc": "2.0", "id": True, "result": None},
        {"id": 1, "result": None},
        {"jsonrpc": "2.0", "id": 1, "error": "bad"},
    ],
)
async def test_rpc_rejects_malformed_envelopes(envelope):
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json=envelope))
    ) as client:
        with pytest.raises(ReadError) as caught:
            await Transport(client).rpc("https://rpc.test", "send_transaction", {})
        assert caught.value.kind == "malformed-response"


@pytest.mark.parametrize("status", [307, 308])
async def test_signed_posts_are_never_redirected(status):
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(status, headers={"location": "https://other.test/submit"})

    async with httpx.AsyncClient(
        follow_redirects=True, transport=httpx.MockTransport(handler)
    ) as client:
        with pytest.raises(ReadError):
            await Transport(client).request(
                "POST", "https://engine.test/v1/orders", {"signature": "11" * 64}
            )
    assert len(requests) == 1
    assert requests[0].url.host == "engine.test"


@pytest.mark.parametrize("error", [{"code": 403, "message": "refused"}, None])
async def test_ambiguous_result_and_error_is_malformed(error):
    envelope = {"jsonrpc": "2.0", "id": 1, "result": TXID, "error": error}
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json=envelope))
    ) as client:
        with pytest.raises(ReadError) as caught:
            await Transport(client).rpc("https://rpc.test", "send_transaction", {})
        assert caught.value.kind == "malformed-response"
