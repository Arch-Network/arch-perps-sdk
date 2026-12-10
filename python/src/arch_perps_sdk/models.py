from __future__ import annotations


import re

from datetime import datetime, timezone, timedelta
from fractions import Fraction
from typing import Any, Mapping

from .crypto import MAX_SAFE_INTEGER, key
from .errors import malformed
from .math import (
    MarketUnits,
    decimal,
    div_round,
    market_units,
    money_of_atoms,
    ppm_ceil,
    price_of_atoms,
    scaled,
    size_of_lots,
)


def row(value: Any, field: str = "body") -> dict:
    if not isinstance(value, dict):
        raise malformed(field, "must be an object")
    return value


def rows(value: Any, maximum: int, field: str = "body") -> list:
    if not isinstance(value, list) or len(value) > maximum:
        raise malformed(field, "must be a bounded list")
    return value


def number(value: Any, field: str, *, signed: bool = False) -> int:
    if (
        type(value) is not int
        or abs(value) > MAX_SAFE_INTEGER
        or not signed
        and value < 0
    ):
        raise malformed(field, "must be an exact integer")
    return value


def n(value: Mapping, field: str, signed: bool = False) -> int:
    row(value, field)
    return number(value.get(field), field, signed=signed)


def flag(value: Mapping, field: str) -> bool:
    row(value, field)
    if type(value.get(field)) is not bool:
        raise malformed(field, "must be a boolean")
    return value[field]


def choice(value: Any, choices: tuple, field: str):
    if value not in choices:
        raise malformed(field, "has an unknown value")
    return value


def timestamp(milliseconds: int) -> str:
    milliseconds = min(8_640_000_000_000_000, max(-8_640_000_000_000_000, milliseconds))
    try:
        return (
            (
                datetime.fromtimestamp(milliseconds // 1000, timezone.utc)
                + timedelta(milliseconds=milliseconds % 1000)
            )
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (ValueError, OverflowError):
        days, rest = divmod(milliseconds, 86_400_000)
        z = days + 719468
        era = z // 146097
        doe = z - era * 146097
        yoe = (doe - doe // 1460 + doe // 36524 - doe // 146096) // 365
        year = yoe + era * 400
        doy = doe - (365 * yoe + yoe // 4 - yoe // 100)
        mp = (5 * doy + 2) // 153
        day = doy - (153 * mp + 2) // 5 + 1
        month = mp + 3 if mp < 10 else mp - 9
        year += month <= 2
        hour, rest = divmod(rest, 3600000)
        minute, rest = divmod(rest, 60000)
        second, ms = divmod(rest, 1000)
        year_text = (
            f"{year:04d}"
            if 0 <= year <= 9999
            else ("+" if year >= 0 else "-") + f"{abs(year):06d}"
        )
        return f"{year_text}-{month:02d}-{day:02d}T{hour:02d}:{minute:02d}:{second:02d}.{ms:03d}Z"


def milliseconds(value: str) -> int:
    if not isinstance(value, str):
        raise ValueError("Expected an ISO timestamp")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("Timestamp needs a timezone")
    return int(parsed.timestamp() * 1000)


def units(wire: Mapping, decimals: int) -> MarketUnits:
    value = market_units(n(wire, "lots_per_unit"), decimals)
    if value is None:
        raise malformed("lots_per_unit", "has no exact decimal lot")
    return value


def market(wire: Mapping, asset: dict, now: int) -> dict:
    wire = row(wire)
    u = units(wire, asset["decimals"])
    index, mark = n(wire, "index_price"), n(wire, "mark_price")
    if "bid" not in wire or "ask" not in wire:
        raise malformed("bid/ask", "is absent")
    bid = None if wire["bid"] is None else n(wire, "bid")
    ask = None if wire["ask"] is None else n(wire, "ask")
    if (bid is None) != (ask is None) or (bid is not None and not 0 < bid < ask):
        raise malformed("bid/ask", "is not a two-sided price or two nulls")
    rate = n(wire, "funding_rate_ppm_per_hour", True)
    initial, maintenance = n(wire, "initial_margin_ppm"), n(
        wire, "maintenance_margin_ppm"
    )
    optional = lambda name: None if wire.get(name) is None else n(wire, name)
    split = wire.get("split")
    if split is not None:
        split = row(split, "split")
        if n(split, "shares_after") == 0 or n(split, "shares_before") == 0:
            raise malformed("split")
        split = {
            "closes_at": timestamp(n(split, "close_at_ms")),
            "reopens_at": timestamp(n(split, "reopen_at_ms")),
            "shares_after": str(n(split, "shares_after")),
            "shares_before": str(n(split, "shares_before")),
            "closed": flag(split, "closed"),
        }
    symbol = wire.get("symbol")
    if not isinstance(symbol, str) or not symbol:
        raise malformed("symbol")
    result = {
        "id": n(wire, "market"),
        "symbol": symbol,
        "base_symbol": symbol.removesuffix("-PERP"),
        "collateral": dict(asset),
        "index_price": price_of_atoms(index, u),
        "mark_price": price_of_atoms(mark, u),
        "mark_at": timestamp(n(wire, "mark_at_ms")),
        "bid": None if bid is None else price_of_atoms(bid, u),
        "ask": None if ask is None else price_of_atoms(ask, u),
        "funding_rate_percent_per_hour": scaled(rate, 4),
        "funding_rate_percent_per8_hours": scaled(rate * 8, 4),
        "funding_rate_percent_per_year": scaled(rate * 8760, 4),
        "initial_margin_percent": scaled(initial, 4),
        "maintenance_margin_percent": scaled(maintenance, 4),
        "max_leverage": scaled(0 if not initial else 100_000_000 // initial, 2),
        "long_open_interest": size_of_lots(n(wire, "long_lots"), u),
        "short_open_interest": size_of_lots(n(wire, "short_lots"), u),
        "open_interest_value": money_of_atoms(
            (n(wire, "long_lots") + n(wire, "short_lots")) * index, u
        ),
        "volume24h": (
            None
            if optional("volume_24h") is None
            else money_of_atoms(optional("volume_24h"), u)
        ),
        "change24h": None,
        "high24h": None,
        "low24h": None,
        "taker_fee_percent": (
            None
            if optional("taker_fee_ppm") is None
            else scaled(optional("taker_fee_ppm"), 4)
        ),
        "liquidation_fee_percent": (
            None
            if optional("liquidation_fee_ppm") is None
            else scaled(optional("liquidation_fee_ppm"), 4)
        ),
        "max_order_size": size_of_lots(n(wire, "max_order_lots"), u),
        "max_position_size": size_of_lots(n(wire, "max_position_lots"), u),
        "lot_size": size_of_lots(1, u),
        "split": split,
    }
    day_fields = ("open_24h", "open_24h_at_ms", "high_24h", "low_24h")
    present = [wire.get(field) is not None for field in day_fields]
    if any(present) and not all(present):
        raise malformed("open_24h", "has incomplete day prices")
    day = (
        None
        if not any(present)
        else {
            "open": n(wire, "open_24h"),
            "open_at_ms": n(wire, "open_24h_at_ms"),
            "high": n(wire, "high_24h"),
            "low": n(wire, "low_24h"),
        }
    )
    if day:
        result["high24h"], result["low24h"] = price_of_atoms(
            n(day, "high"), u
        ), price_of_atoms(n(day, "low"), u)
        anchor = n(day, "open")
        if index > 0 and anchor > 0 and now - n(wire, "mark_at_ms") <= 900_000:
            result["change24h"] = {
                "from": timestamp(n(day, "open_at_ms")),
                "price": price_of_atoms(anchor, u),
                "move": price_of_atoms(index - anchor, u),
                "percent": decimal(Fraction((index - anchor) * 100, anchor), 2),
            }
    return result


def market_for(
    markets: Mapping[int, tuple[dict, dict]], index: int
) -> tuple[dict, dict, MarketUnits]:
    if index not in markets:
        raise malformed("market", "names an unlisted market")
    wire, public = markets[index]
    return wire, public, units(wire, public["collateral"]["decimals"])


def fill(value: Mapping, markets: Mapping) -> dict:
    value = row(value)
    _, m, u = market_for(markets, n(value, "market"))
    lots = n(value, "lots", True)
    price = n(value, "price")
    raw_outcome = value.get("outcome")
    outcome = None
    if raw_outcome is not None:
        raw_outcome = row(raw_outcome, "outcome")
        before = n(raw_outcome, "position_before", True)
        after = before + lots
        action = (
            "open"
            if before == 0
            else (
                "add"
                if (before < 0) == (lots < 0)
                else (
                    "close"
                    if after == 0
                    else "reduce" if (after < 0) == (before < 0) else "flip"
                )
            )
        )
        builder_fee = (
            0
            if raw_outcome.get("builder_fee") is None
            else n(raw_outcome, "builder_fee")
        )
        builder = None if builder_fee == 0 else view_key(raw_outcome, "builder")
        if builder is None and raw_outcome.get("builder") is not None:
            raise malformed("builder", "is stated with no builder fee")
        outcome = {
            **(
                {"builder_fee": money_of_atoms(builder_fee, u), "builder": builder}
                if builder is not None
                else {}
            ),
            "action": action,
            "before": (
                None
                if before == 0
                else {
                    "side": "long" if before > 0 else "short",
                    "size": size_of_lots(abs(before), u),
                    "entry_price": price_of_atoms(
                        (
                            n(raw_outcome, "entry_price")
                            if raw_outcome.get("entry_price") is not None
                            else 0
                        ),
                        u,
                    ),
                }
            ),
            "closed_pnl": money_of_atoms(n(raw_outcome, "closed_pnl", True), u),
            "fee": money_of_atoms(n(raw_outcome, "fee"), u),
            "funding": money_of_atoms(n(raw_outcome, "funding", True), u),
            "opened_fill_id": (
                None
                if raw_outcome.get("opened_fill") is None
                else str(n(raw_outcome, "opened_fill"))
            ),
        }
    return {
        "id": str(n(value, "id")),
        "time": timestamp(n(value, "time_ms")),
        "market": m["id"],
        "symbol": m["symbol"],
        "side": "sell" if lots < 0 else "buy",
        "size": size_of_lots(abs(lots), u),
        "price": price_of_atoms(price, u),
        "notional": money_of_atoms(abs(lots) * price, u),
        "kind": choice(value.get("kind"), ("maker", "cross", "liquidation"), "kind"),
        "order_id": (
            None if value.get("order_id") is None else str(n(value, "order_id"))
        ),
        "index_price": price_of_atoms(n(value, "index_price"), u),
        "isolated_margin": money_of_atoms(
            n(value, "isolated_margin") if "isolated_margin" in value else 0, u
        ),
        "outcome": outcome,
    }


def position(value: Mapping, markets: Mapping, leverage: Mapping) -> dict:
    value = row(value)
    wire, m, u = market_for(markets, n(value, "market"))
    lots = n(value, "size", True)
    absolute = abs(lots)
    entry, mark = n(value, "entry_price"), n(value, "mark_price")
    margin = n(value, "margin", True)
    isolated = flag(value, "isolated")
    unrealized = n(value, "unrealized_pnl", True)
    settled = value.get("settled_pnl")
    if isolated:
        behind = (
            max(
                margin - number(settled, "settled_pnl", signed=True),
                ppm_ceil(absolute * entry, n(wire, "initial_margin_ppm")),
            )
            if settled is not None
            else None
        )
    else:
        hundredths = leverage.get(str(m["id"]))
        initial = n(wire, "initial_margin_ppm")
        required = (
            max(initial, div_round(100_000_000, number(hundredths, "leverage"), "ceil"))
            if hundredths is not None
            else initial
        )
        behind = ppm_ceil(absolute * entry, required)
    trade = None
    if (
        value.get("opened_ms")
        and value.get("opened_fill_id") is not None
        and value.get("last_fill_id") is not None
    ):
        trade = {
            "opened_at": timestamp(n(value, "opened_ms")),
            "opened_fill_id": str(n(value, "opened_fill_id")),
            "last_fill_id": str(n(value, "last_fill_id")),
            "realized_pnl": money_of_atoms(n(value, "realized_pnl", True), u),
            "fees_paid": money_of_atoms(n(value, "fees_paid"), u),
            "funding_received": money_of_atoms(n(value, "funding_received", True), u),
        }
    return {
        "market": m["id"],
        "symbol": m["symbol"],
        "base_symbol": m["base_symbol"],
        "side": "short" if lots < 0 else "long",
        "size": size_of_lots(absolute, u),
        "entry_price": price_of_atoms(entry, u),
        "mark_price": price_of_atoms(mark, u),
        "unrealized_pnl": money_of_atoms(unrealized, u),
        "margin_behind": None if behind is None else money_of_atoms(behind, u),
        "return_on_margin_percent": (
            None
            if behind is None or behind <= 0
            else scaled(div_round(unrealized * 10000, behind, "half-up"), 2)
        ),
        "notional": money_of_atoms(absolute * mark, u),
        "margin_mode": "isolated" if isolated else "cross",
        "margin": money_of_atoms(margin, u),
        "leverage": (
            scaled(div_round(absolute * mark * 100, margin, "half-up"), 2)
            if isolated and margin > 0
            else None
        ),
        "liquidation_price": (
            None
            if value.get("liquidation_price") is None
            else price_of_atoms(n(value, "liquidation_price"), u)
        ),
        "removable_margin": money_of_atoms(n(value, "removable_margin"), u),
        "trade": trade,
    }


def open_order(value: Mapping, markets: Mapping) -> dict:
    value = row(value)
    order = row(value.get("order"), "order")
    _, m, u = market_for(markets, n(order, "market"))
    kind = row(order.get("kind"), "kind")
    kind_type = choice(kind.get("type"), ("limit", "trigger"), "kind")
    side = choice(order.get("side"), ("buy", "sell"), "side")
    trigger = n(kind, "trigger_price") if kind_type == "trigger" else None
    above = flag(kind, "above") if trigger is not None else None
    exits = rows(value.get("exits", []), 2, "exits")
    profit = stop = None
    for leg in exits:
        clause = row(leg.get("kind"), "kind")
        choice(clause.get("type"), ("trigger",), "kind")
        if flag(clause, "above") == (side == "buy"):
            profit = price_of_atoms(n(clause, "trigger_price"), u)
        else:
            stop = price_of_atoms(n(clause, "trigger_price"), u)
    return {
        "id": str(n(value, "id")),
        "market": m["id"],
        "symbol": m["symbol"],
        "side": side,
        "type": "stop" if trigger is not None else "limit",
        "size": size_of_lots(n(order, "lots"), u),
        "remaining": size_of_lots(n(value, "remaining"), u),
        "limit_price": (
            None
            if n(order, "limit_price") == 0
            else price_of_atoms(n(order, "limit_price"), u)
        ),
        "trigger_price": None if trigger is None else price_of_atoms(trigger, u),
        "trigger_direction": None if above is None else "above" if above else "below",
        "reduce_only": flag(order, "reduce_only"),
        "triggered": flag(value, "triggered"),
        "placed_at": timestamp(n(value, "placed_at_ms")),
        "expires_at": timestamp(n(order, "expires_at_ms")),
        "take_profit": profit,
        "stop_loss": stop,
        "bracketed": value.get("bracket") is not None,
    }


def trading_account(value: Mapping, markets: Mapping, asset: Mapping) -> dict:
    value = row(value)
    decimals = asset["decimals"]
    leverage = row(value.get("leverage") or {}, "leverage")
    for index, rate in leverage.items():
        if (
            not isinstance(index, str)
            or not index.isdigit()
            or str(int(index)) != index
            or int(index) > 65535
            or type(rate) is not int
            or not 0 < rate <= MAX_SAFE_INTEGER
        ):
            raise malformed("leverage")
    result = {
        name: scaled(n(value, name, True), decimals)
        for name in (
            "equity",
            "initial_margin",
            "maintenance_margin",
            "free_collateral",
        )
    }
    open_positions = [
        p
        for p in rows(value.get("positions"), 65535, "positions")
        if n(p, "size", True) != 0
    ]
    backing = n(value, "free_collateral", True) + n(value, "initial_margin", True)
    maintenance = n(value, "maintenance_margin", True)
    result.update(
        {
            "unsettled": scaled(n(value, "pending", True), decimals),
            "isolated_margin": scaled(
                sum(n(p, "margin", True) for p in open_positions), decimals
            ),
            "unrealized_pnl": scaled(
                sum(n(p, "unrealized_pnl", True) for p in open_positions), decimals
            ),
            "margin_ratio": (
                "0"
                if maintenance <= 0
                else (
                    None
                    if backing <= 0
                    else scaled(div_round(maintenance * 10000, backing, "ceil"), 2)
                )
            ),
            "positions": [position(p, markets, leverage) for p in open_positions],
            "orders": [
                open_order(o, markets)
                for o in rows(value.get("orders"), 4096, "orders")
            ],
            "leverage": {
                str(k): scaled(number(v, "leverage"), 2) for k, v in leverage.items()
            },
        }
    )
    return result


def agent_authorized(account, public_key: str | None) -> bool:
    agent = account["agent"]
    return (
        public_key is not None
        and agent is not None
        and not agent["expired"]
        and agent["public_key"] == public_key
    )


def view_integer(value, field, *, signed=False, wide=False):
    raw = row(value).get(field)
    pattern = r"(?:0|-?[1-9]\d*)" if signed else r"(?:0|[1-9]\d*)"
    limit = 2**127 - 1 if wide else 2**63 - 1 if signed else 2**64 - 1
    lower = -(2**63) if signed else 0
    if (
        not isinstance(raw, str)
        or len(raw) > (39 if wide else 20)
        or not re.fullmatch(pattern, raw)
        or not lower <= int(raw) <= limit
    ):
        raise malformed(field, "is not canonical integer text in range")
    return int(raw)


def view_key(value, field):
    raw = row(value).get(field)
    if (
        not isinstance(raw, str)
        or not re.fullmatch(r"[0-9a-f]{64}", raw)
        or not any(bytes.fromhex(raw))
    ):
        raise malformed(field, "is not a canonical public key")
    return raw


def api_keys(value, owner):
    value = row(value)
    if view_key(value, "account") != owner:
        raise malformed("account", "names another owner")
    maximum = n(value, "max_keys")
    if not 1 <= maximum <= 64:
        raise malformed("max_keys")
    keys = []
    seen = set()
    for item in rows(value.get("keys"), maximum, "keys"):
        public = view_key(item, "public_key")
        if public in seen:
            raise malformed("keys", "lists a key twice")
        seen.add(public)
        if "valid_until_ms" not in item:
            raise malformed("valid_until_ms")
        end = (
            None
            if item["valid_until_ms"] is None
            else view_integer(item, "valid_until_ms")
        )
        if end == 2**64 - 1:
            end = None
        keys.append(
            {
                "public_key": public,
                "valid_until": None if end is None else timestamp(end),
                "approved_at": timestamp(view_integer(item, "approved_at_ms")),
                "expired": flag(item, "expired"),
            }
        )
    if "browser" not in value:
        raise malformed("browser")
    slot = value["browser"]
    browser = (
        None
        if slot is None
        else {
            "public_key": view_key(slot, "public_key"),
            "expires_at": timestamp(
                view_integer(slot, "expires_at", signed=True) * 1000
            ),
            "expired": flag(slot, "expired"),
        }
    )
    view_integer(value, "nonce")
    return {
        "owner": owner,
        "keys": keys,
        "browser": browser,
        "max_keys": maximum,
        "checked_at": timestamp(view_integer(value, "checked_at_ms")),
    }


def builders(value, owner):
    value = row(value)
    if view_key(value, "account") != owner:
        raise malformed("account", "names another owner")
    maximum = n(value, "max_builders")
    fee = n(value, "max_fee_ppm")
    if not 1 <= maximum <= 64 or fee > 1000:
        raise malformed("max_builders/max_fee_ppm")
    result = []
    seen = set()
    for item in rows(value.get("builders"), maximum, "builders"):
        builder = view_key(item, "builder")
        approved = n(item, "max_fee_ppm")
        if builder in seen or not 1 <= approved <= 1000:
            raise malformed("builders")
        seen.add(builder)
        result.append(
            {
                "builder": builder,
                "max_fee_ppm": approved,
                "approved_at": timestamp(view_integer(item, "approved_at_ms")),
            }
        )
    view_integer(value, "nonce")
    return {
        "owner": owner,
        "builders": result,
        "max_builders": maximum,
        "max_fee_ppm": fee,
        "checked_at": timestamp(view_integer(value, "checked_at_ms")),
    }


def builder_earnings(value, owner, asset):
    value = row(value)
    if view_key(value, "builder") != owner:
        raise malformed("builder", "names another account")
    kept = n(value, "days_kept")
    if not 1 <= kept <= 366:
        raise malformed("days_kept")
    total = view_integer(value, "total", wide=True)
    fills = view_integer(value, "fills")
    checked = view_integer(value, "checked_at_ms")
    periods = []
    previous = -1
    for item in rows(value.get("days"), kept, "days"):
        start = view_integer(item, "start_ms")
        fees = view_integer(item, "fees", wide=True)
        count = view_integer(item, "fills")
        if start % 86400000 or start <= previous or fees == 0 or count == 0:
            raise malformed("days")
        previous = start
        periods.append((start, fees, count))
    if (total == 0) != (fills == 0) or (total == 0) != (not periods):
        raise malformed("total")
    if periods and (
        periods[-1][0] > checked or periods[-1][0] - periods[0][0] >= kept * 86400000
    ):
        raise malformed("days")
    if sum(p[1] for p in periods) > total or sum(p[2] for p in periods) > fills:
        raise malformed("total")
    return {
        "builder": owner,
        "currency": dict(asset),
        "total": scaled(total, asset["decimals"]),
        "fills": str(fills),
        "days": [
            {
                "start": timestamp(start),
                "fees": scaled(fees, asset["decimals"]),
                "fills": str(count),
            }
            for start, fees, count in periods
        ],
        "days_kept": kept,
        "checked_at": timestamp(checked),
    }
