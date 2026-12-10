from __future__ import annotations

import base64
import hashlib
import re
import secrets
import struct
from dataclasses import dataclass, field
from typing import Any, Mapping

from coincurve import PrivateKey

from .errors import invalid

MAX_SAFE_INTEGER = 2**53 - 1
SCALAR_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def key(value: str, field_name: str = "address", *, nonzero: bool = True) -> bytes:
    if not isinstance(value, str):
        raise invalid(field_name, "must be a public key")
    if re.fullmatch(r"[0-9a-fA-F]{64}", value):
        result = bytes.fromhex(value)
    else:
        try:
            number = 0
            for character in value:
                number = number * 58 + BASE58.index(character)
            size = (number.bit_length() + 7) // 8
            result = b"\0" * (len(value) - len(value.lstrip("1"))) + number.to_bytes(
                size, "big"
            )
        except (ValueError, OverflowError):
            raise invalid(
                field_name, "must be 64 hex characters or canonical base58"
            ) from None
        if base58(result) != value:
            raise invalid(field_name, "must be canonical base58")
    if len(result) != 32 or nonzero and not any(result):
        raise invalid(field_name, "must be a nonzero 32-byte key")
    return result


def base58(value: bytes) -> str:
    prefix = "1" * (len(value) - len(value.lstrip(b"\0")))
    number = int.from_bytes(value, "big")
    result = ""
    while number:
        number, digit = divmod(number, 58)
        result = BASE58[digit] + result
    return prefix + result


def integer(
    value: Any, field_name: str, *, minimum: int = 0, maximum: int = MAX_SAFE_INTEGER
) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise invalid(field_name, f"must be an integer from {minimum} to {maximum}")
    return value


def u64(value: int) -> bytes:
    return struct.pack("<Q", integer(value, "u64"))


def boolean(value: bool) -> bytes:
    if type(value) is not bool:
        raise invalid("boolean", "must be a boolean")
    return bytes([value])


def encode_order(order: Mapping[str, Any]) -> bytes:
    side = order["side"]
    if side not in ("buy", "sell"):
        raise invalid("side", "must be buy or sell")
    kind = order["kind"]
    variants = {"market": 0, "rfq": 1, "limit": 2, "trigger": 3}
    if kind.get("type") not in variants:
        raise invalid("kind", "is not an order kind")
    encoded_kind = bytes([variants[kind["type"]]])
    if kind["type"] == "rfq":
        encoded_kind += u64(kind["rfq_id"])
    if kind["type"] == "trigger":
        encoded_kind += u64(kind["trigger_price"]) + boolean(kind["above"])
    result = (
        key(order["account"])
        + struct.pack("<H", integer(order["market"], "market", maximum=65535))
        + bytes([side == "sell"])
        + u64(order["lots"])
        + encoded_kind
        + u64(order["limit_price"])
        + boolean(order["reduce_only"])
        + u64(order["expires_at_ms"])
        + u64(order["nonce"])
        + u64(order["isolated_margin"])
    )
    if order.get("slippage_margin", 0) or order.get("builder") is not None:
        builder = order.get("builder")
        result += u64(order.get("slippage_margin", 0))
        result += (
            b"\0"
            if builder is None
            else b"\1"
            + key(builder["builder"])
            + struct.pack("<I", integer(builder["fee_ppm"], "fee_ppm", maximum=1000))
        )
    return result


def encode_message(tag: str, message: Mapping[str, Any]) -> bytes:
    if "/order-with-exits/" in tag:
        return (
            encode_order(message["order"])
            + u64(message["take_profit"])
            + u64(message["stop_loss"])
        )
    if "/order/" in tag:
        return encode_order(message)
    account = key(message["account"])
    if tag.endswith("/cancel/v1"):
        return account + u64(message["order_id"])
    if tag.endswith("/auth/v1"):
        return account + u64(message["expires_at_ms"])
    if tag.endswith("/api-key-approve/v1"):
        return (
            account
            + key(message["agent"])
            + u64(message["valid_until_ms"])
            + u64(message["expires_at_ms"])
            + u64(message["nonce"])
        )
    if tag.endswith("/api-key-revoke/v1"):
        return (
            account
            + key(message["agent"])
            + u64(message["expires_at_ms"])
            + u64(message["nonce"])
        )
    if tag.endswith("/builder-fee-approve/v1"):
        return (
            account
            + key(message["builder"])
            + struct.pack(
                "<I", integer(message["max_fee_ppm"], "max_fee_ppm", maximum=1000)
            )
            + u64(message["expires_at_ms"])
            + u64(message["nonce"])
        )
    market = struct.pack("<H", integer(message["market"], "market", maximum=65535))
    if tag.endswith("/rfq/v1"):
        return account + market + u64(message["lots"]) + u64(message["nonce"])
    if tag.endswith("/margin/v1"):
        delta = integer(message["delta"], "delta", minimum=-MAX_SAFE_INTEGER)
        return account + market + struct.pack("<q", delta) + u64(message["nonce"])
    if tag.endswith("/leverage/v1"):
        return (
            account
            + market
            + struct.pack(
                "<I", integer(message["leverage_x100"], "leverage", maximum=2**32 - 1)
            )
            + u64(message["nonce"])
        )
    raise invalid("tag", "is not a perps signing domain")


def message_digest(tag: str, exchange: str | bytes, body: bytes) -> bytes:
    tag_hash = hashlib.sha256(tag.encode("ascii")).digest()
    return hashlib.sha256(
        tag_hash
        + tag_hash
        + (key(exchange) if isinstance(exchange, str) else exchange)
        + body
    ).digest()


@dataclass(frozen=True)
class Agent:
    secret_key: str = field(repr=False)
    public_key: str = field(init=False)

    def __post_init__(self):
        if not isinstance(self.secret_key, str) or not re.fullmatch(
            r"[0-9a-fA-F]{64}", self.secret_key
        ):
            raise invalid("agent", "must contain a 64-character hex secret key")
        raw = bytes.fromhex(self.secret_key)
        if not 0 < int.from_bytes(raw, "big") < SCALAR_ORDER:
            raise invalid("agent", "secret key is outside the curve order")
        object.__setattr__(
            self,
            "public_key",
            PrivateKey(raw).public_key.format(compressed=True)[1:].hex(),
        )

    def sign(
        self, tag: str, exchange: str, message: Mapping[str, Any]
    ) -> dict[str, Any]:
        body = encode_message(tag, message)
        signature = PrivateKey(bytes.fromhex(self.secret_key)).sign_schnorr(
            message_digest(tag, exchange, body), aux_randomness=bytes(32)
        )
        return {**message, "signer": self.public_key, "signature": signature.hex()}


def create_agent() -> Agent:
    while True:
        raw = secrets.token_bytes(32)
        if 0 < int.from_bytes(raw, "big") < SCALAR_ORDER:
            return Agent(raw.hex())


def extract_signature(text: str) -> bytes:
    try:
        raw = (
            bytes.fromhex(text)
            if re.fullmatch(r"(?:[0-9a-fA-F]{2})+", text)
            else base64.b64decode(text)
        )
    except (ValueError, TypeError):
        raise ValueError("Cannot decode signature as hex or base64") from None

    def adjusted(value: bytes):
        return (
            value
            if len(value) == 64
            else (
                value[2:]
                if len(value) == 66
                else value[2:-1] if len(value) == 67 else None
            )
        )

    def compact(data: bytes, offset: int):
        first = data[offset]
        count = 2 if first == 253 else 4 if first == 254 else 8 if first == 255 else 0
        return (
            (
                int.from_bytes(data[offset + 1 : offset + 1 + count], "little"),
                offset + 1 + count,
            )
            if count
            else (first, offset + 1)
        )

    try:
        count, at = compact(raw, 0)
        items = []
        if 0 < count <= 16:
            for _ in range(count):
                length, at = compact(raw, at)
                if at + length > len(raw):
                    raise ValueError()
                items.append(raw[at : at + length])
                at += length
            if at == len(raw) and adjusted(items[0]) is not None:
                return adjusted(items[0])
    except (ValueError, IndexError):
        pass
    result = adjusted(raw)
    if result is None:
        raise ValueError("Wallet response contains no valid 64-byte signature")
    return result
