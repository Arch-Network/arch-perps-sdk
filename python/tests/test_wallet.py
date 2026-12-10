import copy
import hashlib
import json
import struct
from pathlib import Path

import httpx
import pytest

from arch_perps_sdk import PerpsSdk, TransactionError, ReadError, Agent
from arch_perps_sdk.chain import (
    Chain,
    SYSTEM,
    TOKEN,
    ata,
    pda,
    compile_transaction,
    signing_challenge,
    instruction,
    meta,
)
from arch_perps_sdk.defaults import MAINNET

FIXTURE = json.loads((Path(__file__).parent / "fixtures/chain-parity.json").read_text())
OWNER = bytes.fromhex(FIXTURE["owner"])
AGENT = Agent("11" * 32)


def normalized(value):
    if isinstance(value, bytes):
        return value.hex()
    if isinstance(value, list):
        return [normalized(v) for v in value]
    if isinstance(value, dict):
        return {k: normalized(v) for k, v in value.items()}
    return value


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda case: case["name"])
def test_chain_instruction_and_transaction_parity(case):
    sdk = PerpsSdk(
        validator_rpc="https://node.test/rpc",
        indexer_rpc="https://indexer.test/rpc",
        indexer_rest="https://indexer.test",
    )
    tags = {
        "create": 2,
        "set_agent": 3,
        "register": 10,
        "revoke": 11,
        "deposit": 4,
        "withdraw": 5,
        "request_exit": 6,
        "cancel_exit": 7,
        "execute_exit": 8,
    }
    tag = tags[case["name"]]
    ix = sdk._instruction(
        tag,
        OWNER,
        agent=bytes.fromhex(FIXTURE["agent"]),
        expires=1800000000,
        amount=1000000,
        sequence=3,
        operator=bytes.fromhex(FIXTURE["operator"]),
    )
    assert normalized(ix) == case["instruction"]
    address = Chain.nonce_address(OWNER)
    advance = instruction(
        SYSTEM, [meta(address, writable=True), meta(OWNER, True)], struct.pack("<I", 9)
    )
    transaction = compile_transaction(
        [advance, ix], OWNER, bytes.fromhex(FIXTURE["blockhash"])
    )
    assert normalized(transaction) == case["transaction"]
    assert signing_challenge(transaction["message"]) == case["challenge"]


@pytest.fixture
async def wallet_environment():
    state = {
        "held": {},
        "sent": [],
        "wallet_calls": [],
        "phases": [],
        "engine_calls": [],
        "processed": True,
        "rpc_error": None,
        "withdraw_error": None,
    }
    program = bytes.fromhex(MAINNET["program_id"])
    exchange = bytes.fromhex(MAINNET["exchange"])
    mint = bytes.fromhex(MAINNET["mint"])
    nonce = Chain.nonce_address(OWNER)
    sponsored = Chain.nonce_address(OWNER, bytes.fromhex(MAINNET["nonce_sponsor"]))

    def account(data, owner=SYSTEM):
        return {
            "data": list(data),
            "owner": list(owner),
            "lamports": 1000,
            "is_executable": False,
        }

    state["held"][nonce.hex()] = account(
        struct.pack("<I", 1) + OWNER + bytes.fromhex(FIXTURE["blockhash"])
    )
    data = bytearray(176)
    data[:8] = b"PXACCNT1"
    data[8:40] = exchange
    data[40:72] = OWNER
    data[72:104] = bytes.fromhex(AGENT.public_key)
    struct.pack_into("<Q", data, 104, 50000000)
    struct.pack_into("<Q", data, 120, 3)
    struct.pack_into("<q", data, 144, 1800000000)
    data[168] = 255
    data[169] = 1
    state["account_address"] = pda([b"account", exchange, OWNER], program)[0].hex()
    state["held"][state["account_address"]] = account(data, program)
    data = bytearray(165)
    data[:32] = mint
    data[32:64] = OWNER
    struct.pack_into("<Q", data, 64, 125000000)
    state["token_address"] = ata(OWNER, mint).hex()
    state["held"][state["token_address"]] = account(data, TOKEN)

    async def handler(request):
        if request.url.path == "/rpc":
            body = json.loads(request.content)
            method = body["method"]
            if method == "get_multiple_accounts":
                result = [state["held"].get(bytes(key).hex()) for key in body["params"]]
            elif method == "get_best_block_hash":
                result = "77" * 32
            elif method == "get_processed_transaction":
                result = state.get(
                    "processed_reply",
                    ({"status": {"type": "Processed"}} if state["processed"] else None),
                )
            elif method == "send_transaction":
                state["sent"].append(body["params"])
                if state["rpc_error"] is not None:
                    return httpx.Response(
                        200,
                        json={
                            "jsonrpc": "2.0",
                            "id": body["id"],
                            "error": state["rpc_error"],
                        },
                    )
                result = f'{len(state["sent"]):064x}'
                held = state["held"].get(nonce.hex())
                if held and len(held["data"]) == 68:
                    held["data"][36:] = hashlib.sha256(
                        bytes(held["data"][36:])
                    ).digest()
            else:
                raise AssertionError(method)
            return httpx.Response(
                200, json={"jsonrpc": "2.0", "id": body["id"], "result": result}
            )
        state["engine_calls"].append(request)
        if request.url.path == "/v1/info":
            return httpx.Response(
                200,
                json={
                    "program": state.get("engine_program", MAINNET["program_id"]),
                    "exchange": MAINNET["exchange"],
                    "mint": MAINNET["mint"],
                    "operator": FIXTURE["operator"],
                },
            )
        if request.url.path == "/v1/withdraw":
            state["sent"].append(json.loads(request.content)["transaction"])
            if state["withdraw_error"]:
                return httpx.Response(
                    state["withdraw_error"][0], json=state["withdraw_error"][1]
                )
            return httpx.Response(200, json={"txid": "aa" * 32})
        raise AssertionError(str(request.url))

    async def signer(challenge):
        state["wallet_calls"].append(challenge)
        return "11" * 64

    async def sleep(_):
        pass

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    sdk = PerpsSdk(
        validator_rpc="https://node.test/rpc",
        indexer_rpc="https://indexer.test/rpc",
        indexer_rest="https://indexer.test",
        perps_url="https://engine.test",
        clock=lambda: 1795063625539,
        http_client=client,
        sleep=sleep,
        confirmation_timeout=4,
    )
    yield sdk, state, signer
    await sdk.aclose()
    await client.aclose()


async def test_register_revoke_and_delayed_exit_instructions(wallet_environment):
    sdk, state, signer = wallet_environment
    for operation, tag, args in [
        (sdk.register_agent, 10, (OWNER.hex(), AGENT.public_key, signer)),
        (sdk.revoke_agent, 11, (OWNER.hex(), AGENT.public_key, signer)),
        (sdk.request_exit, 6, (OWNER.hex(), "1", signer)),
        (sdk.cancel_exit, 7, (OWNER.hex(), signer)),
        (sdk.execute_exit, 8, (OWNER.hex(), signer)),
    ]:
        answer = await operation(*args)
        assert len(answer["txid"]) == 64
        transaction = state["sent"][-1]
        assert transaction["message"]["instructions"][-1]["data"][0] == tag
        assert transaction["message"]["instructions"][0]["data"] == [9, 0, 0, 0]
    assert len(state["wallet_calls"]) == 5


async def test_wallet_funding_revalidates_handle_and_state(wallet_environment):
    sdk, state, signer = wallet_environment
    state["held"][state["account_address"]] = None
    preview = await sdk.preview_fund(OWNER.hex(), "10", AGENT.public_key)
    assert preview["creates_account"] and preview["balance"]["sufficient"]
    tampered = {**preview["prepared"], "exchange": "ee" * 32}
    with pytest.raises(ReadError):
        await sdk.fund(tampered, signer)
    assert not state["wallet_calls"]
    answer = await sdk.fund(preview["prepared"], signer)
    assert answer["created_account"] and answer["set_agent"]
    assert [
        ix["data"][0] for ix in state["sent"][-1]["message"]["instructions"][1:]
    ] == [2, 4, 3]


async def test_withdrawal_posts_owner_signature_for_engine_cosigning(
    wallet_environment,
):
    sdk, state, signer = wallet_environment
    result = await sdk.withdraw(OWNER.hex(), "1", signer)
    assert result["txid"] == "aa" * 32
    transaction = state["sent"][0]
    assert transaction["message"]["header"]["num_required_signatures"] == 2
    assert len(transaction["signatures"]) == 1
    assert transaction["message"]["account_keys"][0] == list(OWNER)
    assert transaction["message"]["instructions"][0]["data"] == [9, 0, 0, 0]
    assert transaction["message"]["instructions"][-1]["data"] == list(
        bytes.fromhex("0540420f00000000000300000000000000")
    )


async def test_wrong_deployment_refuses_before_wallet(wallet_environment):
    sdk, state, signer = wallet_environment
    state["engine_program"] = "ee" * 32
    with pytest.raises(ReadError):
        await sdk.withdraw(OWNER.hex(), "1", signer)
    assert not state["sent"] and not state["wallet_calls"]


async def test_missing_nonce_refuses_withdrawal_before_wallet(wallet_environment):
    sdk, state, signer = wallet_environment
    state["held"].pop(Chain.nonce_address(OWNER).hex())
    with pytest.raises(TransactionError):
        await sdk.withdraw(OWNER.hex(), "1", signer)
    assert not state["sent"] and not state["wallet_calls"]


@pytest.mark.parametrize(
    "status,body,outcome",
    [
        (502, {"error": "chain_unknown", "message": "lost"}, "unknown"),
        (403, {"error": "not_authorized", "message": "no"}, "not-broadcast"),
        (403, {"message": "proxy refused"}, "unknown"),
    ],
)
async def test_withdrawal_refusals_do_not_resubmit(
    wallet_environment, status, body, outcome
):
    sdk, state, signer = wallet_environment
    state["withdraw_error"] = (status, body)
    with pytest.raises(TransactionError) as error:
        await sdk.withdraw(OWNER.hex(), "1", signer)
    assert error.value.detail["outcome"] == outcome
    assert len(state["sent"]) == 1


async def test_confirmation_timeout_keeps_uncertain_outcome(wallet_environment):
    sdk, state, signer = wallet_environment
    state["processed"] = False
    with pytest.raises(TransactionError) as error:
        await sdk.register_agent(OWNER.hex(), AGENT.public_key, signer)
    assert error.value.detail["outcome"] == "unknown"
    assert len(state["sent"]) == 1


async def test_sponsored_nonce_is_preferred(wallet_environment):
    sdk, state, _ = wallet_environment
    address = Chain.nonce_address(OWNER, bytes.fromhex(MAINNET["nonce_sponsor"]))
    state["held"][address.hex()] = {
        "data": list(struct.pack("<I", 1) + OWNER + b"\x88" * 32),
        "owner": list(SYSTEM),
        "lamports": 392,
        "is_executable": False,
    }
    transaction, selected = await sdk._chain.prepare(
        OWNER, [sdk._instruction(7, OWNER)]
    )
    assert selected == address
    assert transaction["message"]["recent_blockhash"] == b"\x88" * 32
