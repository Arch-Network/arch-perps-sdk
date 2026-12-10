import copy
import json

import pytest

from arch_perps_sdk import ReadError
from test_reads import environment


class Socket:
    def __init__(self, messages):
        self.messages = iter(messages)
        self.sent = []
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.close()

    async def send(self, message):
        self.sent.append(message)

    async def close(self):
        self.closed = True

    def __aiter__(self):
        return self

    async def __anext__(self):
        try:
            return next(self.messages)
        except StopIteration:
            raise StopAsyncIteration from None


async def test_price_updates_are_decimal_and_monotonic(environment):
    sdk, state = environment
    markets = await sdk.markets()
    wire = copy.deepcopy(state["raw"]["/v2/markets"][0])
    wire["mark_at_ms"] += 1000
    socket = Socket(
        [json.dumps({"type": "ack"}), json.dumps({"type": "prices", "markets": [wire]})]
    )
    sdk.stream_url = "wss://engine.test/ws"
    sdk.websocket_connect = lambda _: socket
    stream = sdk.stream_prices()
    update = await anext(stream)
    assert socket.sent == ['{"subscribe":"prices"}']
    assert socket in sdk._sockets
    held = sdk.merge_prices(None, update)
    assert sdk.merge_prices(held, update) == held
    changed = sdk.with_prices(markets, held)
    assert changed[0]["mark_at"] == update[0]["mark_at"]
    assert markets[0]["mark_at"] != changed[0]["mark_at"]
    stale = copy.deepcopy(update)
    stale[0]["mark_at"] = markets[0]["mark_at"]
    assert sdk.merge_prices(held, stale) == held
    mismatch = copy.deepcopy(held)
    mismatch[str(markets[0]["id"])]["lot_size"] = "1000"
    assert sdk.with_prices(markets, mismatch) == markets
    await sdk.aclose()
    assert socket.closed
    await stream.aclose()
    assert not sdk._sockets


@pytest.mark.parametrize("message", ["garbage", '{"type":"prices","markets":[{}]}'])
async def test_malformed_stream_closes_socket(environment, message):
    sdk, state = environment
    socket = Socket([message])
    sdk.stream_url = "wss://engine.test/ws"
    sdk.websocket_connect = lambda _: socket
    with pytest.raises(ReadError) as caught:
        await anext(sdk.stream_prices())
    assert caught.value.kind == "malformed-response"
    assert socket.closed and not sdk._sockets


async def test_connection_failure_is_a_read_error(environment):
    sdk, state = environment
    sdk.stream_url = "wss://engine.test/ws"

    def failed(_):
        raise OSError("connection refused")

    sdk.websocket_connect = failed
    with pytest.raises(ReadError) as caught:
        await anext(sdk.stream_prices())
    assert caught.value.kind == "network"
