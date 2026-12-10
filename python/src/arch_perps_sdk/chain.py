from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import inspect
import json
import re
import struct
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from coincurve import PublicKey

from .crypto import extract_signature, key
from .errors import (
    ReadError,
    TransactionError,
    invalid,
    malformed,
    transaction_failure,
    program_tables,
    decode_program_error,
)
from .transport import RpcError, Transport

SYSTEM = bytes(32)
TOKEN = bytes(
    [
        6,
        221,
        246,
        225,
        185,
        234,
        132,
        65,
        44,
        16,
        184,
        223,
        2,
        28,
        16,
        15,
        200,
        135,
        25,
        7,
        195,
        9,
        195,
        53,
        53,
        222,
        32,
        156,
        52,
        23,
        99,
        191,
    ]
)
ASSOCIATED_TOKEN = bytes(
    [
        140,
        151,
        35,
        17,
        132,
        146,
        123,
        119,
        181,
        241,
        128,
        17,
        143,
        204,
        104,
        52,
        20,
        183,
        124,
        82,
        30,
        90,
        119,
        8,
        28,
        247,
        29,
        95,
        96,
        106,
        83,
        132,
    ]
)
NONCE_SEED = b"arch-prime-nonce"


def pda(seeds: list[bytes], program: bytes) -> tuple[bytes, int]:
    if len(seeds) >= 16 or any(len(seed) > 32 for seed in seeds):
        raise invalid("seeds", "exceed program-address limits")
    for bump in range(255, 0, -1):
        digest = hashlib.sha256(b"".join(seeds) + bytes([bump]) + program).digest()
        try:
            PublicKey(digest)
        except ValueError:
            return digest, bump
    raise invalid("seeds", "have no program address")


def ata(owner: bytes, mint: bytes) -> bytes:
    return pda([owner, TOKEN, mint], ASSOCIATED_TOKEN)[0]


def meta(pubkey: bytes, signer: bool = False, writable: bool = False) -> dict:
    return {"pubkey": pubkey, "is_signer": signer, "is_writable": writable}


def instruction(program: bytes, accounts: list[dict], data: bytes) -> dict:
    return {"program_id": program, "accounts": accounts, "data": data}


def create_ata(owner: bytes, mint: bytes) -> dict:
    return instruction(
        ASSOCIATED_TOKEN,
        [
            meta(owner, True, True),
            meta(ata(owner, mint), writable=True),
            meta(owner),
            meta(mint),
            meta(SYSTEM),
            meta(TOKEN),
        ],
        b"\1",
    )


def compile_transaction(
    instructions: list[dict], payer: bytes, blockhash: bytes
) -> dict:
    entries: dict[bytes, list[bool]] = OrderedDict()
    for ix in instructions:
        entries.setdefault(ix["program_id"], [False, False])
        for account in ix["accounts"]:
            flags = entries.setdefault(account["pubkey"], [False, False])
            flags[0] |= account["is_signer"]
            flags[1] |= account["is_writable"]
    entries[payer] = [True, True]
    ordered = [payer]
    for flags in ([True, True], [True, False], [False, True], [False, False]):
        ordered.extend(
            address
            for address, actual in entries.items()
            if address != payer and actual == flags
        )
    if len(ordered) > 256 or len(instructions) > 255 or len(blockhash) != 32:
        raise invalid("transaction", "exceeds chain compilation limits")
    header = {
        "num_required_signatures": sum(flags[0] for flags in entries.values()),
        "num_readonly_signed_accounts": sum(s and not w for s, w in entries.values()),
        "num_readonly_unsigned_accounts": sum(
            not s and not w for s, w in entries.values()
        ),
    }
    return {
        "version": 0,
        "signatures": [],
        "message": {
            "header": header,
            "account_keys": ordered,
            "recent_blockhash": blockhash,
            "instructions": [
                {
                    "program_id_index": ordered.index(ix["program_id"]),
                    "accounts": [ordered.index(a["pubkey"]) for a in ix["accounts"]],
                    "data": ix["data"],
                }
                for ix in instructions
            ],
        },
    }


def serialize_message(message: Mapping) -> bytes:
    header = message["header"]
    keys = message["account_keys"]
    out = bytes(
        header[name]
        for name in (
            "num_required_signatures",
            "num_readonly_signed_accounts",
            "num_readonly_unsigned_accounts",
        )
    )
    out += (
        struct.pack("<I", len(keys))
        + b"".join(bytes(k) for k in keys)
        + bytes(message["recent_blockhash"])
    )
    out += struct.pack("<I", len(message["instructions"]))
    for ix in message["instructions"]:
        out += (
            bytes([ix["program_id_index"]])
            + struct.pack("<I", len(ix["accounts"]))
            + bytes(ix["accounts"])
        )
        out += struct.pack("<I", len(ix["data"])) + bytes(ix["data"])
    return out


def signing_challenge(message: Mapping) -> str:
    first = hashlib.sha256(serialize_message(message)).hexdigest().encode("ascii")
    return hashlib.sha256(first).hexdigest()


def wire_transaction(transaction: Mapping) -> dict:
    def convert(value):
        if isinstance(value, bytes):
            return list(value)
        if isinstance(value, Mapping):
            return {k: convert(v) for k, v in value.items()}
        if isinstance(value, (tuple, list)):
            return [convert(v) for v in value]
        return value

    return convert(transaction)


async def invoke(callback, *args):
    if callback is None:
        return None
    answer = callback(*args)
    return await answer if inspect.isawaitable(answer) else answer


class Chain:
    def __init__(
        self,
        transport: Transport,
        validator_rpc: str,
        indexer_rpc: str,
        indexer_rest: str,
        sponsor: bytes | None,
        *,
        clock: Callable[[], float],
        sleep=asyncio.sleep,
        confirmation_timeout: float = 600,
        program_id: str | None = None,
        verbose_program_errors: bool = False,
    ):
        self.http, self.node, self.rpc, self.rest = (
            transport,
            validator_rpc,
            indexer_rpc,
            indexer_rest.rstrip("/"),
        )
        self.sponsor, self.clock, self.sleep, self.confirmation_timeout = (
            sponsor,
            clock,
            sleep,
            confirmation_timeout,
        )
        self.spent: dict[bytes, list[bytes]] = {}
        self.program_errors = program_tables(program_id) if program_id else {}
        self.verbose_program_errors = verbose_program_errors

    async def accounts(self, addresses: list[bytes]) -> list[dict | None]:
        result = await self.http.rpc(
            self.node, "get_multiple_accounts", [list(k) for k in addresses]
        )
        if not isinstance(result, list) or len(result) != len(addresses):
            raise malformed("get_multiple_accounts")
        parsed = []
        for row in result:
            if row is None:
                parsed.append(None)
                continue
            if (
                not isinstance(row, dict)
                or not isinstance(row.get("data"), list)
                or not isinstance(row.get("owner"), list)
                or any(
                    type(b) is not int or not 0 <= b <= 255
                    for b in row["data"] + row["owner"]
                )
                or type(row.get("lamports")) is not int
                or type(row.get("is_executable")) is not bool
            ):
                raise malformed("account")
            try:
                data, owner = bytes(row["data"]), bytes(row["owner"])
                lamports = int(row["lamports"])
            except (KeyError, ValueError, TypeError):
                raise malformed("account") from None
            if len(owner) != 32 or not 0 <= lamports <= 2**64 - 1:
                raise malformed("account")
            parsed.append({**row, "data": data, "owner": owner, "lamports": lamports})
        return parsed

    @staticmethod
    def nonce_address(owner: bytes, sponsor: bytes | None = None) -> bytes:
        base, seed = (
            (owner, NONCE_SEED)
            if sponsor is None
            else (sponsor, owner[:16].hex().encode("ascii"))
        )
        return hashlib.sha256(base + seed + SYSTEM).digest()

    async def prepare(
        self, owner: bytes, instructions: list[dict], *, durable: bool = False
    ) -> tuple[dict, bytes | None]:
        addresses = [self.nonce_address(owner)]
        if self.sponsor:
            addresses.insert(0, self.nonce_address(owner, self.sponsor))
        rows = await self.accounts(addresses)
        for address, row in zip(addresses, rows):
            if (
                row is None
                or row["is_executable"]
                or row["owner"] != SYSTEM
                or len(row["data"]) != 68
            ):
                continue
            data = row["data"]
            if data[:4] != struct.pack("<I", 1) or data[4:36] != owner:
                continue
            nonce = data[36:]
            for delay in (0.25, 0.5, 1, 2):
                if nonce not in self.spent.get(address, []):
                    break
                await self.sleep(delay)
                latest = (await self.accounts([address]))[0]
                if (
                    latest is None
                    or latest["owner"] != SYSTEM
                    or len(latest["data"]) != 68
                    or latest["data"][:36] != data[:36]
                ):
                    raise TransactionError(
                        "unknown",
                        {"outcome": "not-broadcast"},
                        "Nonce account changed before signing",
                    )
                nonce = latest["data"][36:]
            if nonce in self.spent.get(address, []):
                raise TransactionError(
                    "unknown",
                    {"outcome": "not-broadcast"},
                    "Validator is serving a spent nonce",
                )
            advance = instruction(
                SYSTEM,
                [meta(address, writable=True), meta(owner, True)],
                struct.pack("<I", 9),
            )
            return compile_transaction([advance, *instructions], owner, nonce), address
        if durable:
            raise TransactionError(
                "unknown",
                {"outcome": "not-broadcast"},
                "Withdrawal requires an initialized wallet nonce account",
            )
        address, held = addresses[-1], rows[-1]
        if held and (
            held["owner"] != SYSTEM
            or len(held["data"]) not in (0, 68)
            or len(held["data"]) == 68
            and held["data"][:4] != bytes(4)
        ):
            raise TransactionError(
                "unknown",
                {"outcome": "not-broadcast"},
                "Wallet nonce address belongs to another account",
            )
        lamports = held["lamports"] if held else 0
        allocated = held is not None and len(held["data"]) == 68
        seed = struct.pack("<Q", len(NONCE_SEED)) + NONCE_SEED
        leading = []

        def system(tag, accounts, data=b""):
            return instruction(SYSTEM, accounts, struct.pack("<I", tag) + data)

        if not lamports and not allocated:
            leading.append(
                system(
                    5,
                    [meta(owner, True, True), meta(address, writable=True)],
                    owner + seed + struct.pack("<QQ", 392, 68) + SYSTEM,
                )
            )
        else:
            if lamports < 392:
                leading.append(
                    system(
                        3,
                        [meta(owner, True, True), meta(address, writable=True)],
                        struct.pack("<Q", 392 - lamports),
                    )
                )
            if not allocated:
                leading.append(
                    system(
                        6,
                        [meta(address, writable=True), meta(owner, True)],
                        owner + seed + struct.pack("<Q", 68) + SYSTEM,
                    )
                )
        leading.append(system(11, [meta(address, writable=True)], owner))
        raw = await self.http.rpc(self.rpc, "get_best_block_hash", [])
        try:
            blockhash = bytes.fromhex(raw) if isinstance(raw, str) else bytes(raw)
        except (ValueError, TypeError):
            raise malformed("get_best_block_hash") from None
        return compile_transaction([*leading, *instructions], owner, blockhash), None

    async def run(
        self,
        owner: bytes,
        instructions: list[dict],
        signer,
        *,
        durable: bool = False,
        submit=None,
        on_phase=None,
    ) -> str:
        transaction, nonce_address = await self.prepare(
            owner, instructions, durable=durable
        )

        async def phase(name, **fields):
            try:
                await invoke(on_phase, {"phase": name, **fields})
            except asyncio.CancelledError:
                if name != "confirmed":
                    raise
            except Exception:
                pass

        await phase("awaiting_wallet", status="Requesting signature...")
        try:
            challenge = signing_challenge(transaction["message"])
            raw = (
                await invoke(signer.sign_digest, challenge.encode("ascii").hex())
                if hasattr(signer, "sign_digest")
                else await invoke(signer, challenge)
            )
            if not raw:
                raise ValueError("User rejected signing")
            signature = extract_signature(raw)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            raise transaction_failure(error, outcome="not-broadcast") from error
        required = transaction["message"]["header"]["num_required_signatures"]
        slot = transaction["message"]["account_keys"][:required].index(owner)
        if slot != 0:
            raise TransactionError(
                "unknown", {"outcome": "not-broadcast"}, "Fee payer is not the owner"
            )
        transaction["signatures"] = [signature]
        if submit is None and required != 1:
            raise TransactionError(
                "unknown",
                {"outcome": "not-broadcast"},
                "Transaction has unsigned required signers",
            )
        await phase("submitting", status="Submitting transaction...")
        if nonce_address:
            seen = self.spent.setdefault(nonce_address, [])
            seen.append(transaction["message"]["recent_blockhash"])
            del seen[:-8]
        try:
            txid = (
                await submit(transaction)
                if submit
                else await self.http.rpc(
                    self.rpc, "send_transaction", wire_transaction(transaction)
                )
            )
        except asyncio.CancelledError as error:
            raise TransactionError(
                "unknown",
                {"outcome": "unknown"},
                "Submission was cancelled; read account state before retrying",
            ) from error
        except Exception as error:
            if isinstance(error, TransactionError):
                if error.detail.get("outcome") == "not-broadcast" and nonce_address:
                    spent = self.spent.get(nonce_address, [])
                    nonce = transaction["message"]["recent_blockhash"]
                    if nonce in spent:
                        spent.remove(nonce)
                raise
            known = (
                isinstance(error, RpcError)
                and type(error.code) is int
                and error.code != -32001
                and "transaction already exists in pool" not in str(error)
            )
            if known and nonce_address:
                spent = self.spent.get(nonce_address, [])
                nonce = transaction["message"]["recent_blockhash"]
                if nonce in spent:
                    spent.remove(nonce)
            raise transaction_failure(
                error, outcome="not-broadcast" if known else "unknown"
            ) from error
        if not isinstance(txid, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", txid):
            raise TransactionError(
                "unknown",
                {"outcome": "unknown"},
                "Submission returned no transaction id",
            )
        try:
            await phase("submitted", txid=txid)
            await self.confirm(
                txid,
                transaction,
                nonce_address,
                on_delayed=(lambda: phase("delayed", txid=txid)) if on_phase else None,
            )
        except asyncio.CancelledError as error:
            raise TransactionError(
                "unknown",
                {"txid": txid, "outcome": "unknown"},
                "Confirmation cancelled; read account state before retrying",
            ) from error
        except TransactionError as error:
            error.detail.setdefault("txid", txid)
            raise
        except Exception as error:
            raise transaction_failure(error, txid=txid, outcome="unknown") from error
        await phase("confirmed", txid=txid)
        return txid

    def _failed(self, txid, result):
        status = result.get("status")
        status = status if isinstance(status, dict) else {}
        reason = status.get("message")
        if not isinstance(reason, str) or not reason:
            reason = "Transaction failed on chain"
        raw_logs = result.get("logs")
        logs = (
            [line for line in raw_logs if isinstance(line, str)]
            if isinstance(raw_logs, list)
            else []
        )
        decoded = decode_program_error(
            result, self.program_errors, self.verbose_program_errors
        )
        raise transaction_failure(
            ValueError(reason), txid=txid, logs=logs, program_error=decoded
        )

    async def _past_validity(self, txid, transaction, nonce_address, anchor):
        try:
            nonce = transaction["message"]["recent_blockhash"]
            if nonce_address is not None:
                held = (await self.accounts([nonce_address]))[0]
                if (
                    held is not None
                    and held["owner"] == SYSTEM
                    and not held["is_executable"]
                    and len(held["data"]) == 68
                    and held["data"][:4] == struct.pack("<I", 1)
                    and held["data"][36:] == nonce
                ):
                    return False
            else:
                if not anchor:
                    block = await self.http.request(
                        "GET", self.rest.rstrip("/") + "/blocks/" + nonce.hex()
                    )
                    height = block.get("height") if isinstance(block, dict) else None
                    if type(height) is not int or height < 0:
                        return False
                    anchor.append(height)
                tip = await self.http.rpc(self.node, "get_block_count", None)
                if type(tip) is not int or tip <= anchor[0] + 160:
                    return False
            try:
                await self.http.rpc(self.node, "get_processed_transaction", txid)
            except RpcError as error:
                return error.code == 404
        except ReadError:
            pass
        return False

    async def confirm(
        self, txid: str, transaction=None, nonce_address=None, *, on_delayed=None
    ):
        started = time.monotonic()
        elapsed = 0.0
        attempt = past_window = 0
        next_expiry = 20.0
        anchor = []
        delayed = False
        last_error = None
        while True:
            if elapsed >= self.confirmation_timeout:
                if (
                    transaction is None
                    or on_delayed is None
                    or elapsed >= self.confirmation_timeout + 1800
                ):
                    break
                if not delayed:
                    delayed = True
                    await invoke(on_delayed)
            interval = 30 if delayed else 2
            await self.sleep(interval)
            elapsed = max(time.monotonic() - started, elapsed + interval)
            attempt += 1
            no_record = False
            try:
                result = await self.http.rpc(
                    self.rpc, "get_processed_transaction", txid
                )
                last_error = None
                no_record = result is None
            except ReadError as error:
                if isinstance(error, RpcError) and error.code in (404, -32602):
                    last_error, result, no_record = None, None, True
                else:
                    last_error = error
                    continue
            if not no_record:
                status = result.get("status") if isinstance(result, dict) else None
                status_type = status.get("type") if isinstance(status, dict) else None
                status_type = (
                    status_type.lower() if isinstance(status_type, str) else ""
                )
                if status_type == "processed":
                    return
                if status_type == "failed":
                    self._failed(txid, result)
                past_window = 0
                continue
            if transaction and transaction["signatures"] and attempt >= 3:
                signature = bytes(transaction["signatures"][0]).hex()
                try:
                    record = await self.http.request(
                        "GET", self.rest.rstrip("/") + "/transactions/" + signature
                    )
                except ReadError:
                    record = None
                if isinstance(record, dict) and "status" in record:
                    status = record["status"]
                    text = (
                        status if isinstance(status, str) else json.dumps(status)
                    ).lower()
                    if "fail" in text or "rolled" in text:
                        reason = (
                            status.get("Failed") if isinstance(status, dict) else None
                        )
                        self._failed(
                            txid,
                            {
                                **record,
                                "runtime_transaction": transaction,
                                "status": {"message": reason, "type": "failed"},
                            },
                        )
                    if isinstance(status, str) and text == "processed":
                        return
                    past_window = 0
                    continue
            if transaction is not None and elapsed >= next_expiry:
                next_expiry = elapsed + 20
                past_window = (
                    past_window + 1
                    if await self._past_validity(
                        txid, transaction, nonce_address, anchor
                    )
                    else 0
                )
                if past_window >= 2:
                    raise TransactionError(
                        "expired",
                        {"txid": txid},
                        "Transaction expired before confirmation with no chain record",
                    )
        raise TransactionError(
            "confirm-timeout",
            {"txid": txid, "outcome": "unknown"},
            "Confirmation timed out; do not resubmit without reading account state",
        ) from last_error
