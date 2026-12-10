from __future__ import annotations

import re
from collections.abc import Mapping

from . import math as pm
from .crypto import MAX_SAFE_INTEGER
from .errors import malformed
from .models import milliseconds, n, row, rows, timestamp

TRADING_RANGES = ("1D", "1W", "1M", "3M", "1Y", "All")
TRADING_SPAN_BUCKETS = 256
HOUR = 3_600_000
DAY = 24 * HOUR


def parse_trading_history(value, asset):
    value = row(value)
    now = n(value, "now_ms")
    for field in ("whole_since_ms", "span_origin_ms"):
        if field not in value:
            raise malformed(field)
    whole = value["whole_since_ms"]
    origin = value["span_origin_ms"]
    width = n(value, "span_width_ms")
    days = width // DAY
    if (
        width % DAY
        or days < 1
        or days & (days - 1)
        or whole is not None
        and (type(whole) is not int or whole > now or whole < 0)
    ):
        raise malformed("coverage")
    if origin is not None and (
        type(origin) is not int or origin < 0 or origin > now or origin % width
    ):
        raise malformed("span_origin_ms")

    def periods(name, maximum, length):
        result = []
        previous = -1
        for period in rows(value.get(name), maximum, name):
            start = n(period, "start_ms")
            fills = n(period, "fills")
            unstated = n(period, "unstated")
            if start <= previous or start % length or fills == 0 or unstated > fills:
                raise malformed(name)
            if name == "span":
                if origin is None or start < origin or (start - origin) // width >= 256:
                    raise malformed("span")
            elif (
                start > now - now % length
                or now - now % length - start >= maximum * length
            ):
                raise malformed(name)
            previous = start
            parsed = {
                "start": timestamp(start),
                "fills": fills,
                "unstated_fills": unstated,
            }
            for field in ("volume", "fees", "closed_pnl", "funding"):
                raw = period.get(field)
                if (
                    not isinstance(raw, str)
                    or len(raw) > 40
                    or not re.fullmatch(r"-?\d+", raw)
                    or not -(2**127) <= int(raw) < 2**127
                ):
                    raise malformed(field)
                if field == "volume" and int(raw) < 0:
                    raise malformed(field)
                parsed[field] = pm.scaled(int(raw), asset["decimals"])
            result.append(parsed)
        return result

    span = periods("span", 256, width)
    if origin is not None and (not span or milliseconds(span[0]["start"]) != origin):
        raise malformed("span_origin_ms")
    return {
        "currency": dict(asset),
        "read_at": timestamp(now),
        "whole_since": None if whole is None else timestamp(whole),
        "hours": periods("hours", 172, HOUR),
        "days": periods("days", 366, DAY),
        "span": {
            "from": None if origin is None else timestamp(origin),
            "bucket_ms": width,
            "buckets": span,
        },
    }


def trading_summary(history: Mapping, range: str) -> dict:
    if range not in TRADING_RANGES:
        raise ValueError("Unknown trading range")
    now = milliseconds(history["read_at"])
    whole_at = (
        None if history["whole_since"] is None else milliseconds(history["whole_since"])
    )
    if range == "All":
        origin = (
            now - now % DAY
            if history["span"]["from"] is None
            else milliseconds(history["span"]["from"])
        )
        width = history["span"]["bucket_ms"]
        if type(width) is not int or width < DAY or width % DAY or origin > now:
            raise ValueError("Invalid span")
        while True:
            back = (
                0
                if whole_at is None or whole_at >= origin
                else (origin - whole_at + width - 1) // width
            )
            start = origin - back * width
            size = (now - start) // width + 1
            if size <= 256:
                break
            width *= 2
        periods = history["span"]["buckets"]
    else:
        width, count, name = {
            "1D": (HOUR, 24, "hours"),
            "1W": (4 * HOUR, 42, "hours"),
            "1M": (DAY, 30, "days"),
            "3M": (DAY, 90, "days"),
            "1Y": (DAY, 365, "days"),
        }[range]
        start = (now - count * width) // width * width
        size = count + 1
        periods = history[name]
    fields = ("volume", "fees", "closed_pnl", "funding")
    tallies = [
        {**dict.fromkeys(fields, 0), "fills": 0, "unstated": 0}
        for _ in __import__("builtins").range(size)
    ]
    decimals = history["currency"]["decimals"]
    for period in periods:
        index = (milliseconds(period["start"]) - start) // width
        if not 0 <= index < size:
            continue
        tally = tallies[index]
        for field in fields:
            raw = pm.ratio(period[field]) * 10**decimals
            if raw.denominator != 1:
                raise ValueError("History amount exceeds collateral precision")
            tally[field] += raw.numerator
        tally["fills"] += period["fills"]
        tally["unstated"] += period["unstated_fills"]
        if tally["fills"] > MAX_SAFE_INTEGER:
            raise ValueError("Fill count exceeds the public numeric range")
    whole = (
        0
        if whole_at is None or whole_at < start
        else min(size, (whole_at - start) // width + 1)
    )
    stated = whole
    for index, tally in enumerate(tallies):
        if tally["unstated"] and index >= stated:
            stated = index + 1
    total = lambda field, at: sum(t[field] for t in tallies[at:])
    money = lambda atoms: pm.scaled(atoms, decimals)
    boundary = lambda at: None if at == 0 else timestamp(start + at * width)
    result = {
        "range": range,
        "currency": dict(history["currency"]),
        "from": timestamp(start),
        "to": history["read_at"],
        "bucket_ms": width,
        "counted_from": boundary(whole),
        "pnl_from": boundary(stated),
        "volume": money(total("volume", whole)) if whole < size else None,
        "fills": total("fills", whole) if whole < size else None,
    }
    if result["fills"] is not None and result["fills"] > MAX_SAFE_INTEGER:
        raise ValueError("Fill count exceeds the public numeric range")
    for field in ("fees", "closed_pnl", "funding"):
        result[field] = money(total(field, stated)) if stated < size else None
    result["pnl"] = (
        money(
            total("closed_pnl", stated)
            - total("fees", stated)
            + total("funding", stated)
        )
        if stated < size
        else None
    )
    cumulative = 0
    buckets = []
    for index, tally in enumerate(tallies):
        pnl = tally["closed_pnl"] - tally["fees"] + tally["funding"]
        if index >= stated:
            cumulative += pnl
        buckets.append(
            {
                "at": timestamp(start + index * width),
                "volume": money(tally["volume"]) if index >= whole else None,
                "fills": tally["fills"] if index >= whole else None,
                "pnl": money(pnl) if index >= stated else None,
                "cumulative_pnl": money(cumulative) if index >= stated else None,
            }
        )
    result["buckets"] = buckets
    return result


def trades(markets, fills, positions, leverage=None):
    by_market = {}
    unplaced = []
    done = []
    told = set()
    ended = set()
    latest = {}

    def start(market, side, complete, opened, opening, isolated):
        return {
            "market": market,
            "units": pm.units_of_market(market),
            "side": side,
            "complete": complete,
            "opened_at": opened,
            "opening": opening,
            "isolated": isolated,
            "aside": 0,
            "fills": [],
            "last_fill": -1,
            "held": 0,
            "most": 0,
            "open_lots": 0,
            "open_cost": 0,
            "closed_lots": 0,
            "closed_value": 0,
            "realized": 0,
            "fees": 0,
            "funding": 0,
            "status": "open",
            "closed_at": None,
            "close_lost": False,
        }

    def grow(trade, lots, price, margin):
        trade["held"] += lots if trade["side"] == "long" else -lots
        trade["open_lots"] += lots
        trade["open_cost"] += lots * price
        if trade["isolated"] is True:
            trade["aside"] += margin
        trade["most"] = max(abs(trade["held"]), trade["most"])

    missing = object()

    def finish(trade, live, setting):
        u = trade["units"]
        engine = None if live is None else live["trade"]
        realized = (
            trade["realized"]
            if engine is None
            else pm.atoms_of_money(engine["realized_pnl"], u)
        )
        fees = (
            trade["fees"]
            if engine is None
            else pm.atoms_of_money(engine["fees_paid"], u)
        )
        funding = (
            trade["funding"]
            if engine is None
            else pm.atoms_of_money(engine["funding_received"], u)
        )
        unrealized = (
            None if live is None else pm.atoms_of_money(live["unrealized_pnl"], u)
        )
        whole = trade["complete"] and not trade["close_lost"]
        margin = (
            None
            if trade["status"] == "open"
            or not whole
            or trade["isolated"] is None
            or not trade["isolated"]
            and setting is missing
            else pm.trade_margin(
                trade["market"],
                trade["open_cost"],
                trade["aside"] if trade["isolated"] else None,
                setting,
            )
        )
        returned = (
            None
            if margin is None
            else pm.return_on_margin_hundredths(
                realized + funding - fees, margin["atoms"]
            )
        )
        average = lambda value, lots: (
            "0"
            if not lots
            else pm.scaled(
                pm.div_round(value * u.lots_per_unit, lots, "half-up"), u.decimals
            )
        )
        return {
            "id": (trade["fills"][0]["id"] if trade["fills"] else "")
            + ":"
            + trade["side"],
            "market": trade["market"]["id"],
            "symbol": trade["market"]["symbol"],
            "side": trade["side"],
            "status": trade["status"],
            "opened_at": (
                engine["opened_at"] if engine is not None else trade["opened_at"]
            ),
            "closed_at": trade["closed_at"],
            "size": pm.size_of_lots(trade["most"], u),
            "entry_price": average(trade["open_cost"], trade["open_lots"]),
            "exit_price": (
                None
                if not trade["closed_lots"]
                else average(trade["closed_value"], trade["closed_lots"])
            ),
            "closed_size": pm.size_of_lots(trade["closed_lots"], u),
            "realized_pnl": pm.money_of_atoms(realized, u),
            "unrealized_pnl": (
                None if unrealized is None else pm.money_of_atoms(unrealized, u)
            ),
            "fees": pm.money_of_atoms(fees, u),
            "funding": pm.money_of_atoms(funding, u),
            "net_pnl": (
                None
                if trade["status"] == "open"
                and unrealized is None
                or trade["close_lost"]
                else pm.money_of_atoms(realized + (unrealized or 0) + funding - fees, u)
            ),
            "margin_mode": (
                None
                if trade["isolated"] is None
                else "isolated" if trade["isolated"] else "cross"
            ),
            "return_on_margin_percent": (
                None if returned is None else pm.scaled(returned, 2)
            ),
            "return_leverage": (
                None if returned is None or margin is None else margin["leverage"]
            ),
            "complete": whole,
            "counts_from_open": (trade["complete"] or engine is not None)
            and not trade["close_lost"],
            "fills": trade["fills"],
        }

    def from_position(market, position):
        u = pm.units_of_market(market)
        engine = position["trade"]
        amounts = {
            name: 0 if engine is None else pm.atoms_of_money(engine[field], u)
            for name, field in (
                ("realized", "realized_pnl"),
                ("fees", "fees_paid"),
                ("funding", "funding_received"),
            )
        }
        unrealized = pm.atoms_of_money(position["unrealized_pnl"], u)
        return {
            "id": f"position:{market['id']}",
            "market": market["id"],
            "symbol": market["symbol"],
            "side": position["side"],
            "status": "open",
            "opened_at": None if engine is None else engine["opened_at"],
            "closed_at": None,
            "size": position["size"],
            "entry_price": position["entry_price"],
            "exit_price": None,
            "closed_size": "0",
            "realized_pnl": pm.money_of_atoms(amounts["realized"], u),
            "unrealized_pnl": pm.money_of_atoms(unrealized, u),
            "fees": pm.money_of_atoms(amounts["fees"], u),
            "funding": pm.money_of_atoms(amounts["funding"], u),
            "net_pnl": pm.money_of_atoms(
                amounts["realized"] + unrealized + amounts["funding"] - amounts["fees"],
                u,
            ),
            "margin_mode": position["margin_mode"],
            "return_on_margin_percent": None,
            "return_leverage": None,
            "complete": False,
            "counts_from_open": engine is not None,
            "fills": [],
        }

    for fill in fills:
        market = next((m for m in markets if m["id"] == fill["market"]), None)
        if fill["outcome"] is None or market is None:
            unplaced.append(fill)
            continue
        entry = by_market.setdefault(fill["market"], {"market": market, "kept": []})
        entry["kept"].append(fill)
    for market_id, entry in by_market.items():
        market = entry["market"]
        u = pm.units_of_market(market)
        setting = (
            missing
            if leverage is None
            else leverage.get(str(market_id), leverage.get(market_id))
        )
        position = next((p for p in positions or [] if p["market"] == market_id), None)
        current = None
        last_id = 0

        def opened(trade):
            if trade["opening"] is not None:
                latest[market_id] = max(
                    latest.get(market_id, -1), int(trade["opening"])
                )

        for fill in sorted(entry["kept"], key=lambda f: int(f["id"])):
            outcome = fill["outcome"]
            last_id = int(fill["id"])
            lots = pm.lots_of_size(fill["size"], u) or 0
            price = pm.atoms_of_price(fill["price"], u) or 0
            signed = lots if fill["side"] == "buy" else -lots
            before = (
                0
                if outcome["before"] is None
                else (pm.lots_of_size(outcome["before"]["size"], u) or 0)
                * (1 if outcome["before"]["side"] == "long" else -1)
            )
            after = before + signed
            fee = pm.atoms_of_money(outcome["fee"], u) + pm.atoms_of_money(
                outcome.get("builder_fee", "0"), u
            )
            margin = pm.atoms_of_money(fill["isolated_margin"], u)
            if before == 0:
                current = start(
                    market,
                    "long" if signed > 0 else "short",
                    True,
                    fill["time"],
                    fill["id"],
                    margin > 0,
                )
            elif current is None:
                current = start(
                    market,
                    "long" if before > 0 else "short",
                    False,
                    None,
                    outcome["opened_fill_id"],
                    None,
                )
                grow(
                    current,
                    abs(before),
                    pm.atoms_of_price(outcome["before"]["entry_price"], u) or 0,
                    0,
                )
            trade = current
            trade["fills"].append(fill)
            trade["last_fill"] = last_id
            opened(trade)
            if before != 0:
                trade["funding"] = pm.atoms_of_money(outcome["funding"], u)
            if before == 0 or (before > 0) == (signed > 0):
                grow(trade, lots, price, margin)
                trade["fees"] += fee
                continue
            closing = abs(before) if after == 0 or (after > 0) != (before > 0) else lots
            closing_fee = fee * closing // lots
            trade["held"] -= closing if trade["side"] == "long" else -closing
            trade["closed_lots"] += closing
            trade["closed_value"] += closing * price
            trade["realized"] += pm.atoms_of_money(outcome["closed_pnl"], u)
            trade["fees"] += closing_fee
            if closing < abs(before):
                continue
            trade["status"] = (
                "liquidated" if fill["kind"] == "liquidation" else "closed"
            )
            trade["closed_at"] = fill["time"]
            done.append((False, last_id, finish(trade, None, setting)))
            if trade["opening"] is not None:
                ended.add(trade["opening"])
            current = None
            if after != 0:
                current = start(
                    market,
                    "long" if after > 0 else "short",
                    True,
                    fill["time"],
                    fill["id"],
                    margin > 0,
                )
                current["fills"].append(fill)
                current["last_fill"] = last_id
                opened(current)
                grow(current, abs(after), price, margin)
                current["fees"] += fee - closing_fee
        if current is not None:
            live = None
            same = False
            if position is not None and position["side"] == current["side"]:
                named = position["trade"]
                same = (
                    (
                        current["opening"] is None
                        and (pm.lots_of_size(position["size"], u) or 0)
                        == abs(current["held"])
                    )
                    if named is None
                    else current["opening"] is not None
                    and named["opened_fill_id"] == current["opening"]
                )
                if same:
                    told.add(market_id)
                    if (
                        named is not None
                        and int(named["last_fill_id"]) >= current["last_fill"]
                    ):
                        live = position
            newer = None if position is None else position["trade"]
            if (
                market_id not in told
                and newer is not None
                and (
                    current["opening"] is None
                    or int(newer["opened_fill_id"]) > int(current["opening"])
                )
            ):
                current["status"] = "closed"
                current["close_lost"] = True
                done.append((False, last_id, finish(current, None, setting)))
            else:
                done.append((True, last_id, finish(current, live, setting)))
    for position in positions or []:
        market = next((m for m in markets if m["id"] == position["market"]), None)
        if market is None or position["market"] in told:
            continue
        named = position["trade"]
        closed = (
            position["market"] in by_market
            if named is None
            else named["opened_fill_id"] in ended
            or int(named["opened_fill_id"]) < latest.get(position["market"], -1)
        )
        if not closed:
            done.append((True, -1, from_position(market, position)))
    done.sort(key=lambda item: (not item[0], -item[1]))
    return {"trades": [item[2] for item in done], "unplaced": unplaced}
