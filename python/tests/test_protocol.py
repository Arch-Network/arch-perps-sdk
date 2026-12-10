import json
from pathlib import Path

import pytest
from coincurve import PublicKeyXOnly

from arch_perps_sdk.crypto import (
    Agent,
    create_agent,
    encode_message,
    message_digest,
    extract_signature,
)

FIXTURE = json.loads((Path(__file__).parent / "fixtures/signatures.json").read_text())


@pytest.mark.parametrize("case", FIXTURE["messages"], ids=lambda case: case["name"])
def test_rust_signing_vectors(case):
    signed = case["signed"]
    message = {k: v for k, v in signed.items() if k not in ("signer", "signature")}
    assert encode_message(case["tag"], message).hex() == case["borsh"]
    digest = message_digest(
        case["tag"], FIXTURE["exchange"], bytes.fromhex(case["borsh"])
    )
    assert PublicKeyXOnly(bytes.fromhex(signed["signer"])).verify(
        bytes.fromhex(signed["signature"]), digest
    )
    for scalar in ("11", "33", "22"):
        agent = Agent(scalar * 32)
        if agent.public_key == signed["signer"]:
            assert agent.sign(case["tag"], FIXTURE["exchange"], message) == signed
            break
    else:
        pytest.fail("Vector signer has no expected fixture key")


def test_agents_are_independent_and_do_not_expose_secret_in_repr():
    first, second = create_agent(), create_agent()
    assert first.public_key != second.public_key
    assert first.secret_key not in repr(first)
    assert len(first.public_key) == 64
    with pytest.raises(Exception):
        Agent("00" * 32)


def test_signature_witness_formats():
    raw = bytes(range(64))
    assert extract_signature(raw.hex()) == raw
    assert extract_signature((b"\x01\x40" + raw).hex()) == raw
    assert extract_signature((b"\x01\x41" + raw + b"\x01").hex()) == raw
    with pytest.raises(ValueError):
        extract_signature("invalid")


@pytest.mark.parametrize(
    "amount,expected", [("-1", "0"), ("0", "0"), ("0.000001", "0.000001")]
)
def test_available_collateral_never_negative(amount, expected):
    from arch_perps_sdk import available

    assert available(amount) == expected


def test_agent_authority_helper_uses_only_the_observed_legacy_grant():
    from arch_perps_sdk import agent_authorized

    grant = {"public_key": "11" * 32, "expired": False}
    assert agent_authorized({"agent": grant}, "11" * 32)
    assert not agent_authorized({"agent": grant}, None)
    assert not agent_authorized({"agent": {**grant, "expired": True}}, "11" * 32)
    assert not agent_authorized({"agent": None}, "11" * 32)
