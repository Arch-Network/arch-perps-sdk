import copy
import json
from pathlib import Path

import httpx
import pytest

from arch_perps_sdk import PerpsSdk, ReadError
from test_math_parity import decode, snake

FIXTURE = json.loads((Path(__file__).parent / "fixtures/reads-parity.json").read_text())


@pytest.fixture
async def environment():
    state = copy.deepcopy(FIXTURE)
    state["requests"] = []

    async def handler(request):
        state["requests"].append(request)
        if request.url.path == "/rpc":
            body = json.loads(request.content)
            if body["method"] == "get_multiple_accounts":
                result = [state["held"].get(bytes(key).hex()) for key in body["params"]]
            else:
                raise AssertionError("Unexpected RPC " + body["method"])
            return httpx.Response(
                200, json={"jsonrpc": "2.0", "id": body["id"], "result": result}
            )
        return httpx.Response(200, json=state["raw"][request.url.path])

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    sdk = PerpsSdk(
        validator_rpc="https://node.test/rpc",
        indexer_rpc="https://indexer.test/rpc",
        indexer_rest="https://indexer.test",
        perps_url="https://engine.test",
        http_client=client,
        clock=lambda: state["now"],
    )
    yield sdk, state
    await sdk.aclose()
    await client.aclose()


@pytest.mark.parametrize("name", list(FIXTURE["expected"]))
async def test_typescript_read_parity(environment, name):
    sdk, state = environment
    operation = getattr(sdk, snake(name))
    if name in ("markets", "dayVolume"):
        actual = await operation()
    elif name in ("candles",):
        actual = await operation(0, "1m")
    elif name in ("fundingHistory", "marketTrades"):
        actual = await operation(0)
    else:
        actual = await operation(state["owner"])
    assert actual == decode(state["expected"][name])


async def test_agent_owner_binding_and_malformed_markets(environment):
    sdk, state = environment
    state["raw"]["/v2/api-keys"]["account"] = "ff" * 32
    with pytest.raises(ReadError, match="another owner"):
        await sdk.api_keys(state["owner"])
    state["raw"]["/v2/markets"][0]["lots_per_unit"] = 3
    with pytest.raises(ReadError) as error:
        await sdk.markets()
    assert error.value.kind == "malformed-response"


async def test_reads_do_not_sign_and_requests_are_public(environment):
    sdk, state = environment
    await sdk.portfolio(state["owner"])
    assert all(
        request.method == "GET"
        for request in state["requests"]
        if request.url.path != "/rpc"
    )
    assert all("signature" not in str(request.url) for request in state["requests"])
