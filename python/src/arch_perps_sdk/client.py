from __future__ import annotations

import asyncio
import copy
import json
import struct
import time
from collections.abc import AsyncIterator, Callable, Mapping
from typing import Any
from urllib.parse import urlencode

import httpx
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidHandshake

from . import math as pm
from .chain import (
    Chain,
    SYSTEM,
    TOKEN,
    ata,
    create_ata,
    instruction,
    key,
    meta,
    pda,
    wire_transaction,
)
from .crypto import Agent, create_agent, integer
from .defaults import MAINNET, TESTNET
from .errors import ReadError, TransactionError, invalid, malformed, refusal
from .models import (
    agent_authorized,
    choice,
    flag,
    market as market_model,
    milliseconds,
    n,
    number,
    row,
    rows,
    timestamp,
    trading_account,
    fill as fill_model,
)
from .transport import Transport


class PerpsSdk:
    def __init__(
        self,
        *,
        validator_rpc: str,
        indexer_rpc: str,
        indexer_rest: str,
        network_id: str = "mainnet",
        perps_url: str | None = None,
        stream_url: str | None = None,
        registry: Mapping | None = None,
        http_client: httpx.AsyncClient | None = None,
        headers: Mapping | Callable | None = None,
        clock: Callable[[], float] | None = None,
        sleep=asyncio.sleep,
        websocket_connect=connect,
        confirmation_timeout: float = 600,
        verbose_program_errors: bool = False,
    ):
        if network_id not in ("mainnet", "testnet"):
            raise invalid("network_id", "must be mainnet or testnet")
        self.registry = copy.deepcopy(
            dict(registry)
            if registry is not None
            else MAINNET if network_id == "mainnet" else TESTNET
        )
        if self.registry.get("network_id") != network_id:
            raise invalid("registry", "belongs to another network")
        self._program = key(self.registry["program_id"], "program_id")
        self._exchange = key(self.registry["exchange"], "exchange")
        self._mint = key(self.registry["mint"], "mint")
        self._asset = {
            "symbol": self.registry["collateral_symbol"],
            "decimals": self.registry["decimals"],
        }
        self.clock = clock or (lambda: time.time() * 1000)
        self.sleep, self.websocket_connect = sleep, websocket_connect
        self.perps_url = perps_url.rstrip("/") if perps_url else None
        self.stream_url = stream_url
        self._client = http_client or httpx.AsyncClient()
        self._owns_client = http_client is None
        self._http = Transport(self._client, headers)
        sponsor = self.registry.get("nonce_sponsor")
        self._chain = Chain(
            Transport(self._client),
            validator_rpc,
            indexer_rpc,
            indexer_rest,
            key(sponsor) if sponsor else None,
            clock=self.clock,
            sleep=sleep,
            confirmation_timeout=confirmation_timeout,
            program_id=self._program.hex(),
            verbose_program_errors=verbose_program_errors,
        )
        self._sequence = 0
        self._last_nonce = 0
        self._market_rows: dict[int, tuple[dict, dict]] = {}
        self._markets_at = float("-inf")
        self._markets_task: asyncio.Task | None = None
        self._sockets = set()

    @property
    def perps(self):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.aclose()

    async def aclose(self):
        if self._markets_task is not None and not self._markets_task.done():
            self._markets_task.cancel()
            await asyncio.gather(self._markets_task, return_exceptions=True)
        for socket in list(self._sockets):
            await socket.close()
        if self._owns_client:
            await self._client.aclose()

    @staticmethod
    def create_agent() -> Agent:
        return create_agent()

    def _nonce(self) -> int:
        self._last_nonce = max(self._last_nonce + 1, int(self.clock()) * 1000)
        return integer(self._last_nonce, "nonce")

    def _owner(self, address: str) -> str:
        return key(address).hex()

    def _agent(self, agent: Agent) -> Agent:
        if not isinstance(agent, Agent):
            raise invalid(
                "agent", "must be an Agent; restore one with Agent(secret_key)"
            )
        return agent

    async def _request(self, route: str, body=None, *, timeout: float = 10):
        if self.perps_url is None:
            raise ReadError(
                "unavailable",
                {"reason": "not-configured"},
                "No perps upstream configured",
            )
        return await self._http.request(
            "GET" if body is None else "POST",
            self.perps_url + route,
            body,
            timeout=timeout,
        )

    async def _load_markets(self):
        values = rows(await self._request("/v1/markets"), 65535)
        found = {}
        for wire in values:
            public = market_model(wire, self._asset, int(self.clock()))
            if public["id"] in found or not 0 <= public["id"] < 65535:
                raise malformed("market", "is duplicated or out of range")
            found[public["id"]] = (copy.deepcopy(wire), public)
        self._market_rows, self._markets_at = found, self.clock()
        return found

    async def _markets(self, *, fresh: bool = False, press: bool = False):
        age = 3000 if press else 500
        if not fresh and self.clock() - self._markets_at < age:
            return self._market_rows
        if self._markets_task is None or self._markets_task.done() or fresh:
            self._markets_task = asyncio.create_task(self._load_markets())
        return await asyncio.shield(self._markets_task)

    async def markets(self) -> list[dict]:
        return copy.deepcopy([m for _, m in (await self._markets()).values()])

    async def day_volume(self) -> dict:
        markets = await self.markets()
        counted = [m for m in markets if m["volume24h"] is not None]
        total = sum((pm.ratio(m["volume24h"]) for m in counted), pm.Fraction())
        traded = sorted(
            (m for m in counted if pm.ratio(m["volume24h"]) > 0),
            key=lambda m: (-pm.ratio(m["volume24h"]), m["id"]),
        )
        return {
            "collateral": dict(self._asset),
            "total": (
                None if not counted else pm.decimal(total, self._asset["decimals"])
            ),
            "markets": [
                {"id": m["id"], "symbol": m["symbol"], "volume": m["volume24h"]}
                for m in traded
            ],
            "uncounted": len(markets) - len(counted),
            "observed_at": timestamp(int(self.clock())),
        }

    def funding_seconds_left(self) -> int:
        return pm.funding_seconds_left(self.clock())

    async def candles(
        self,
        market: int,
        interval: str,
        *,
        limit: int | None = None,
        before: str | None = None,
    ) -> list[dict]:
        integer(market, "market", maximum=65534)
        if interval not in ("1m", "5m", "15m", "1h", "4h", "1d"):
            raise invalid("interval", "is unsupported")
        params = {"market": market, "interval": interval}
        if limit is not None:
            params["limit"] = integer(limit, "limit", minimum=1, maximum=1000)
        if before is not None:
            try:
                params["before"] = milliseconds(before)
            except ValueError:
                raise invalid("before", "must be an ISO timestamp") from None
        markets, values = await asyncio.gather(
            self._markets(), self._request("/v1/candles?" + urlencode(params))
        )
        _, m = self._market(markets, market)
        u = pm.units_of_market(m)
        return [
            {
                "time": timestamp(n(c, "t")),
                "open": pm.price_of_atoms(n(c, "o"), u),
                "high": pm.price_of_atoms(n(c, "h"), u),
                "low": pm.price_of_atoms(n(c, "l"), u),
                "close": pm.price_of_atoms(n(c, "c"), u),
                "volume": (
                    None if c.get("v") is None else pm.money_of_atoms(n(c, "v"), u)
                ),
            }
            for c in rows(values, 1000)
        ]

    async def day_change(self, market: int) -> dict | None:
        markets, candles = await asyncio.gather(
            self.markets(), self.candles(market, "15m", limit=98)
        )
        m = next((m for m in markets if m["id"] == market), None)
        if m is None:
            raise invalid("market", "is unlisted")
        mark = milliseconds(m["mark_at"])
        at = mark - mark % 900_000 - 86_400_000
        anchor = next((c for c in candles if milliseconds(c["time"]) == at), None)
        if (
            anchor is None
            or pm.ratio(anchor["close"]) <= 0
            or pm.ratio(m["index_price"]) <= 0
            or self.clock() - mark > 900_000
        ):
            return None
        change = pm.ratio(m["index_price"]) - pm.ratio(anchor["close"])
        return {
            "from": anchor["time"],
            "price": anchor["close"],
            "move": pm.decimal(change, self._asset["decimals"]),
            "percent": pm.decimal(change * 100 / pm.ratio(anchor["close"]), 2),
        }

    async def funding_history(
        self, market: int, *, limit: int | None = None
    ) -> list[dict]:
        integer(market, "market", maximum=65534)
        params = {"market": market}
        if limit is not None:
            params["limit"] = integer(limit, "limit", minimum=1, maximum=8640)
        return [
            {
                "time": timestamp(n(v, "t")),
                "percent_per_hour": pm.scaled(n(v, "r", True), 4),
                "percent_per8_hours": pm.scaled(n(v, "r", True) * 8, 4),
                "percent_per_year": pm.scaled(n(v, "r", True) * 8760, 4),
            }
            for v in rows(await self._request("/v1/funding?" + urlencode(params)), 8640)
        ]

    async def market_trades(
        self, market: int, *, limit: int | None = None
    ) -> list[dict]:
        integer(market, "market", maximum=65534)
        params = {"market": market}
        if limit is not None:
            params["limit"] = integer(limit, "limit", minimum=1, maximum=200)
        tape = row(await self._request("/v1/trades?" + urlencode(params)))
        u = pm.market_units(n(tape, "lots_per_unit"), self._asset["decimals"])
        if u is None:
            raise malformed("lots_per_unit")
        result = []
        for value in rows(tape.get("trades"), 200):
            if n(value, "market") != market:
                raise malformed("market", "does not match the request")
            lots, price = n(value, "lots"), n(value, "price")
            result.append(
                {
                    "id": str(n(value, "id")),
                    "time": timestamp(n(value, "time_ms")),
                    "side": choice(value.get("side"), ("buy", "sell"), "side"),
                    "size": pm.size_of_lots(lots, u),
                    "price": pm.price_of_atoms(price, u),
                    "notional": pm.money_of_atoms(lots * price, u),
                    "age_ms": max(0, int(self.clock()) - n(value, "time_ms")),
                }
            )
        return result

    def _market(self, markets: Mapping, market: int) -> tuple[dict, dict]:
        integer(market, "market", maximum=65534)
        if market not in markets:
            raise invalid("market", "is unlisted")
        return markets[market]

    def _decode_account(self, value, owner: bytes):
        if value is None:
            return None
        data = value["data"]
        if (
            value["owner"] != self._program
            or len(data) != 176
            or data[:8] != b"PXACCNT1"
            or data[8:40] != self._exchange
            or data[40:72] != owner
        ):
            raise malformed(
                "account", "does not match the perps layout, owner and exchange"
            )
        return {
            "agent": data[72:104],
            "balance": struct.unpack_from("<Q", data, 104)[0],
            "withdraw_seq": struct.unpack_from("<Q", data, 120)[0],
            "pending_withdraw": struct.unpack_from("<Q", data, 128)[0],
            "pending_ready_at": struct.unpack_from("<q", data, 136)[0],
            "expires_at": struct.unpack_from("<q", data, 144)[0],
        }

    async def _owner_state(self, address: str):
        owner = key(address)
        account = pda([b"account", self._exchange, owner], self._program)[0]
        token = ata(owner, self._mint)
        held, token_info = await self._chain.accounts([account, token])
        state = self._decode_account(held, owner)
        balance = 0
        if token_info is not None and token_info["owner"] == TOKEN:
            data = token_info["data"]
            if len(data) < 165 or data[:32] != self._mint:
                raise malformed("token_account", "has a wrong mint or layout")
            balance = struct.unpack_from("<Q", data, 64)[0]
        return {
            "owner": owner,
            "address": account,
            "account": state,
            "token": token,
            "token_exists": token_info is not None,
            "wallet_atoms": balance,
        }

    def _account_model(self, state):
        account = state["account"]
        now = int(self.clock() / 1000)
        decimals = self._asset["decimals"]
        agent = (
            None
            if account is None or not any(account["agent"])
            else {
                "public_key": account["agent"].hex(),
                "expires_at": timestamp(account["expires_at"] * 1000),
                "expired": account["expires_at"] <= now,
            }
        )
        pending = (
            None
            if account is None or not account["pending_withdraw"]
            else {
                "amount": pm.scaled(account["pending_withdraw"], decimals),
                "ready_at": timestamp(account["pending_ready_at"] * 1000),
                "ready": account["pending_ready_at"] <= now,
            }
        )
        return {
            "owner": state["owner"].hex(),
            "address": state["address"].hex(),
            "exists": account is not None,
            "balance": pm.scaled(account["balance"] if account else 0, decimals),
            "agent": agent,
            "pending_exit": pending,
        }

    async def account(self, address: str) -> dict:
        return self._account_model(await self._owner_state(address))

    async def agents(self, address: str) -> dict:
        owner = self._owner(address)
        raw = row(await self._request("/v1/agents?" + urlencode({"account": owner})))
        if raw.get("account") != owner:
            raise malformed("account", "does not match the requested owner")

        def text_integer(value, field, signed=False):
            import re

            pattern = r"(?:0|-?[1-9]\d*)" if signed else r"(?:0|[1-9]\d*)"
            if (
                not isinstance(value, str)
                or len(value) > 20
                or not re.fullmatch(pattern, value)
            ):
                raise malformed(field)
            parsed = int(value)
            if (
                not -(2**63 if signed else 0)
                <= parsed
                <= (2**63 - 1 if signed else 2**64 - 1)
            ):
                raise malformed(field)
            return parsed

        checked = text_integer(raw.get("checked_at_ms"), "checked_at_ms")
        ready, legacy_seen = flag(raw, "ready"), flag(raw, "legacy_observed")
        registry = choice(
            raw.get("registry"), ("unobserved", "absent", "present"), "registry"
        )
        conflict = (
            None
            if raw.get("conflict_height") is None
            else text_integer(raw["conflict_height"], "conflict_height")
        )
        observation = raw.get("observation")
        if observation is not None:
            observation = row(observation)
            before = text_integer(observation.get("before"), "before")
            after = text_integer(observation.get("after"), "after")
            at = text_integer(observation.get("at_ms"), "at_ms")
            if before > after or at > checked:
                raise malformed("observation")
            observation = {
                "from_height": str(before),
                "through_height": str(after),
                "observed_at": timestamp(at),
            }
        if (
            (observation is None) != (registry == "unobserved")
            or ready
            and (
                observation is None
                or not legacy_seen
                or registry == "unobserved"
                or conflict is not None
            )
        ):
            raise malformed("ready", "contradicts the adoption state")
        grants = []
        seen = set()
        legacy_count = additional_count = 0
        for value in rows(raw.get("agents"), 9, "agents"):
            public_key = value.get("public_key")
            if (
                not isinstance(public_key, str)
                or key(public_key).hex() != public_key
                or public_key in seen
            ):
                raise malformed("public_key")
            seen.add(public_key)
            sources = {}
            for name in ("legacy", "additional"):
                grant = value.get(name)
                if grant is None:
                    sources[name] = None
                    continue
                expiry = text_integer(grant.get("expires_at"), "expires_at", True)
                expired = flag(grant, "expired")
                if expired != (expiry * 1000 <= checked):
                    raise malformed("expired")
                sources[name] = {
                    "expires_at": timestamp(expiry * 1000),
                    "expired": expired,
                }
            legacy_count += sources["legacy"] is not None
            additional_count += sources["additional"] is not None
            if legacy_count > 1 or additional_count > 8 or not any(sources.values()):
                raise malformed("agents")
            if (
                sources["legacy"] is not None
                and not legacy_seen
                or sources["additional"] is not None
                and registry != "present"
            ):
                raise malformed("agents")
            authorized = flag(value, "authorized")
            live = (
                sources["legacy"] is not None
                and not sources["legacy"]["expired"]
                or ready
                and sources["additional"] is not None
                and not sources["additional"]["expired"]
            )
            if (
                authorized
                and public_key != owner
                and (conflict is not None or not live)
            ):
                raise malformed("authorized")
            grants.append(
                {"public_key": public_key, **sources, "authorized": authorized}
            )
        return {
            "owner": owner,
            "agents": grants,
            "observation": observation,
            "checked_at": timestamp(checked),
            "ready": ready,
            "legacy_observed": legacy_seen,
            "registry": registry,
            "conflict_height": None if conflict is None else str(conflict),
        }

    async def portfolio(self, address: str, agent: Agent | None = None) -> dict:
        owner = self._owner(address)
        markets, wire, state = await asyncio.gather(
            self._markets(),
            self._request("/v1/account?" + urlencode({"account": owner})),
            self._owner_state(address),
            return_exceptions=True,
        )
        if isinstance(markets, BaseException):
            raise markets
        if isinstance(state, BaseException):
            if (
                isinstance(state, ReadError)
                and state.kind
                not in ("aborted", "malformed-response", "invalid-argument")
                and not isinstance(wire, BaseException)
            ):
                return {
                    "account": None,
                    "agent_authorized": None,
                    "trading": trading_account(wire, markets, self._asset),
                }
            raise state
        account = self._account_model(state)
        authorized = False
        if agent is not None and account["exists"]:
            public = self._agent(agent).public_key
            authorized = agent_authorized(account, public)
            if not authorized:
                registry_address, bump = pda(
                    [b"agents", self._exchange, key(address)], self._program
                )
                try:
                    held = (await self._chain.accounts([registry_address]))[0]
                    if held is not None and not (
                        held["owner"] == SYSTEM
                        and not held["data"]
                        and not held["is_executable"]
                    ):
                        data = held["data"]
                        if (
                            held["owner"] != self._program
                            or held["is_executable"]
                            or len(data) != 400
                            or data[:8] != b"PXAGENT1"
                            or data[8:40] != self._exchange
                            or data[40:72] != key(address)
                            or data[72] != bump
                            or data[73] != 1
                        ):
                            raise malformed("agent_registry")
                        authorized = any(
                            data[80 + i * 40 : 112 + i * 40].hex() == public
                            and struct.unpack_from("<q", data, 112 + i * 40)[0]
                            > int(self.clock() / 1000)
                            for i in range(8)
                        )
                except ReadError as error:
                    if error.kind in (
                        "malformed-response",
                        "invalid-argument",
                        "aborted",
                    ):
                        raise
                    authorized = None
        if (
            isinstance(wire, ReadError)
            and wire.detail.get("server_code") == "unknown_account"
        ):
            return {
                "account": account,
                "agent_authorized": authorized,
                "trading": None,
                **(
                    {"full": True}
                    if wire.detail.get("server_diagnostic") == "accounts_full"
                    else {}
                ),
            }
        if isinstance(wire, BaseException):
            raise wire
        return {
            "account": account,
            "agent_authorized": authorized,
            "trading": trading_account(wire, markets, self._asset),
        }

    async def fills(self, address: str) -> list[dict]:
        markets, values = await asyncio.gather(
            self._markets(),
            self._request("/v1/fills?" + urlencode({"account": self._owner(address)})),
        )
        return [fill_model(value, markets) for value in rows(values, 200)]

    async def order_history(self, address: str) -> list[dict]:
        markets, values = await asyncio.gather(
            self._markets(),
            self._request(
                "/v1/orders/history?" + urlencode({"account": self._owner(address)})
            ),
        )
        result = []
        for value in rows(values, 200):
            _, m = self._market(markets, n(value, "market"))
            u = pm.units_of_market(m)
            kind = row(value.get("kind"), "kind")
            kind_type = choice(
                kind.get("type"), ("market", "limit", "rfq", "trigger"), "type"
            )
            filled = n(value, "filled")
            total = value.get("value")
            if not isinstance(total, str) or not total.lstrip("-").isdigit():
                raise malformed("value")
            result.append(
                {
                    "id": None if value.get("id") is None else str(n(value, "id")),
                    "market": m["id"],
                    "symbol": m["symbol"],
                    "side": choice(value.get("side"), ("buy", "sell"), "side"),
                    "type": "stop" if kind_type == "trigger" else kind_type,
                    "size": pm.size_of_lots(n(value, "lots"), u),
                    "filled_size": pm.size_of_lots(filled, u),
                    "average_price": (
                        None
                        if not filled or value.get("value_missing", False)
                        else pm.scaled(
                            pm.div_round(
                                int(total) * u.lots_per_unit, filled, "half-up"
                            ),
                            u.decimals,
                        )
                    ),
                    "limit_price": (
                        None
                        if not n(value, "limit_price")
                        else pm.price_of_atoms(n(value, "limit_price"), u)
                    ),
                    "trigger_price": (
                        pm.price_of_atoms(n(kind, "trigger_price"), u)
                        if kind_type == "trigger"
                        else None
                    ),
                    "trigger_direction": (
                        ("above" if flag(kind, "above") else "below")
                        if kind_type == "trigger"
                        else None
                    ),
                    "reduce_only": flag(value, "reduce_only"),
                    "placed_at": timestamp(n(value, "placed_at_ms")),
                    "closed_at": (
                        None
                        if value.get("closed_at_ms") is None
                        else timestamp(n(value, "closed_at_ms"))
                    ),
                    "state": str(value.get("state")).replace("_", "-"),
                }
            )
        return result

    async def funding_payments(self, address: str) -> list[dict]:
        values = rows(
            await self._request(
                "/v1/funding/payments?" + urlencode({"account": self._owner(address)})
            ),
            720,
        )
        result = []
        for value in values:
            u = pm.market_units(n(value, "lots_per_unit"), self._asset["decimals"])
            lots = n(value, "lots", True)
            if u is None or lots == 0:
                raise malformed("lots")
            result.append(
                {
                    "time": timestamp(n(value, "at_ms")),
                    "market": n(value, "market"),
                    "symbol": value["symbol"],
                    "side": "long" if lots > 0 else "short",
                    "size": pm.size_of_lots(abs(lots), u),
                    "payment": pm.money_of_atoms(n(value, "amount", True), u),
                    "rate_percent": pm.scaled(n(value, "rate_ppb", True), 7),
                }
            )
        return result

    def _instruction(
        self,
        tag: int,
        owner: bytes,
        *,
        agent: bytes | None = None,
        expires: int = 0,
        amount: int = 0,
        sequence: int = 0,
        operator: bytes | None = None,
    ):
        account = pda([b"account", self._exchange, owner], self._program)[0]
        registry = pda([b"agents", self._exchange, owner], self._program)[0]
        vault = pda([b"vault", self._exchange], self._program)[0]
        authority = pda([b"authority", self._exchange], self._program)[0]
        ro = lambda k: meta(k)
        rw = lambda k: meta(k, writable=True)
        sign = lambda k: meta(k, True)
        if tag == 2:
            accounts = [
                meta(owner, True, True),
                ro(self._exchange),
                rw(account),
                ro(SYSTEM),
            ]
            data = owner
        elif tag == 3:
            accounts = [sign(owner), ro(self._exchange), rw(account)]
            data = agent + struct.pack("<q", expires)
        elif tag == 10:
            accounts = [
                meta(owner, True, True),
                ro(self._exchange),
                ro(account),
                rw(registry),
                ro(SYSTEM),
            ]
            data = agent + struct.pack("<q", expires)
        elif tag == 11:
            accounts = [sign(owner), ro(self._exchange), rw(account), rw(registry)]
            data = agent
        elif tag == 4:
            accounts = [
                sign(owner),
                rw(self._exchange),
                rw(account),
                rw(vault),
                rw(ata(owner, self._mint)),
                ro(TOKEN),
            ]
            data = struct.pack("<Q", amount)
        elif tag == 5:
            accounts = [
                sign(owner),
                sign(operator),
                rw(self._exchange),
                rw(account),
                rw(vault),
                ro(authority),
                rw(ata(owner, self._mint)),
                ro(TOKEN),
            ]
            data = struct.pack("<QQ", amount, sequence)
        elif tag in (6, 7):
            accounts = [sign(owner), ro(self._exchange), rw(account)]
            data = struct.pack("<Q", amount) if tag == 6 else b""
        elif tag == 8:
            accounts = [
                sign(owner),
                rw(self._exchange),
                rw(account),
                rw(vault),
                ro(authority),
                rw(ata(owner, self._mint)),
                ro(TOKEN),
            ]
            data = b""
        else:
            raise invalid("instruction", "is unknown")
        return instruction(self._program, accounts, bytes([tag]) + data)

    def _agent_key(self, public_key: str) -> bytes:
        import re

        if not isinstance(public_key, str) or not re.fullmatch(
            r"[0-9a-fA-F]{64}", public_key
        ):
            raise invalid("agent_public_key", "must be 64 hex characters")
        return key(public_key, "agent_public_key")

    def _amount(self, amount: str) -> int:
        try:
            return pm.amount_atoms(amount, self._asset["decimals"])
        except (ValueError, TypeError):
            raise invalid(
                "amount",
                "must be a positive collateral amount within its precision and u64 range",
            ) from None

    async def _wallet(
        self,
        owner: bytes,
        instructions: list[dict],
        signer,
        *,
        on_phase=None,
        durable=False,
        submit=None,
    ):
        self._markets_at = float("-inf")
        txid = await self._chain.run(
            owner,
            instructions,
            signer,
            on_phase=on_phase,
            durable=durable,
            submit=submit,
        )
        self._markets_at = float("-inf")
        return {"txid": txid}

    async def register_agent(
        self,
        address: str,
        agent_public_key: str,
        signer,
        *,
        expires_at: str | None = None,
        on_phase=None,
    ) -> dict:
        owner = key(address)
        agent = self._agent_key(agent_public_key)
        now = int(self.clock() / 1000)
        if expires_at is None:
            expires = now + 30 * 86400
        else:
            try:
                expiry_ms = milliseconds(expires_at)
                import re

                if re.search(r"\.\d*[1-9]\d*", expires_at):
                    raise ValueError("Fractional expiry")
            except ValueError:
                raise invalid("expires_at", "must be an ISO timestamp") from None
            if expiry_ms % 1000:
                raise invalid("expires_at", "must have whole-second precision")
            expires = expiry_ms // 1000
            if not now < expires <= now + 30 * 86400:
                raise invalid("expires_at", "must be in the next thirty days")
        return await self._wallet(
            owner,
            [self._instruction(10, owner, agent=agent, expires=expires)],
            signer,
            on_phase=on_phase,
        )

    async def revoke_agent(
        self, address: str, agent_public_key: str, signer, *, on_phase=None
    ) -> dict:
        owner = key(address)
        agent = self._agent_key(agent_public_key)
        return await self._wallet(
            owner,
            [self._instruction(11, owner, agent=agent)],
            signer,
            on_phase=on_phase,
        )

    async def enable_trading(
        self, address: str, agent_public_key: str, signer, *, on_phase=None
    ) -> dict:
        owner = key(address)
        agent = self._agent_key(agent_public_key)
        return await self._wallet(
            owner,
            [
                self._instruction(
                    3, owner, agent=agent, expires=int(self.clock() / 1000) + 30 * 86400
                )
            ],
            signer,
            on_phase=on_phase,
        )

    async def fund_sources(self, address: str) -> dict:
        state = await self._owner_state(address)
        return {
            "asset": dict(self._asset),
            "wallet": pm.scaled(state["wallet_atoms"], self._asset["decimals"]),
        }

    def _sets_agent(self, account, agent: bytes):
        return (
            account is None
            or not any(account["agent"])
            or account["agent"] != agent
            or account["expires_at"] - int(self.clock() / 1000) <= 7 * 86400
        )

    async def preview_fund(
        self,
        address: str,
        amount: str,
        agent_public_key: str,
        *,
        source: str = "wallet",
    ) -> dict:
        owner = key(address)
        agent = self._agent_key(agent_public_key)
        atoms = self._amount(amount)
        if source != "wallet":
            raise invalid("source", "must be wallet")
        state = await self._owner_state(address)
        prepared = {
            "format": "arch-perps-fund-v1",
            "network_id": self.registry["network_id"],
            "program_id": self._program.hex(),
            "exchange": self._exchange.hex(),
            "owner": owner.hex(),
            "agent": agent.hex(),
            "amount_atoms": str(atoms),
            "source": "wallet",
        }
        return {
            "request": {
                "address": address,
                "amount": amount,
                "agent_public_key": agent_public_key,
                "source": source,
            },
            "amount": pm.scaled(atoms, self._asset["decimals"]),
            "asset": dict(self._asset),
            "balance": {
                "available": pm.scaled(state["wallet_atoms"], self._asset["decimals"]),
                "sufficient": state["wallet_atoms"] >= atoms,
            },
            "creates_account": state["account"] is None,
            "sets_agent": self._sets_agent(state["account"], agent),
            "network_fee": "0.000005",
            "prepared": prepared,
        }

    async def fund(self, prepared: Mapping, signer, *, on_phase=None) -> dict:
        prepared = copy.deepcopy(dict(prepared))
        expected = {
            "format",
            "network_id",
            "program_id",
            "exchange",
            "owner",
            "agent",
            "amount_atoms",
            "source",
        }
        if (
            set(prepared) != expected
            or prepared["format"] != "arch-perps-fund-v1"
            or prepared["network_id"] != self.registry["network_id"]
            or prepared["program_id"] != self._program.hex()
            or prepared["exchange"] != self._exchange.hex()
            or prepared["source"] != "wallet"
        ):
            raise invalid(
                "prepared", "does not belong to this deployment and wallet funding flow"
            )
        owner = key(prepared["owner"])
        agent = self._agent_key(prepared["agent"])
        raw = prepared["amount_atoms"]
        if (
            not isinstance(raw, str)
            or not raw.isdigit()
            or str(int(raw)) != raw
            or not 0 < int(raw) < 2**64
        ):
            raise invalid("prepared", "has an invalid amount")
        state = await self._owner_state(owner.hex())
        instructions = []
        created = state["account"] is None
        if created:
            instructions.append(self._instruction(2, owner))
        instructions.append(self._instruction(4, owner, amount=int(raw)))
        sets = self._sets_agent(state["account"], agent)
        if sets:
            instructions.append(
                self._instruction(
                    3, owner, agent=agent, expires=int(self.clock() / 1000) + 30 * 86400
                )
            )
        result = await self._wallet(owner, instructions, signer, on_phase=on_phase)
        return {**result, "created_account": created, "set_agent": sets}

    async def withdraw(
        self,
        address: str,
        amount: str,
        signer,
        *,
        destination: str = "wallet",
        on_phase=None,
    ) -> dict:
        owner = key(address)
        atoms = self._amount(amount)
        if destination != "wallet":
            raise invalid("destination", "must be wallet")
        info, state = await asyncio.gather(
            self._request("/v1/info"), self._owner_state(address)
        )
        if (
            info.get("exchange") != self._exchange.hex()
            or info.get("program") != self._program.hex()
            or info.get("mint") != self._mint.hex()
        ):
            raise refusal(
                "deployment-mismatch",
                "Engine serves another program, exchange or collateral",
            )
        if state["account"] is None:
            raise refusal("no-account", "Owner has no perps account")
        token_txid = None
        from .chain import invoke

        def phase(leg):
            return lambda value: invoke(on_phase, {**value, "leg": leg})

        if not state["token_exists"]:
            token_txid = (
                await self._wallet(
                    owner,
                    [create_ata(owner, self._mint)],
                    signer,
                    on_phase=phase("token-account"),
                )
            )["txid"]
        ix = self._instruction(
            5,
            owner,
            amount=atoms,
            sequence=state["account"]["withdraw_seq"],
            operator=key(info.get("operator"), "operator"),
        )

        async def submit(transaction):
            try:
                result = await self._request(
                    "/v1/withdraw",
                    {"transaction": wire_transaction(transaction)},
                    timeout=75,
                )
            except ReadError as error:
                known = 400 <= error.detail.get("status", 500) < 500 and bool(
                    error.detail.get("server_code")
                )
                raise TransactionError(
                    "unknown" if known else "confirm-timeout",
                    {
                        "outcome": "not-broadcast" if known else "unknown",
                        "server_code": error.detail.get("server_code"),
                    },
                    "Withdrawal submission failed",
                ) from error
            txid = result.get("txid") if isinstance(result, dict) else None
            if not isinstance(txid, str) or len(txid) != 64:
                raise TransactionError(
                    "unknown",
                    {"outcome": "unknown"},
                    "Withdrawal answer has no transaction id",
                )
            return txid

        result = await self._wallet(
            owner, [ix], signer, on_phase=phase("withdraw"), durable=True, submit=submit
        )
        return {**result, "token_account_txid": token_txid}

    async def request_exit(
        self, address: str, amount: str, signer, *, on_phase=None
    ) -> dict:
        owner = key(address)
        return await self._wallet(
            owner,
            [self._instruction(6, owner, amount=self._amount(amount))],
            signer,
            on_phase=on_phase,
        )

    async def cancel_exit(self, address: str, signer, *, on_phase=None) -> dict:
        owner = key(address)
        return await self._wallet(
            owner, [self._instruction(7, owner)], signer, on_phase=on_phase
        )

    async def execute_exit(self, address: str, signer, *, on_phase=None) -> dict:
        owner = key(address)
        state = await self._owner_state(address)
        instructions = []
        if self.registry["ata_create_is_idempotent"] or not state["token_exists"]:
            instructions.append(create_ata(owner, self._mint))
        instructions.append(self._instruction(8, owner))
        return await self._wallet(owner, instructions, signer, on_phase=on_phase)

    def _lots(self, public: Mapping, size: str) -> int:
        try:
            result = pm.order_size(public, size)
        except (ValueError, TypeError):
            raise invalid("size", "is not a decimal size") from None
        if not result["ok"]:
            raise invalid("size", result["reason"])
        return integer(
            pm.lots_of_size(result["size"], pm.units_of_market(public)),
            "size",
            minimum=1,
        )

    def _price(
        self, public: Mapping, field: str, value: str, rounding="half-up"
    ) -> int:
        try:
            atoms = pm.atoms_of_price(value, pm.units_of_market(public), rounding)
        except (ValueError, TypeError):
            atoms = None
        if atoms is None or not 0 < atoms <= 2**53 - 1:
            raise invalid(field, "must be a positive price on the market grid")
        return atoms

    def _signed_order(
        self,
        address: str,
        agent: Agent,
        market: int,
        terms: dict,
        *,
        resting=False,
        expires_at_ms=None,
    ) -> dict:
        order = {
            "account": self._owner(address),
            "market": market,
            **terms,
            "expires_at_ms": integer(
                (
                    expires_at_ms
                    if expires_at_ms is not None
                    else int(self.clock()) + (30 * 86400_000 if resting else 60_000)
                ),
                "expires_at_ms",
            ),
            "nonce": self._nonce(),
        }
        tag = (
            "arch-perps/order/v2"
            if order.get("slippage_margin", 0)
            else "arch-perps/order/v1"
        )
        return self._agent(agent).sign(tag, self._exchange.hex(), order)

    @staticmethod
    def _action(action: dict, stop: bool = True):
        return {"action": action, "stop_if_refused": stop}

    def _check(self, wire: Mapping, *, above=None, below=None):
        return self._action(
            {
                "market": {
                    "market": wire["market"],
                    "lots_per_unit": wire["lots_per_unit"],
                    "mark_above": above,
                    "mark_below": below,
                }
            }
        )

    async def _batch(self, actions: list[dict]) -> dict:
        if not 1 <= len(actions) <= 64:
            raise invalid("actions", "must contain 1 to 64 items")
        answer = row(await self._request("/v1/batch", {"actions": actions}))
        outcomes = rows(answer.get("outcomes"), len(actions), "outcomes")
        if len(outcomes) != len(actions):
            raise malformed("outcomes", "does not answer every submitted action")
        stopped = False
        for sent, value in zip(actions, outcomes):
            value = row(value, "outcome")
            if "skipped" in value:
                if value != {"skipped": True} or not stopped:
                    raise malformed("outcomes", "contains an invalid skip")
                continue
            if stopped:
                raise malformed("outcomes", "took an action after a stopping refusal")
            if "error" in value:
                if (
                    set(value) != {"error", "message"}
                    or not isinstance(value["error"], str)
                    or not isinstance(value["message"], str)
                ):
                    raise malformed("outcomes")
                stopped = sent["stop_if_refused"]
            elif "order" in sent["action"] or "order_with_exits" in sent["action"]:
                if set(value) != {"status", "fills", "order_id"}:
                    raise malformed("outcomes", "has an invalid order result")
                fills = rows(value["fills"], 4096, "fills")
                if value["status"] == "filled":
                    if not fills or value["order_id"] is not None:
                        raise malformed("outcomes")
                elif value["status"] == "resting":
                    if fills:
                        raise malformed("outcomes")
                    number(value["order_id"], "order_id")
                else:
                    raise malformed("outcomes")
            elif value:
                raise malformed("outcomes", "has data on a check or cancel")
        return answer

    def _refused(self, outcome: dict):
        if outcome.get("skipped"):
            return refusal("not-sent", "A previous batch action was refused")
        if "error" in outcome:
            return refusal(outcome["error"], outcome["message"])
        return None

    async def _checked(self, ids: list[int], build, *, fresh=False):
        markets = await self._markets(press=not fresh, fresh=fresh)
        if any(self._market(markets, i)[1]["split"] is not None for i in ids):
            markets = await self._markets(fresh=True)
        for attempt in range(2):
            actions, context, checks = build(markets)
            answer = await self._batch(actions)
            error = next(
                (
                    error
                    for outcome in answer["outcomes"][:checks]
                    if (error := self._refused(outcome)) is not None
                ),
                None,
            )
            if error is None:
                return answer, context, markets
            if attempt or error.detail.get("server_code") != "market_changed":
                raise error
            markets = await self._markets(fresh=True)
        raise AssertionError("Unreachable")

    def _answered(self, answer: Mapping, markets):
        value = answer.get("account")
        if value is None:
            return {}
        try:
            return {"trading": trading_account(value, markets, self._asset)}
        except (ReadError, KeyError, TypeError, ValueError):
            return {}

    def _outcome(self, outcome: dict, public: Mapping, markets) -> dict:
        error = self._refused(outcome)
        if error is not None:
            raise error
        if outcome.get("status") == "resting":
            return {
                "status": "resting",
                "order_id": str(n(outcome, "order_id")),
                **self._answered(outcome, markets),
            }
        if outcome.get("status") != "filled":
            raise malformed("outcome")
        fills = [
            fill_model(value, markets)
            for value in rows(outcome.get("fills"), 4096, "fills")
        ]
        if not fills:
            raise malformed("fills", "is empty for a filled order")
        total = sum(pm.ratio(value["size"]) for value in fills)
        average = (
            sum(pm.ratio(value["size"]) * pm.ratio(value["price"]) for value in fills)
            / total
        )
        return {
            "status": "filled",
            "size": pm.decimal(total, pm.units_of_market(public).size_decimals),
            "price": pm.decimal(average, self._asset["decimals"]),
            "fills": fills,
            **self._answered(outcome, markets),
        }

    def _margin(self, wire, public, side, lots, price, margin, reduce_only, bounded):
        if margin is None:
            return {"isolated_margin": 0}
        margin = dict(margin)
        if margin.get("mode") == "cross":
            return {"isolated_margin": 0}
        if margin.get("mode") != "isolated":
            raise invalid("margin", "must be cross or isolated")
        result = pm.isolated_margin_atoms(
            side,
            lots,
            price,
            wire["mark_price"],
            margin.get("leverage"),
            wire["initial_margin_ppm"],
        )
        if not result["ok"]:
            raise invalid("margin", result["reason"])
        if reduce_only:
            return {"isolated_margin": 0}
        integer(result["atoms"], "margin", minimum=1)
        return {
            "isolated_margin": result["atoms"],
            **(
                {"slippage_margin": result["slippage_atoms"]}
                if bounded and result["slippage_atoms"]
                else {}
            ),
        }

    async def place_order(
        self,
        address: str,
        market: int,
        side: str,
        size: str,
        agent: Agent,
        *,
        type: str = "market",
        limit_price: str | None = None,
        trigger_price: str | None = None,
        quote_id: str | None = None,
        reduce_only: bool = False,
        margin: Mapping | None = None,
        take_profit_price: str | None = None,
        stop_loss_price: str | None = None,
    ) -> dict:
        self._owner(address)
        self._agent(agent)
        integer(market, "market", maximum=65534)
        if side not in ("buy", "sell"):
            raise invalid("side", "must be buy or sell")
        if type not in ("market", "limit", "stop"):
            raise invalid("type", "must be market, limit or stop")
        if quote_id is not None and type != "market":
            raise invalid("quote_id", "is only for market orders")
        margin = copy.deepcopy(margin)
        rising = None

        def build(markets):
            nonlocal rising
            wire, public = self._market(markets, market)
            lots = self._lots(public, size)
            limit = (
                0
                if limit_price is None
                else self._price(
                    public,
                    "limit_price",
                    limit_price,
                    "floor" if side == "buy" else "ceil",
                )
            )
            check = self._check(wire)
            if type == "limit":
                if limit_price is None:
                    raise invalid("limit_price", "is required for a limit order")
                kind = {"type": "limit"}
                unbounded = limit
            elif type == "stop":
                trigger = self._price(public, "trigger_price", trigger_price)
                if rising is None:
                    rising = trigger >= wire["mark_price"]
                if (
                    wire["mark_price"] > trigger
                    if rising
                    else wire["mark_price"] <= trigger
                ):
                    raise invalid("trigger_price", "has already been reached")
                kind = {"type": "trigger", "trigger_price": trigger, "above": rising}
                unbounded = trigger
                check = (
                    self._check(wire, below=trigger)
                    if rising
                    else self._check(wire, above=trigger)
                )
            else:
                kind = (
                    {"type": "market"}
                    if quote_id is None
                    else {"type": "rfq", "rfq_id": self._quote_id(quote_id)}
                )
                tier = next(
                    (level for level in wire["levels"] if level["max_lots"] >= lots),
                    None,
                )
                unbounded = (
                    wire["mark_price"]
                    if tier is None
                    else tier["ask" if side == "buy" else "bid"]
                )
            terms = {
                "side": side,
                "lots": lots,
                "kind": kind,
                "limit_price": limit,
                "reduce_only": bool(reduce_only),
                **self._margin(
                    wire,
                    public,
                    side,
                    lots,
                    limit or unbounded,
                    margin,
                    reduce_only,
                    bool(limit),
                ),
            }
            signed = self._signed_order(
                address, agent, market, terms, resting=type != "market"
            )
            if take_profit_price is not None or stop_loss_price is not None:
                if reduce_only or type == "market":
                    raise invalid(
                        "exits",
                        "require a non-reduce-only limit or stop order; use trade for a market order",
                    )
                triggers = self._triggers(
                    public,
                    "long" if side == "buy" else "short",
                    take_profit_price,
                    stop_loss_price,
                    limit or unbounded,
                )
                payload = {
                    "order": {
                        k: v
                        for k, v in signed.items()
                        if k not in ("signer", "signature")
                    },
                    "take_profit": triggers[0] or 0,
                    "stop_loss": triggers[1] or 0,
                }
                tag = (
                    "arch-perps/order-with-exits/v2"
                    if terms.get("slippage_margin")
                    else "arch-perps/order-with-exits/v1"
                )
                action = {
                    "order_with_exits": agent.sign(tag, self._exchange.hex(), payload)
                }
            else:
                action = {"order": signed}
            return [check, self._action(action)], public, 1

        answer, public, markets = await self._checked(
            [market],
            build,
            fresh=margin is not None
            and margin.get("mode") == "isolated"
            and not reduce_only,
        )
        return {
            **self._outcome(answer["outcomes"][1], public, markets),
            **self._answered(answer, markets),
        }

    def _quote_id(self, value: str) -> int:
        if (
            not isinstance(value, str)
            or not value.isdigit()
            or str(int(value)) != value
        ):
            raise invalid("quote_id", "must be canonical integer text")
        return integer(int(value), "quote_id")

    async def _quote(self, address, market, size, agent, *, expected_lot_size=None):
        markets = await self._markets(press=True, fresh=expected_lot_size is not None)
        wire, public = self._market(markets, market)
        if public["split"] is not None:
            markets = await self._markets(fresh=True)
            wire, public = self._market(markets, market)
        if expected_lot_size is not None and public["lot_size"] != expected_lot_size:
            raise refusal("lot-changed", "Market lot changed before requesting a quote")
        lots = self._lots(public, size)
        message = {
            "account": self._owner(address),
            "market": market,
            "lots": lots,
            "nonce": self._nonce(),
        }
        result = await self._request(
            "/v1/rfq",
            self._agent(agent).sign("arch-perps/rfq/v1", self._exchange.hex(), message),
        )
        identity = None
        for attempt in range(401):
            result = row(result)
            current = n(result, "id")
            if (
                identity is not None
                and current != identity
                or result.get("account") != message["account"]
                or n(result, "market") != market
                or n(result, "lots") != lots
            ):
                raise refusal(
                    "quote-mismatch", "Maker quoted another account, market or size"
                )
            identity = current
            if flag(result, "priced"):
                n(result, "bid")
                n(result, "ask")
                return result, public, markets
            if int(self.clock()) >= n(result, "expires_at_ms") or attempt == 400:
                raise ReadError(
                    "insufficient-liquidity",
                    {"reason": "quote-not-priced"},
                    "Maker did not price the request",
                )
            await self.sleep(0.15)
            try:
                result = await self._request(f"/v1/rfq/{identity}")
            except ReadError as error:
                if error.detail.get("server_code") == "unknown_rfq":
                    raise ReadError(
                        "insufficient-liquidity",
                        {"reason": "quote-not-priced"},
                        "Quote expired",
                    ) from error
                raise
        raise AssertionError("Unreachable")

    async def request_quote(
        self, address: str, market: int, size: str, agent: Agent
    ) -> dict:
        quote, public, _ = await self._quote(address, market, size, agent)
        u = pm.units_of_market(public)
        return {
            "id": str(quote["id"]),
            "market": market,
            "size": pm.size_of_lots(quote["lots"], u),
            "bid": pm.price_of_atoms(quote["bid"], u),
            "ask": pm.price_of_atoms(quote["ask"], u),
            "expires_at": timestamp(n(quote, "expires_at_ms")),
        }

    async def trade(
        self,
        address: str,
        market: int,
        side: str,
        size: str,
        reference_price: str,
        slippage_percent: str,
        agent: Agent,
        *,
        reduce_only=False,
        margin=None,
        take_profit_price=None,
        stop_loss_price=None,
    ) -> dict:
        return await self._trade(
            address,
            market,
            side,
            size,
            reference_price,
            slippage_percent,
            agent,
            reduce_only=reduce_only,
            margin=margin,
            take_profit_price=take_profit_price,
            stop_loss_price=stop_loss_price,
        )

    async def _trade(
        self,
        address: str,
        market: int,
        side: str,
        size: str,
        reference_price: str,
        slippage_percent: str,
        agent: Agent,
        *,
        reduce_only=False,
        margin=None,
        take_profit_price=None,
        stop_loss_price=None,
        expected_lot_size=None,
    ) -> dict:
        self._owner(address)
        self._agent(agent)
        margin = copy.deepcopy(margin)
        if side not in ("buy", "sell"):
            raise invalid("side", "must be buy or sell")
        try:
            reference, slippage = pm.ratio(reference_price), pm.ratio(slippage_percent)
        except (TypeError, ValueError):
            raise invalid(
                "reference_price", "and slippage must be decimal strings"
            ) from None
        if reference <= 0 or slippage < 0:
            raise invalid(
                "slippage_percent", "must be nonnegative and reference positive"
            )
        if reduce_only and (
            take_profit_price is not None or stop_loss_price is not None
        ):
            raise invalid("reduce_only", "cannot open exits")
        held = await self._markets(
            press=True,
            fresh=expected_lot_size is not None
            or (
                margin is not None
                and margin.get("mode") == "isolated"
                and not reduce_only
            ),
        )
        if self._market(held, market)[1]["split"] is not None:
            held = await self._markets(fresh=True)

        def terms_of(markets):
            wire, public = self._market(markets, market)
            if (
                expected_lot_size is not None
                and public["lot_size"] != expected_lot_size
            ):
                raise refusal("lot-changed", "Market lot changed before the trade")
            lots = self._lots(public, size)
            u = pm.units_of_market(public)
            worst = pm.worst_price_atoms(side, reference, slippage, u)
            if side == "buy" and worst == 0:
                raise invalid("reference_price", "rounds the buy limit to zero")
            terms = {
                "side": side,
                "lots": lots,
                "kind": {"type": "market"},
                "limit_price": integer(worst, "limit_price"),
                "reduce_only": bool(reduce_only),
                **self._margin(
                    wire, public, side, lots, worst, margin, reduce_only, bool(worst)
                ),
            }
            triggers = self._triggers(
                public,
                "long" if side == "buy" else "short",
                take_profit_price,
                stop_loss_price,
            )
            return wire, public, terms, triggers

        wire, public, terms, triggers = terms_of(held)
        protects = any(value is not None for value in triggers)
        standing = any(level["max_lots"] >= terms["lots"] for level in wire["levels"])
        if protects and standing:

            def build(markets):
                wire, public, terms, triggers = terms_of(markets)
                position = "long" if side == "buy" else "short"
                check = self._check(
                    wire,
                    above=triggers[1] if position == "long" else triggers[0],
                    below=triggers[0] if position == "long" else triggers[1],
                )
                actions = [
                    check,
                    self._action(
                        {"order": self._signed_order(address, agent, market, terms)}
                    ),
                    *self._exit_actions(
                        address, market, position, terms["lots"], agent, triggers
                    ),
                ]
                return actions, (public, triggers), 1

            answer, (public, triggers), held = await self._checked([market], build)
            error = self._refused(answer["outcomes"][1])
            if error is None:
                order = self._outcome(answer["outcomes"][1], public, held)
                return {
                    "order": order,
                    "tp_sl": {
                        **self._exit_outcomes(answer["outcomes"][2:], triggers),
                        **self._answered(answer, held),
                    },
                    **self._answered(answer, held),
                }
            if error.detail.get("server_code") != "no_quote":
                raise error
        order = None
        if standing and not protects:
            try:
                order = self._outcome(
                    row(
                        await self._request(
                            "/v1/orders",
                            self._signed_order(address, agent, market, terms),
                        )
                    ),
                    public,
                    held,
                )
            except ReadError as error:
                if (
                    error.detail.get("status") != 422
                    or error.detail.get("server_code") != "no_quote"
                ):
                    raise
        if order is None:
            for attempt in range(2):
                quote, quoted_market, _ = await self._quote(
                    address, market, size, agent, expected_lot_size=public["lot_size"]
                )
                if quoted_market["lot_size"] != public["lot_size"]:
                    raise refusal(
                        "lot-changed", "Market lot changed before the quote was taken"
                    )
                if (
                    quote["ask"] > terms["limit_price"]
                    if side == "buy"
                    else quote["bid"] < terms["limit_price"]
                ):
                    raise refusal(
                        "price-moved", "Quoted price exceeds the slippage limit"
                    )
                quoted = {**terms, "kind": {"type": "rfq", "rfq_id": quote["id"]}}
                try:
                    order = self._outcome(
                        row(
                            await self._request(
                                "/v1/orders",
                                self._signed_order(address, agent, market, quoted),
                            )
                        ),
                        public,
                        held,
                    )
                    break
                except ReadError as error:
                    if (
                        attempt
                        or error.detail.get("status") != 422
                        or error.detail.get("server_code")
                        not in ("last_look", "unknown_rfq")
                    ):
                        raise
        result = {
            "order": order,
            **({"trading": order["trading"]} if order and "trading" in order else {}),
        }
        if protects:
            actions = [
                self._check(wire),
                *self._exit_actions(
                    address,
                    market,
                    "long" if side == "buy" else "short",
                    terms["lots"],
                    agent,
                    triggers,
                ),
            ]
            try:
                answer = await self._batch(actions)
                error = self._refused(answer["outcomes"][0])
                if error is not None:
                    raise error
                exits = {
                    **self._exit_outcomes(answer["outcomes"][1:], triggers),
                    **self._answered(answer, held),
                }
            except (ReadError, asyncio.CancelledError) as error:
                if isinstance(error, asyncio.CancelledError):
                    error = ReadError(
                        "aborted",
                        {"reason": "cancelled"},
                        "Exit placement cancelled after the entry filled",
                    )
                failed = {"status": "failed", "error": self._failure(error)}
                exits = {
                    "take_profit": (
                        copy.deepcopy(failed) if triggers[0] is not None else None
                    ),
                    "stop_loss": (
                        copy.deepcopy(failed) if triggers[1] is not None else None
                    ),
                }
            result.update(
                {
                    "tp_sl": exits,
                    **({"trading": exits["trading"]} if "trading" in exits else {}),
                }
            )
        return result

    def _triggers(self, public, side, profit, stop, entry=None):
        if side not in ("long", "short"):
            raise invalid("side", "must be long or short")
        base = (
            self._price(public, "mark_price", public["mark_price"])
            if entry is None
            else entry
        )
        result = []
        for name, value, rises in (
            ("take_profit_price", profit, side == "long"),
            ("stop_loss_price", stop, side == "short"),
        ):
            if value is None:
                result.append(None)
                continue
            trigger = self._price(public, name, value)
            if trigger <= base if rises else trigger >= base:
                raise invalid(
                    name, "must be beyond the mark or entry on its trigger side"
                )
            result.append(trigger)
        return tuple(result)

    def _exit_actions(self, address, market, side, lots, agent, triggers):
        actions = []
        for trigger, above in (
            (triggers[1], side == "short"),
            (triggers[0], side == "long"),
        ):
            if trigger is None:
                continue
            terms = {
                "side": "sell" if side == "long" else "buy",
                "lots": lots,
                "kind": {"type": "trigger", "trigger_price": trigger, "above": above},
                "limit_price": 0,
                "reduce_only": True,
                "isolated_margin": 0,
            }
            actions.append(
                self._action(
                    {
                        "order": self._signed_order(
                            address, agent, market, terms, resting=True
                        )
                    },
                    False,
                )
            )
        return actions

    def _exit_outcomes(self, outcomes, triggers):
        result = {"take_profit": None, "stop_loss": None}
        at = 0
        for name, trigger in (("stop_loss", triggers[1]), ("take_profit", triggers[0])):
            if trigger is None:
                continue
            value = outcomes[at]
            at += 1
            error = self._refused(value)
            if error is None and value.get("status") != "resting":
                error = malformed("status", "is not resting for an exit")
            result[name] = (
                {"status": "failed", "error": self._failure(error)}
                if error is not None
                else {"status": "resting", "order_id": str(n(value, "order_id"))}
            )
        return result

    @staticmethod
    def _failure(error):
        if isinstance(error, ReadError):
            return {"kind": error.kind, "detail": dict(error.detail)}
        return {
            "kind": "unavailable",
            "detail": {"upstream": "perps", "reason": "Unknown write outcome"},
        }

    async def set_tp_sl(
        self,
        address: str,
        market: int,
        side: str,
        size: str,
        agent: Agent,
        *,
        take_profit_price: str | None = None,
        stop_loss_price: str | None = None,
    ) -> dict:
        self._owner(address)
        self._agent(agent)
        if take_profit_price is None and stop_loss_price is None:
            raise invalid("take_profit_price", "or stop_loss_price is required")

        def build(markets):
            wire, public = self._market(markets, market)
            lots = self._lots(public, size)
            triggers = self._triggers(public, side, take_profit_price, stop_loss_price)
            check = self._check(
                wire,
                above=triggers[1] if side == "long" else triggers[0],
                below=triggers[0] if side == "long" else triggers[1],
            )
            return (
                [
                    check,
                    *self._exit_actions(address, market, side, lots, agent, triggers),
                ],
                triggers,
                1,
            )

        try:
            answer, triggers, markets = await self._checked([market], build)
        except ReadError as error:
            if error.kind == "invalid-argument":
                answer, triggers, markets = await self._checked(
                    [market], build, fresh=True
                )
            else:
                raise
        return {
            **self._exit_outcomes(answer["outcomes"][1:], triggers),
            **self._answered(answer, markets),
        }

    async def move_tp_sl(
        self, address: str, order_id: str, trigger_price: str, agent: Agent
    ) -> dict:
        self._owner(address)
        self._agent(agent)
        replaced = self._quote_id(order_id)
        markets, raw = await asyncio.gather(
            self._markets(fresh=True),
            self._request(
                "/v1/account?" + urlencode({"account": self._owner(address)})
            ),
        )
        account = trading_account(raw, markets, self._asset)
        order = next((o for o in account["orders"] if o["id"] == str(replaced)), None)
        position = (
            None
            if order is None
            else next(
                (p for p in account["positions"] if p["market"] == order["market"]),
                None,
            )
        )
        if (
            order is None
            or position is None
            or order["type"] != "stop"
            or not order["reduce_only"]
            or order["side"] == ("buy" if position["side"] == "long" else "sell")
        ):
            raise invalid("order_id", "is not a position exit")
        if not pm.tp_sl_movable(position, order, account["orders"]):
            raise invalid("order_id", "cannot be moved safely")
        expires = milliseconds(order["expires_at"])
        if expires <= self.clock():
            raise invalid("order_id", "has expired")
        wire, public = self._market(markets, order["market"])
        trigger = self._price(public, "trigger_price", trigger_price)
        above = order["trigger_direction"] == "above"
        if trigger <= wire["mark_price"] if above else trigger >= wire["mark_price"]:
            raise invalid("trigger_price", "has already been reached")
        terms = {
            "side": order["side"],
            "lots": self._lots(public, order["remaining"]),
            "kind": {"type": "trigger", "trigger_price": trigger, "above": above},
            "limit_price": 0,
            "reduce_only": True,
            "isolated_margin": 0,
        }
        check = (
            self._check(wire, below=trigger)
            if above
            else self._check(wire, above=trigger)
        )
        cancel = self._agent(agent).sign(
            "arch-perps/cancel/v1",
            self._exchange.hex(),
            {"account": self._owner(address), "order_id": replaced},
        )
        actions = [
            check,
            self._action(
                {
                    "order": self._signed_order(
                        address, agent, order["market"], terms, expires_at_ms=expires
                    )
                }
            ),
            self._action({"cancel": cancel}, False),
        ]
        try:
            answer = await self._batch(actions)
        except ReadError as error:
            return {"status": "unknown", "error": self._failure(error)}
        for value in answer["outcomes"][:2]:
            if (error := self._refused(value)) is not None:
                return {
                    "status": "not-placed",
                    "error": self._failure(error),
                    **self._answered(answer, markets),
                }
        placed = answer["outcomes"][1]
        if placed.get("status") != "resting":
            return {"status": "not-placed", "error": self._failure(malformed("status"))}
        new_id = str(n(placed, "order_id"))
        error = self._refused(answer["outcomes"][2])
        return {
            "status": "not-cancelled" if error else "moved",
            "order_id": new_id,
            **({"error": self._failure(error)} if error else {}),
            **self._answered(answer, markets),
        }

    async def cancel_order(self, address: str, order_id: str, agent: Agent) -> dict:
        message = {
            "account": self._owner(address),
            "order_id": self._quote_id(order_id),
        }
        signed = self._agent(agent).sign(
            "arch-perps/cancel/v1", self._exchange.hex(), message
        )
        answer = await self._request("/v1/orders/cancel", signed)
        try:
            markets = await self._markets(press=True)
        except ReadError:
            return {}
        return self._answered(answer if isinstance(answer, dict) else {}, markets)

    async def cancel_all(
        self, address: str, order_ids: list[str], agent: Agent
    ) -> dict:
        owner = self._owner(address)
        self._agent(agent)
        if not isinstance(order_ids, list) or not 1 <= len(order_ids) <= 4096:
            raise invalid("order_ids", "must contain 1 to 4096 orders")
        ids = [self._quote_id(value) for value in list(order_ids)]
        if len(set(ids)) != len(ids):
            raise invalid("order_ids", "must not contain duplicates")
        results = []
        trading = {}
        lost = False
        for start in range(0, len(ids), 64):
            chunk = ids[start : start + 64]
            actions = [
                self._action(
                    {
                        "cancel": agent.sign(
                            "arch-perps/cancel/v1",
                            self._exchange.hex(),
                            {"account": owner, "order_id": value},
                        )
                    },
                    False,
                )
                for value in chunk
            ]
            try:
                answer = await self._batch(actions)
            except ReadError as error:
                lost = True
                trading = {}
                results.extend(
                    {
                        "order_id": str(value),
                        "status": "failed",
                        "error": self._failure(error),
                    }
                    for value in chunk
                )
                continue
            for value, outcome in zip(chunk, answer["outcomes"]):
                error = self._refused(outcome)
                results.append(
                    {
                        "order_id": str(value),
                        "status": "failed",
                        "error": self._failure(error),
                    }
                    if error
                    else {"order_id": str(value), "status": "cancelled"}
                )
            if not lost:
                trading = {}
                try:
                    trading = self._answered(answer, await self._markets(press=True))
                except ReadError:
                    pass
        return {"outcomes": results, **trading}

    async def close_all(self, address: str, closes: list[dict], agent: Agent) -> dict:
        self._owner(address)
        self._agent(agent)
        if not isinstance(closes, list) or not 1 <= len(closes) <= 65535:
            raise invalid("closes", "must contain 1 to 65535 positions")
        closes = copy.deepcopy(closes)
        markets = await self._markets(press=True)
        seen = set()
        parsed = []
        for close in closes:
            if not isinstance(close, dict):
                raise invalid("closes", "must contain close requests")
            market = close.get("market")
            wire, public = self._market(markets, market)
            if market in seen:
                raise invalid("closes", "contains a duplicate market")
            seen.add(market)
            if close.get("side") not in ("long", "short"):
                raise invalid("side", "must be long or short")
            side = "sell" if close["side"] == "long" else "buy"
            lots = self._lots(public, close.get("size"))
            if close.get("at") == "limit":
                price = self._price(
                    public,
                    "limit_price",
                    close.get("limit_price"),
                    "floor" if side == "buy" else "ceil",
                )
                kind = {"type": "limit"}
            elif close.get("at") == "market":
                try:
                    reference, slip = pm.ratio(close.get("reference_price")), pm.ratio(
                        close.get("slippage_percent")
                    )
                except (TypeError, ValueError):
                    raise invalid(
                        "reference_price", "and slippage must be decimal strings"
                    ) from None
                if reference <= 0 or slip < 0:
                    raise invalid("slippage_percent", "and reference are out of range")
                price = pm.worst_price_atoms(
                    side, reference, slip, pm.units_of_market(public)
                )
                kind = {"type": "market"}
                if side == "buy" and price == 0:
                    raise invalid("reference_price", "rounds to an unbounded buy")
            else:
                raise invalid("at", "must be market or limit")
            parsed.append(
                (
                    close,
                    wire,
                    public,
                    {
                        "side": side,
                        "lots": lots,
                        "kind": kind,
                        "limit_price": integer(price, "limit_price"),
                        "reduce_only": True,
                        "isolated_margin": 0,
                    },
                )
            )
        outcomes = []
        answered = {}
        lost = False
        for start in range(0, len(parsed), 32):
            chunk = parsed[start : start + 32]

            def build(listed):
                checks = []
                orders = []
                for close, wire, public, terms in chunk:
                    fresh_wire, _ = self._market(listed, wire["market"])
                    if fresh_wire["lots_per_unit"] != wire["lots_per_unit"]:
                        raise refusal("lot-changed", "Market lot changed before close")
                    checks.append(self._check(fresh_wire))
                    orders.append(
                        self._action(
                            {
                                "order": self._signed_order(
                                    address,
                                    agent,
                                    wire["market"],
                                    terms,
                                    resting=close["at"] == "limit",
                                )
                            },
                            False,
                        )
                    )
                return [*checks, *orders], None, len(checks)

            try:
                answer, _, listed = await self._checked(
                    [p[1]["market"] for p in chunk], build
                )
            except ReadError as error:
                lost = True
                answered = {}
                outcomes.extend(
                    {
                        "market": wire["market"],
                        "status": "failed",
                        "error": self._failure(error),
                    }
                    for _, wire, _, _ in chunk
                )
                continue
            if not lost:
                answered = self._answered(answer, listed)
            for (close, wire, public, terms), outcome in zip(
                chunk, answer["outcomes"][len(chunk) :]
            ):
                fallback = False
                try:
                    error = self._refused(outcome)
                    fallback = (
                        error is not None
                        and error.detail.get("server_code") == "no_quote"
                        and close["at"] == "market"
                    )
                    if fallback:
                        traded = await self._trade(
                            address,
                            wire["market"],
                            terms["side"],
                            close["size"],
                            close["reference_price"],
                            close["slippage_percent"],
                            agent,
                            reduce_only=True,
                            expected_lot_size=public["lot_size"],
                        )
                        order = traded["order"]
                        if not lost:
                            answered = self._trading_of(traded)
                    else:
                        order = self._outcome(outcome, public, listed)
                    outcomes.append(
                        {"market": wire["market"], "status": "sent", "order": order}
                    )
                except ReadError as error:
                    if error.detail.get("status") != 422 or not error.detail.get(
                        "server_code"
                    ):
                        lost = True
                        answered = {}
                    outcomes.append(
                        {
                            "market": wire["market"],
                            "status": "failed",
                            "error": self._failure(error),
                        }
                    )
        return {"outcomes": outcomes, **answered}

    async def reverse(
        self,
        address: str,
        market: int,
        side: str,
        size: str,
        reference_price: str,
        slippage_percent: str,
        agent: Agent,
    ) -> dict:
        self._owner(address)
        self._agent(agent)
        if side not in ("long", "short"):
            raise invalid("side", "must be long or short")
        closing = "sell" if side == "long" else "buy"
        markets = await self._markets(press=True)
        wire, public = self._market(markets, market)
        lots = self._lots(public, size)
        try:
            reference, slip = pm.ratio(reference_price), pm.ratio(slippage_percent)
        except (TypeError, ValueError):
            raise invalid(
                "reference_price", "and slippage must be decimal strings"
            ) from None
        if reference <= 0 or slip < 0:
            raise invalid("slippage_percent", "and reference are out of range")

        async def sequential(approved_lot):
            closed = (
                await self._trade(
                    address,
                    market,
                    closing,
                    size,
                    reference_price,
                    slippage_percent,
                    agent,
                    reduce_only=True,
                    expected_lot_size=approved_lot,
                )
            )["order"]
            if closed["status"] != "filled":
                raise malformed("status", "is not filled for a market close")
            before = closed["fills"][0].get("outcome", {})
            before = None if before is None else before.get("before")
            if before is not None and pm.ratio(before["size"]) != pm.ratio(
                closed["size"]
            ):
                return {
                    "status": "closed",
                    "closed": closed,
                    "error": self._failure(
                        refusal("position-changed", "Position changed before reversal")
                    ),
                }
            try:
                traded = await self._trade(
                    address,
                    market,
                    closing,
                    size,
                    reference_price,
                    slippage_percent,
                    agent,
                    expected_lot_size=approved_lot,
                )
                opened = traded["order"]
                met = (
                    opened["fills"][0].get("outcome")
                    if opened["status"] == "filled"
                    else None
                )
                return {
                    "status": "merged" if met and met.get("before") else "reversed",
                    "closed": closed,
                    "opened": opened,
                    **self._trading_of(traded),
                }
            except ReadError as error:
                return {
                    "status": "closed",
                    "closed": closed,
                    "error": self._failure(error),
                }

        if not any(level["max_lots"] >= lots for level in wire["levels"]):
            return await sequential(public["lot_size"])

        def build(listed):
            fresh, model = self._market(listed, market)
            fresh_lots = self._lots(model, size)
            worst = pm.worst_price_atoms(
                closing, reference, slip, pm.units_of_market(model)
            )
            if closing == "buy" and worst == 0:
                raise invalid("reference_price", "rounds to an unbounded buy")
            terms = {
                "side": closing,
                "lots": fresh_lots,
                "kind": {"type": "market"},
                "limit_price": integer(worst, "limit_price"),
                "isolated_margin": 0,
            }
            return (
                [
                    self._check(fresh),
                    self._action(
                        {
                            "holds": {
                                "market": market,
                                "lots": fresh_lots if side == "long" else -fresh_lots,
                            }
                        }
                    ),
                    self._action(
                        {
                            "order": self._signed_order(
                                address, agent, market, {**terms, "reduce_only": True}
                            )
                        }
                    ),
                    self._action(
                        {
                            "order": self._signed_order(
                                address, agent, market, {**terms, "reduce_only": False}
                            )
                        },
                        False,
                    ),
                ],
                model,
                2,
            )

        answer, model, listed = await self._checked([market], build)
        error = self._refused(answer["outcomes"][2])
        if error is not None and error.detail.get("server_code") == "no_quote":
            return await sequential(model["lot_size"])
        closed = self._outcome(answer["outcomes"][2], model, listed)
        if closed["status"] != "filled":
            raise malformed("status", "is not filled for a market close")
        fallback = False
        try:
            error = self._refused(answer["outcomes"][3])
            fallback = (
                error is not None and error.detail.get("server_code") == "no_quote"
            )
            if fallback:
                traded = await self._trade(
                    address,
                    market,
                    closing,
                    size,
                    reference_price,
                    slippage_percent,
                    agent,
                    expected_lot_size=model["lot_size"],
                )
                opened = traded["order"]
                latest = self._trading_of(traded)
            else:
                opened = self._outcome(answer["outcomes"][3], model, listed)
                latest = self._answered(answer, listed)
            met = (
                opened["fills"][0].get("outcome")
                if opened["status"] == "filled"
                else None
            )
            return {
                "status": "merged" if met and met.get("before") else "reversed",
                "closed": closed,
                "opened": opened,
                **latest,
            }
        except ReadError as error:
            return {
                "status": "closed",
                "closed": closed,
                "error": self._failure(error),
                **({} if fallback else self._answered(answer, listed)),
            }

    async def adjust_margin(
        self, address: str, market: int, amount: str, direction: str, agent: Agent
    ) -> dict:
        if direction not in ("add", "remove"):
            raise invalid("direction", "must be add or remove")
        integer(market, "market", maximum=65534)
        message = {
            "account": self._owner(address),
            "market": market,
            "delta": integer(self._amount(amount), "amount", minimum=1)
            * (1 if direction == "add" else -1),
            "nonce": self._nonce(),
        }
        answer = await self._request(
            "/v1/margin",
            self._agent(agent).sign(
                "arch-perps/margin/v1", self._exchange.hex(), message
            ),
        )
        try:
            return self._answered(
                answer if isinstance(answer, dict) else {},
                await self._markets(press=True),
            )
        except ReadError:
            return {}

    async def set_leverage(
        self, address: str, market: int, leverage: str, agent: Agent
    ) -> dict:
        owner = self._owner(address)
        self._agent(agent)
        wire, _ = self._market(await self._markets(press=True), market)
        checked = pm.leverage_hundredths(leverage, wire["initial_margin_ppm"])
        if not checked["ok"]:
            raise invalid("leverage", checked["reason"])
        message = {
            "account": owner,
            "market": market,
            "leverage_x100": checked["hundredths"],
            "nonce": self._nonce(),
        }
        answer = await self._request(
            "/v1/leverage",
            agent.sign("arch-perps/leverage/v1", self._exchange.hex(), message),
        )
        try:
            return self._answered(
                answer if isinstance(answer, dict) else {},
                await self._markets(press=True),
            )
        except ReadError:
            return {}

    async def trading_history(self, address: str) -> dict:
        from .history import parse_trading_history

        return parse_trading_history(
            await self._request(
                "/v1/account/stats?" + urlencode({"account": self._owner(address)})
            ),
            self._asset,
        )

    def _prices(self, values) -> list[dict]:
        result = []
        seen = set()
        for value in rows(values, 65535, "markets"):
            value = row(value)
            market = n(value, "market")
            if market >= 65535 or market in seen:
                raise malformed("market")
            seen.add(market)
            u = pm.market_units(n(value, "lots_per_unit"), self._asset["decimals"])
            if u is None:
                raise malformed("lots_per_unit")
            rate = n(value, "funding_rate_ppm_per_hour", True)
            result.append(
                {
                    "market": market,
                    "lot_size": pm.size_of_lots(1, u),
                    "index_price": pm.price_of_atoms(n(value, "index_price"), u),
                    "mark_price": pm.price_of_atoms(n(value, "mark_price"), u),
                    "mark_at": timestamp(n(value, "mark_at_ms")),
                    "funding_rate_percent_per_hour": pm.scaled(rate, 4),
                    "funding_rate_percent_per8_hours": pm.scaled(rate * 8, 4),
                    "funding_rate_percent_per_year": pm.scaled(rate * 8760, 4),
                }
            )
        return result

    async def stream_prices(self) -> AsyncIterator[list[dict]]:
        if self.stream_url is None:
            raise ReadError(
                "unavailable",
                {"reason": "not-configured"},
                "Price stream is not configured",
            )
        try:
            async with self.websocket_connect(self.stream_url) as socket:
                self._sockets.add(socket)
                try:
                    await socket.send('{"subscribe":"prices"}')
                    async for message in socket:
                        try:
                            parsed = json.loads(message)
                        except (ValueError, TypeError):
                            raise malformed(
                                "stream", "contains non-JSON data"
                            ) from None
                        parsed = row(parsed, "stream")
                        if parsed.get("type") != "prices":
                            continue
                        yield self._prices(parsed.get("markets"))
                finally:
                    self._sockets.discard(socket)
        except (OSError, TimeoutError, InvalidHandshake) as error:
            raise ReadError(
                "network",
                {"reason": type(error).__name__},
                "Price stream connection failed",
            ) from error
        except ConnectionClosed as error:
            code = error.rcvd.code if error.rcvd else 1006
            kind = (
                "refused" if code == 1008 else "stopping" if code == 1012 else "dropped"
            )
            raise ReadError(
                "unavailable", {"reason": kind, "code": code}, f"Price stream {kind}"
            ) from error

    @staticmethod
    def merge_prices(held: Mapping | None, update: list[dict]) -> dict:
        merged = copy.deepcopy(dict(held or {}))
        for price in update:
            market = str(price["market"])
            previous = merged.get(market)
            if previous is None or milliseconds(price["mark_at"]) > milliseconds(
                previous["mark_at"]
            ):
                merged[market] = copy.deepcopy(price)
        return merged

    @staticmethod
    def _price_applies(market, price):
        return (
            price is not None
            and market["lot_size"] == price["lot_size"]
            and milliseconds(price["mark_at"]) > milliseconds(market["mark_at"])
            and (
                market["split"] is None
                or milliseconds(price["mark_at"])
                < milliseconds(market["split"]["reopens_at"])
            )
        )

    def with_prices(self, markets: list[dict], prices: Mapping) -> list[dict]:
        result = copy.deepcopy(markets)
        for market in result:
            price = prices.get(str(market["id"]))
            if not self._price_applies(market, price):
                continue
            for field in (
                "index_price",
                "mark_price",
                "mark_at",
                "funding_rate_percent_per_hour",
                "funding_rate_percent_per8_hours",
                "funding_rate_percent_per_year",
            ):
                market[field] = price[field]
            interest = pm.ratio(market["long_open_interest"]) + pm.ratio(
                market["short_open_interest"]
            )
            market["open_interest_value"] = pm.decimal(
                interest * pm.ratio(market["index_price"]),
                market["collateral"]["decimals"],
            )
            if market["change24h"] is not None:
                previous = market["change24h"]
                anchor = pm.ratio(previous["price"])
                difference = pm.ratio(market["index_price"]) - anchor
                market["change24h"] = (
                    {
                        **previous,
                        "move": pm.decimal(
                            difference, market["collateral"]["decimals"]
                        ),
                        "percent": pm.decimal(difference * 100 / anchor, 2),
                    }
                    if anchor > 0
                    and self.clock() - milliseconds(market["mark_at"]) <= 900_000
                    else None
                )
        return result

    def prices_cover(self, markets: list[dict], prices: Mapping) -> bool:
        newest = max(
            (milliseconds(v["mark_at"]) for v in prices.values()), default=float("-inf")
        )
        return all(
            self._price_applies(m, prices.get(str(m["id"])))
            and newest - milliseconds(prices[str(m["id"])]["mark_at"]) <= 10000
            for m in markets
        )

    @staticmethod
    def _trading_of(answer):
        return {"trading": answer["trading"]} if "trading" in answer else {}
