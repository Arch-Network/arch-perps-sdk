from __future__ import annotations

import re
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Mapping, Callable

PPM = 1_000_000


def ratio(value: str) -> Fraction:
    if not isinstance(value, str) or not re.fullmatch(
        r"-?(?:\d+(?:\.\d*)?|\.\d+)", value.strip()
    ):
        raise ValueError("Expected a decimal string without an exponent")
    return Fraction(value.strip())


def available(free_collateral: str) -> str:
    return "0" if ratio(free_collateral) <= 0 else free_collateral


def div_round(n: int, d: int, rounding: str = "floor") -> int:
    if d <= 0:
        raise ValueError("Denominator must be positive")
    if rounding == "floor":
        return n // d
    if rounding == "ceil":
        return -(-n // d)
    if rounding == "half-up":
        return (1 if n >= 0 else -1) * ((abs(n) * 2 + d) // (2 * d))
    raise ValueError("Unknown rounding")


def scaled(value: int, decimals: int) -> str:
    sign = "-" if value < 0 else ""
    text = str(abs(value)).zfill(decimals + 1)
    if not decimals:
        return sign + text
    return sign + (text[:-decimals] + "." + text[-decimals:]).rstrip("0").rstrip(".")


def decimal(value: Fraction | int, places: int = 6, rounding: str = "half-up") -> str:
    value = Fraction(value)
    return scaled(
        div_round(value.numerator * 10**places, value.denominator, rounding), places
    )


def amount_atoms(value: str, decimals: int, *, positive: bool = True) -> int:
    parsed = ratio(value) * 10**decimals
    if (
        parsed.denominator != 1
        or (parsed <= 0 if positive else parsed < 0)
        or parsed > 2**64 - 1
    ):
        raise ValueError("Amount is out of range or exceeds collateral precision")
    return parsed.numerator


@dataclass(frozen=True)
class MarketUnits:
    lots_per_unit: int
    decimals: int
    size_decimals: int


def market_units(lots_per_unit: int, decimals: int) -> MarketUnits | None:
    if lots_per_unit <= 0:
        return None
    for places in range(19):
        if 10**places % lots_per_unit == 0:
            return MarketUnits(lots_per_unit, decimals, places)
    return None


def units_of_market(market: Mapping) -> MarketUnits:
    lot = ratio(market["lot_size"])
    if lot <= 0 or lot.numerator != 1:
        raise ValueError("Market lot size is not an inverse integer")
    units = market_units(lot.denominator, market["collateral"]["decimals"])
    if units is None:
        raise ValueError("Market lot has no exact decimal representation")
    return units


def size_of_lots(lots: int, units: MarketUnits) -> str:
    return scaled(
        lots * 10**units.size_decimals // units.lots_per_unit, units.size_decimals
    )


def lots_per_unit_of(lot_size: str) -> int | None:
    try:
        lot = ratio(lot_size)
        return lot.denominator if lot > 0 and lot.numerator == 1 else None
    except ValueError:
        return None


def lots_of_size(size: str, units: MarketUnits) -> int | None:
    try:
        value = ratio(size)
        return int(value * units.lots_per_unit) if value >= 0 else None
    except ValueError:
        return None


def price_of_atoms(atoms: int, units: MarketUnits) -> str:
    return scaled(atoms * units.lots_per_unit, units.decimals)


def atoms_of_price(
    price: str, units: MarketUnits, rounding: str = "half-up"
) -> int | None:
    try:
        value = ratio(price)
        return (
            div_round(
                value.numerator * 10**units.decimals,
                value.denominator * units.lots_per_unit,
                rounding,
            )
            if value >= 0
            else None
        )
    except ValueError:
        return None


def money_of_atoms(atoms: int, units: MarketUnits) -> str:
    return scaled(atoms, units.decimals)


def atoms_of_money(amount: str, units: MarketUnits) -> int:
    value = ratio(amount) * 10**units.decimals
    if value.denominator != 1:
        raise ValueError("Read amount is not an exact number of atoms")
    return value.numerator


def ppm_ceil(amount: int, ppm: int) -> int:
    return div_round(amount * ppm, PPM, "ceil")


def average_price(fills: list[dict], units: MarketUnits) -> str:
    lots = sum(fill["lots"] for fill in fills)
    return (
        "0"
        if not lots
        else scaled(
            div_round(
                sum(f["lots"] * f["price"] for f in fills) * units.lots_per_unit,
                lots,
                "half-up",
            ),
            units.decimals,
        )
    )


def max_leverage_hundredths(initial_margin_ppm: int) -> int:
    return 0 if initial_margin_ppm <= 0 else PPM * 100 // initial_margin_ppm


def leverage_hundredths(leverage: str, initial_margin_ppm: int) -> dict:
    try:
        value = ratio(leverage) * 100
    except ValueError:
        return {"ok": False, "reason": "malformed"}
    if value <= 0 or value.denominator != 1:
        return {"ok": False, "reason": "malformed"}
    if value < 100:
        return {"ok": False, "reason": "below-min"}
    if value > max_leverage_hundredths(initial_margin_ppm):
        return {"ok": False, "reason": "above-max"}
    return {"ok": True, "hundredths": value.numerator}


def leverage_ppm(hundredths: int) -> int:
    return div_round(100 * PPM, hundredths, "ceil")


def cross_initial_ppm_of(initial_margin_ppm: int, hundredths: int | None) -> int:
    return (
        initial_margin_ppm
        if hundredths is None
        else max(initial_margin_ppm, leverage_ppm(hundredths))
    )


def _ppm(percent: str) -> int:
    return amount_atoms(percent, 4, positive=False)


def order_lots(size: str, units: MarketUnits, maximum: int) -> dict:
    lots = lots_of_size(size, units)
    if lots is None:
        return {"ok": False, "reason": "malformed"}
    if not lots:
        return {"ok": False, "reason": "zero"}
    return (
        {"ok": False, "reason": "above-max"}
        if lots > maximum
        else {"ok": True, "lots": lots}
    )


def order_size(market: Mapping, typed: str) -> dict:
    units = units_of_market(market)
    result = order_lots(typed, units, lots_of_size(market["max_order_size"], units))
    return (
        {"ok": True, "size": size_of_lots(result["lots"], units)}
        if result["ok"]
        else result
    )


def notional(market: Mapping, size: str, price: str) -> str:
    units = units_of_market(market)
    lots, atoms = lots_of_size(size, units), atoms_of_price(price, units)
    if lots is None or atoms is None:
        raise ValueError("Invalid size or price")
    return scaled(lots * atoms, units.decimals)


def initial_margin(market, size, price, leverage=None):
    units = units_of_market(market)
    return scaled(
        ppm_ceil(
            atoms_of_money(notional(market, size, price), units),
            _cross_rate(market, leverage),
        ),
        units.decimals,
    )


def worst_price_atoms(
    side: str, reference: Fraction, slippage: Fraction, units: MarketUnits
) -> int:
    if isinstance(reference, dict):
        reference = Fraction(reference["n"], reference["d"])
    if isinstance(slippage, dict):
        slippage = Fraction(slippage["n"], slippage["d"])
    factor = max(Fraction(), 1 + (slippage / 100 if side == "buy" else -slippage / 100))
    value = reference * factor * 10**units.decimals / units.lots_per_unit
    return div_round(
        value.numerator, value.denominator, "floor" if side == "buy" else "ceil"
    )


def worst_price(
    market: Mapping, side: str, reference_price: str, slippage_percent: str
) -> str:
    units = units_of_market(market)
    reference, slip = ratio(reference_price), ratio(slippage_percent)
    if reference <= 0 or slip < 0:
        raise ValueError("Price and slippage must be nonnegative")
    return price_of_atoms(worst_price_atoms(side, reference, slip, units), units)


def quoted_price(market, side, size, source=None):
    return None if source is None else source.price_at(side, size)


def _notional_size(market, lots, price, bound=None):
    units = units_of_market(market)
    if lots <= 0:
        return {"ok": False, "reason": "below-lot"}
    if lots > lots_of_size(market["max_order_size"], units):
        return {"ok": False, "reason": "above-max"}
    return {
        "ok": True,
        "size": size_of_lots(lots, units),
        "price": price,
    }


def size_for_notional(market, value, price):
    units = units_of_market(market)
    try:
        atoms = ratio(value) * 10**units.decimals
        if atoms < 0:
            raise ValueError()
    except ValueError:
        return {"ok": False, "reason": "malformed"}
    if not int(atoms):
        return {"ok": False, "reason": "zero"}
    per_lot = atoms_of_price(price, units) if price is not None else 0
    if per_lot is None:
        raise ValueError("Invalid price")
    if not per_lot:
        return {"ok": False, "reason": "no-price"}
    return _notional_size(market, int(atoms) // per_lot, price, "lot")


def quoted_size_for_notional(market, side, value, source=None):
    units = units_of_market(market)
    try:
        atoms = ratio(value) * 10**units.decimals
        if atoms < 0:
            raise ValueError()
    except ValueError:
        return {"ok": False, "reason": "malformed"}
    atoms = int(atoms)
    if not atoms:
        return {"ok": False, "reason": "zero"}
    if source is None:
        return {"ok": False, "reason": "no-price"}
    cap = lots_of_size(source.max_size, units)
    if cap is None:
        raise ValueError("Invalid curve size")
    price_at = lambda lots: source.price_at(side, size_of_lots(lots, units))
    cap_price = price_at(cap)
    if cap_price is None:
        return {"ok": False, "reason": "no-price"}
    full = source.bounds(side, 1, cap)
    if full is not None and cap * atoms_of_price(full["high"], units) < atoms:
        above = atoms // atoms_of_price(full["high"], units) > lots_of_size(
            market["max_order_size"], units
        )
        return {"ok": False, "reason": "above-max" if above else "no-price"}

    def fits(lots):
        price = price_at(lots)
        return price is not None and lots * atoms_of_price(price, units) <= atoms

    def could_fit(low, high):
        prices = source.bounds(side, low, high)
        return (
            prices is not None and low * atoms_of_price(prices["low"], units) <= atoms
        )

    lots = _curve_lots(cap, fits, could_fit)
    if lots == 0:
        return {"ok": False, "reason": "below-lot"}
    price = price_at(lots)
    return (
        {"ok": False, "reason": "no-price"}
        if price is None
        else _notional_size(market, lots, price)
    )


def isolated_margin_atoms(side, lots, price, mark, leverage, initial_margin_ppm):
    try:
        value = ratio(leverage)
    except ValueError:
        return {"ok": False, "reason": "malformed"}
    if value <= 0:
        return {"ok": False, "reason": "malformed"}
    if value * 100 > max_leverage_hundredths(initial_margin_ppm):
        return {"ok": False, "reason": "above-max"}
    given_up = max(0, price - mark if side == "buy" else mark - price) * lots
    return {
        "ok": True,
        "atoms": div_round(lots * mark * value.denominator, value.numerator, "ceil")
        + given_up,
        "slippage_atoms": given_up,
    }


def isolated_margin(market, side, size, price, leverage):
    units = units_of_market(market)
    result = isolated_margin_atoms(
        side,
        lots_of_size(size, units),
        atoms_of_price(price, units),
        atoms_of_price(market["mark_price"], units),
        leverage,
        _ppm(market["initial_margin_percent"]),
    )
    if not result["ok"]:
        raise ValueError(result["reason"])
    return scaled(result["atoms"], units.decimals)


def max_isolated_lots(
    side, free, price, mark, leverage, initial_margin_ppm, fee_ppm, fee_price
):
    check = isolated_margin_atoms(side, 1, price, mark, leverage, initial_margin_ppm)
    if not check["ok"]:
        return check
    value = ratio(leverage)
    loss = max(0, price - mark if side == "buy" else mark - price)
    per_lot = (
        mark * value.denominator + loss * value.numerator
    ) * PPM + fee_price * fee_ppm * value.numerator
    fits = lambda budget: (
        0 if budget <= 0 or per_lot <= 0 else budget * value.numerator * PPM // per_lot
    )
    lots = fits(free)
    cost = (
        div_round(lots * mark * value.denominator, value.numerator, "ceil")
        + lots * loss
        + ppm_ceil(lots * fee_price, fee_ppm)
    )
    return {"ok": True, "lots": lots if cost <= free else fits(free - 1)}


def liquidation_price_atoms(side, lots, cost, margin, maintenance_margin_ppm):
    held = margin - cost if side == "buy" else margin + cost
    if side == "buy":
        owed = -held * PPM
        return (
            None
            if owed <= 0
            else div_round(owed, lots * (PPM - maintenance_margin_ppm), "ceil")
        )
    return (
        0
        if held <= 0
        else div_round(held * PPM, lots * (PPM + maintenance_margin_ppm), "floor")
    )


def liquidation_price(market, side, size, entry_price, margin):
    units = units_of_market(market)
    lots = lots_of_size(size, units)
    if not lots:
        return None
    result = liquidation_price_atoms(
        side,
        lots,
        lots * atoms_of_price(entry_price, units),
        atoms_of_money(margin, units),
        _ppm(market["maintenance_margin_percent"]),
    )
    return None if result is None else price_of_atoms(result, units)


def open_liquidation_price(market, side, size, fill_price, leverage):
    return liquidation_price(
        market,
        side,
        size,
        fill_price,
        isolated_margin(market, side, size, fill_price, leverage),
    )


def adjusted_liquidation_price(market, position, direction, amount):
    units = units_of_market(market)
    if position["margin_mode"] != "isolated" or position["liquidation_price"] is None:
        return None
    rate = _ppm(market["maintenance_margin_percent"])
    lots = lots_of_size(position["size"], units)
    value = ratio(amount) * 10**units.decimals
    moved = value.numerator // value.denominator
    if lots <= 0 or moved < 0:
        return None
    delta = moved * PPM * (1 if direction == "add" else -1)
    now = atoms_of_price(position["liquidation_price"], units)
    long = position["side"] == "long"
    per_lot = lots * (PPM - rate if long else PPM + rate)
    price = div_round(
        now * per_lot - delta if long else now * per_lot + delta,
        per_lot,
        "ceil" if long else "floor",
    )
    return None if long and price <= 0 else price_of_atoms(max(0, price), units)


def max_size(market, free_collateral, price, side=None, leverage=None):
    units = units_of_market(market)
    maximum = lots_of_size(market["max_order_size"], units)
    initial = _cross_rate(market, leverage)
    fee = _ppm(market.get("taker_fee_percent") or "0")
    free = ratio(free_collateral) * 10**units.decimals
    atoms = free.numerator // free.denominator
    per_price = atoms_of_price(price, units)
    if per_price is None:
        raise ValueError("Invalid price")
    mark = per_price if side is None else atoms_of_price(market["mark_price"], units)
    loss = (
        0 if side is None else per_price - mark if side == "buy" else mark - per_price
    )
    per_lot = mark * initial + loss * PPM + per_price * fee
    fits = lambda budget: (
        0
        if budget <= 0
        else maximum if per_lot <= 0 else min(maximum, budget * PPM // per_lot)
    )
    lots = fits(atoms)
    cost = (
        ppm_ceil(lots * mark, initial) + lots * loss + ppm_ceil(lots * per_price, fee)
    )
    return size_of_lots(lots if cost <= atoms else fits(atoms - 1), units)


def max_isolated_size(
    market, free_collateral, side, price, leverage, quoted_price=None
):
    units = units_of_market(market)
    worst = atoms_of_price(price, units)
    quoted = atoms_of_price(quoted_price or price, units)
    value = max_isolated_lots(
        side,
        int(ratio(free_collateral) * 10**units.decimals),
        worst,
        atoms_of_price(market["mark_price"], units),
        leverage,
        _ppm(market["initial_margin_percent"]),
        _ppm(market.get("taker_fee_percent") or "0"),
        max(worst, quoted),
    )
    if not value["ok"]:
        raise ValueError(value["reason"])
    return size_of_lots(
        min(value["lots"], lots_of_size(market["max_order_size"], units)), units
    )


def max_market_size(
    market, free_collateral, side, slippage_percent, margin, source=None
):
    def fits_at(quoted, fee_quote=None):
        fee_quote = quoted if fee_quote is None else fee_quote
        worst = worst_price(market, side, quoted, slippage_percent)
        fee_at = (
            worst_price(market, "buy", fee_quote, slippage_percent)
            if side == "sell"
            else fee_quote
        )
        return (
            max_size(market, free_collateral, worst, side, margin.get("leverage"))
            if margin["mode"] == "cross"
            else max_isolated_size(
                market, free_collateral, side, worst, margin["leverage"], fee_at
            )
        )

    if source is None:
        return "0"
    units = units_of_market(market)
    cap = lots_of_size(source.max_size, units)
    if cap is None:
        raise ValueError("Invalid curve size")

    def fits(lots):
        size = size_of_lots(lots, units)
        price = source.price_at(side, size)
        return price is not None and ratio(size) <= ratio(fits_at(price))

    def could_fit(low, high):
        prices = source.bounds(side, low, high)
        return prices is not None and ratio(size_of_lots(low, units)) <= ratio(
            fits_at(prices["low"] if side == "buy" else prices["high"], prices["low"])
        )

    return size_of_lots(_curve_lots(cap, fits, could_fit), units)


def limit_price(market, side, typed):
    units = units_of_market(market)
    value = atoms_of_price(typed, units, "floor" if side == "buy" else "ceil")
    return None if not value else price_of_atoms(value, units)


def mid_price(market):
    if market.get("bid") is None or market.get("ask") is None:
        return None
    units = units_of_market(market)
    bid, ask = atoms_of_price(market["bid"], units), atoms_of_price(
        market["ask"], units
    )
    return (
        None
        if bid <= 0 or ask < bid
        else price_of_atoms(div_round(bid + ask, 2, "half-up"), units)
    )


def spread(market):
    if market.get("bid") is None or market.get("ask") is None:
        return None
    units = units_of_market(market)
    bid, ask = atoms_of_price(market["bid"], units), atoms_of_price(
        market["ask"], units
    )
    return None if ask < bid else price_of_atoms(ask - bid, units)


def spread_percent(market):
    if market.get("bid") is None or market.get("ask") is None:
        return None
    units = units_of_market(market)
    bid, ask, index = (
        atoms_of_price(market[k], units) for k in ("bid", "ask", "index_price")
    )
    return (
        None
        if index <= 0 or ask < bid
        else scaled(div_round((ask - bid) * 1_000_000, index, "ceil"), 4)
    )


def funding_seconds_left(at_ms):
    return (3_600_000 - int(at_ms) % 3_600_000) // 1000


def close_size(market, size):
    return (
        market["max_order_size"]
        if ratio(size) > ratio(market["max_order_size"])
        else size
    )


def size_share_percent(size, largest):
    try:
        value, maximum = ratio(size), ratio(largest)
    except ValueError:
        return None
    return None if value < 0 or maximum <= 0 else min(100, int(value * 100 / maximum))


def slippage_percent(market, side, size, source=None):
    units = units_of_market(market)
    price = quoted_price(market, side, size, source)
    if price is None or source is None:
        return None
    mid = 2 * atoms_of_price(source.midpoint, units)
    if mid == 0:
        return None
    twice = 2 * atoms_of_price(price, units)
    past = twice - mid if side == "buy" else mid - twice
    return scaled(0 if past <= 0 else div_round(past * 1000000, mid, "ceil"), 4)


def taker_fee(market, size, price):
    if market.get("taker_fee_percent") is None:
        return None
    units = units_of_market(market)
    return scaled(
        ppm_ceil(
            atoms_of_money(notional(market, size, price), units),
            _ppm(market["taker_fee_percent"]),
        ),
        units.decimals,
    )


def _cross_rate(market, leverage):
    own = _ppm(market["initial_margin_percent"])
    if leverage is None:
        return own
    value = ratio(leverage) * 100
    if value <= 0 or value.denominator != 1:
        raise ValueError("Leverage needs at most two decimals")
    return max(own, leverage_ppm(value.numerator))


def margin_behind_atoms(position, cost, initial_margin_ppm, set_hundredths):
    if not position["isolated"]:
        return ppm_ceil(cost, cross_initial_ppm_of(initial_margin_ppm, set_hundredths))
    if position["settled_pnl"] is None:
        return None
    return max(
        position["margin"] - position["settled_pnl"], ppm_ceil(cost, initial_margin_ppm)
    )


def trade_margin(market, cost, aside, leverage):
    least = ppm_ceil(cost, _ppm(market["initial_margin_percent"]))
    if aside is not None:
        return {"atoms": max(aside, least), "leverage": None}
    if leverage is None:
        return {"atoms": least, "leverage": market["max_leverage"]}
    try:
        value = ratio(leverage) * 100
    except ValueError:
        return None
    if value <= 0 or value.denominator != 1:
        return None
    asked = leverage_ppm(value.numerator)
    return (
        {"atoms": ppm_ceil(cost, asked), "leverage": scaled(value.numerator, 2)}
        if asked > _ppm(market["initial_margin_percent"])
        else {"atoms": least, "leverage": market["max_leverage"]}
    )


def return_on_margin_hundredths(pnl, margin):
    return None if margin <= 0 else div_round(pnl * 10_000, margin, "half-up")


def open_interest_share(market):
    long, short = ratio(market["long_open_interest"]), ratio(
        market["short_open_interest"]
    )
    if long < 0 or short < 0:
        raise ValueError("Negative open interest")
    if long + short == 0:
        return None
    value = long * 100 / (long + short)
    share = max(
        1 if long > 0 else 0,
        min(
            99 if short > 0 else 100,
            div_round(value.numerator, value.denominator, "half-up"),
        ),
    )
    return {"long_percent": str(share), "short_percent": str(100 - share)}


def reverse(market, position):
    units = units_of_market(market)
    lots = lots_of_size(position["size"], units)
    if lots == 0:
        return {"ok": False, "reason": "flat"}
    if position["margin_mode"] == "isolated":
        return {"ok": False, "reason": "isolated"}
    if lots > lots_of_size(market["max_order_size"], units):
        return {"ok": False, "reason": "above-max"}
    return {
        "ok": True,
        "side": "sell" if position["side"] == "long" else "buy",
        "size": size_of_lots(lots, units),
    }


def order_fit(market, order, position, source=None):
    units = units_of_market(market)
    lots = lots_of_size(order["size"], units)
    against = (
        lots_of_size(position["size"], units)
        if position is not None
        and (position["side"] == "long") == (order["side"] == "sell")
        else 0
    )
    if order["reduce_only"]:
        if against == 0:
            return {"ok": False, "reason": "reduce-only-nothing"}
        return (
            {
                "ok": False,
                "reason": "reduce-only-above",
                "held": size_of_lots(against, units),
            }
            if order["type"] != "stop" and lots > against
            else {"ok": True}
        )
    fills = order["type"] == "market"
    if order["type"] == "limit":
        if order.get("limit_price") is None:
            fills = True
        else:
            standing = quoted_price(market, order["side"], order["size"], source)
            limit = atoms_of_price(
                order["limit_price"],
                units,
                "floor" if order["side"] == "buy" else "ceil",
            )
            if limit is None:
                raise ValueError("Invalid limit price")
            fills = standing is not None and (
                atoms_of_price(standing, units) <= limit
                if order["side"] == "buy"
                else atoms_of_price(standing, units) >= limit
            )
    if (
        position is not None
        and position["margin_mode"] == "isolated"
        and against > 0
        and lots > against
        and fills
    ):
        return {
            "ok": False,
            "reason": "isolated-flip",
            "held": size_of_lots(against, units),
        }
    return {"ok": True}


def cross_liquidation_price(market, account, order=None):
    units = units_of_market(market)
    rate = _ppm(market["maintenance_margin_percent"])
    held = next((p for p in account["positions"] if p["market"] == market["id"]), None)
    if held is not None and held["margin_mode"] != "cross":
        return {"kind": "none"}
    held_lots = (
        0
        if held is None
        else lots_of_size(held["size"], units) * (1 if held["side"] == "long" else -1)
    )
    mark = 0 if held is None else atoms_of_price(held["mark_price"], units)
    order_lots = (
        0
        if order is None
        else lots_of_size(order["size"], units) * (1 if order["side"] == "buy" else -1)
    )
    reduces = (
        held_lots != 0
        and (held_lots > 0) != (order_lots > 0)
        and abs(order_lots) <= abs(held_lots)
    )
    if order and order.get("reduce_only") and not reduces:
        return {"kind": "none"}
    at = 0 if order is None else atoms_of_price(order["price"], units)
    backing = atoms_of_money(account["free_collateral"], units) + atoms_of_money(
        account["initial_margin"], units
    )
    other = atoms_of_money(account["maintenance_margin"], units) - ppm_ceil(
        abs(held_lots) * mark, rate
    )
    at_zero = backing - other - held_lots * mark - order_lots * at
    lots = held_lots + order_lots
    if lots == 0:
        return {"kind": "none"}
    if lots > 0:
        if at_zero >= 0:
            return {"kind": "covered"}
        value = div_round(-at_zero * PPM, lots * (PPM - rate), "ceil")
    else:
        value = (
            0
            if at_zero <= 0
            else div_round(at_zero * PPM, -lots * (PPM + rate), "floor")
        )
    return {"kind": "price", "price": price_of_atoms(value, units)}


def tp_sl_trigger(market, basis, kind, typed):
    units = units_of_market(market)
    entry = ratio(basis["entry_price"])
    leverage = ratio(basis["leverage"])
    if entry <= 0 or leverage <= 0:
        raise ValueError("Positive entry and leverage required")
    rises = (basis["side"] == "long") == (kind == "take-profit")
    if "price" in typed:
        trigger = atoms_of_price(typed["price"], units)
    else:
        try:
            percent = ratio(typed["percent"])
        except ValueError:
            return {"ok": False, "reason": "malformed"}
        if percent < 0:
            return {"ok": False, "reason": "malformed"}
        value = (
            entry
            * (
                1
                + (percent / (100 * leverage) if rises else -percent / (100 * leverage))
            )
            * 10**units.decimals
            / units.lots_per_unit
        )
        trigger = (
            0
            if value <= 0
            else div_round(value.numerator, value.denominator, "half-up")
        )
    if trigger is None:
        return {"ok": False, "reason": "malformed"}
    if trigger <= 0:
        return {"ok": False, "reason": "zero"}
    reference = atoms_of_price(basis.get("reference", market["mark_price"]), units)
    if trigger <= reference if rises else trigger >= reference:
        return {
            "ok": False,
            "reason": "would-trigger",
            "fires": "above" if rises else "below",
        }
    liquidation = (
        atoms_of_price(basis["liquidation_price"], units)
        if kind == "stop-loss" and isinstance(basis.get("liquidation_price"), str)
        else None
    )
    past = liquidation is not None and (
        trigger >= liquidation if rises else trigger <= liquidation
    )
    gained = (
        (Fraction(trigger * units.lots_per_unit, 10**units.decimals) - entry)
        * (1 if basis["side"] == "long" else -1)
        * (1 if kind == "take-profit" else -1)
    )
    return {
        "ok": True,
        "trigger_price": price_of_atoms(trigger, units),
        "percent": decimal(gained * leverage * 100 / entry, 2),
        "past_liquidation": past,
    }


def tp_sl_basis(market, position, account):
    base = {"side": position["side"], "entry_price": position["entry_price"]}
    if position["margin_mode"] == "cross":
        liquidation = cross_liquidation_price(market, account)
        return {
            **base,
            "leverage": account["leverage"].get(
                str(market["id"]),
                account["leverage"].get(market["id"], market["max_leverage"]),
            ),
            "liquidation_price": liquidation.get("price"),
        }
    units = units_of_market(market)
    margin = atoms_of_money(position["margin"], units)
    if margin <= 0:
        return None
    value = (
        lots_of_size(position["size"], units)
        * ratio(position["entry_price"])
        * 10**units.decimals
        * 10_000
        / (units.lots_per_unit * margin)
    )
    leverage = div_round(value.numerator, value.denominator, "half-up")
    return (
        None
        if leverage <= 0
        else {
            **base,
            "leverage": scaled(leverage, 4),
            "liquidation_price": position["liquidation_price"],
        }
    )


def tp_sl_close_size(position, order):
    return (
        position["size"]
        if ratio(order["remaining"]) > ratio(position["size"])
        else order["remaining"]
    )


def tp_sl_pnl(market, side, size, entry_price, price):
    units = units_of_market(market)
    entry = ratio(entry_price)
    if entry <= 0:
        raise ValueError("Entry must be positive")
    value = (
        lots_of_size(size, units)
        * (
            Fraction(
                atoms_of_price(price, units) * units.lots_per_unit, 10**units.decimals
            )
            - entry
        )
        * (1 if side == "long" else -1)
        * 10**units.decimals
        / units.lots_per_unit
    )
    return scaled(value.numerator // value.denominator, units.decimals)


def tp_sl_orders(position, orders):
    closing = "sell" if position["side"] == "long" else "buy"
    own = [
        o
        for o in orders
        if o["market"] == position["market"]
        and o["type"] == "stop"
        and o["reduce_only"]
        and o["side"] == closing
        and o["trigger_direction"] is not None
    ]
    rising = "above" if position["side"] == "long" else "below"
    return {
        "take_profit": [o for o in own if o["trigger_direction"] == rising],
        "stop_loss": [o for o in own if o["trigger_direction"] != rising],
    }


def tp_sl_movable(position, order, orders):
    opening = "buy" if position["side"] == "long" else "sell"
    grows = any(
        o["market"] == position["market"]
        and o["side"] == opening
        and not o["reduce_only"]
        for o in orders
    )
    return (
        not grows
        and not order["triggered"]
        and not order["bracketed"]
        and order["limit_price"] is None
        and ratio(order["remaining"]) >= ratio(position["size"])
    )


def _held_cost(position, lots, units):
    at = lots * atoms_of_price(position["mark_price"], units)
    pnl = atoms_of_money(position["unrealized_pnl"], units)
    return at - pnl if position["side"] == "long" else at + pnl


def position_at(market, position, price):
    units = units_of_market(market)
    lots = lots_of_size(position["size"], units)
    worth = lots * atoms_of_price(price, units)
    cost = _held_cost(position, lots, units)
    pnl = worth - cost if position["side"] == "long" else cost - worth
    returned = (
        None
        if position["margin_behind"] is None
        else return_on_margin_hundredths(
            pnl, atoms_of_money(position["margin_behind"], units)
        )
    )
    return {
        "unrealized_pnl": money_of_atoms(pnl, units),
        "return_on_margin_percent": None if returned is None else scaled(returned, 2),
    }


def _earned(trade, units):
    return (
        atoms_of_money(trade["realized_pnl"], units)
        - atoms_of_money(trade["fees_paid"], units)
        + atoms_of_money(trade["funding_received"], units)
    )


def _breakeven(side, lots, cost, earned, fee, units):
    owed = cost - earned if side == "long" else cost + earned
    if side == "long" and owed <= 0:
        return {"kind": "covered"}
    if owed <= 0 or side == "long" and fee >= PPM:
        return {"kind": "never"}
    scale = lots * (PPM - fee if side == "long" else PPM + fee)
    price = div_round(owed * PPM, scale, "ceil" if side == "long" else "floor")
    return (
        {"kind": "never"}
        if price <= 0
        else {
            "kind": "price",
            "price": price_of_atoms(price, units),
            "close_fee": money_of_atoms(ppm_ceil(lots * price, fee), units),
        }
    )


def breakeven(market, position):
    if market["taker_fee_percent"] is None:
        return {"kind": "unstated", "reason": "no-fee-rate"}
    if position["trade"] is None:
        return {"kind": "unstated", "reason": "no-trade"}
    units = units_of_market(market)
    lots = lots_of_size(position["size"], units)
    return _breakeven(
        position["side"],
        lots,
        _held_cost(position, lots, units),
        _earned(position["trade"], units),
        _ppm(market["taker_fee_percent"]),
        units,
    )


def order_breakeven(market, side, size, price, position=None):
    units = units_of_market(market)
    lots = lots_of_size(size, units)
    at = atoms_of_price(price, units)
    opening = "long" if side == "buy" else "short"
    held = 0 if position is None else lots_of_size(position["size"], units)
    if position is not None and position["side"] != opening and lots <= held:
        return None
    if market["taker_fee_percent"] is None:
        return {"kind": "unstated", "reason": "no-fee-rate"}
    fee = _ppm(market["taker_fee_percent"])
    charged = ppm_ceil(lots * at, fee)
    if position is None or held == 0:
        return _breakeven(opening, lots, lots * at, -charged, fee, units)
    if position["side"] == opening:
        if position["trade"] is None:
            return {"kind": "unstated", "reason": "no-trade"}
        return _breakeven(
            opening,
            held + lots,
            _held_cost(position, held, units) + lots * at,
            _earned(position["trade"], units) - charged,
            fee,
            units,
        )
    opened = lots - held
    return _breakeven(
        opening, opened, opened * at, -(charged - charged * held // lots), fee, units
    )


@dataclass(frozen=True)
class OrderPrices:
    max_size: str
    midpoint: str
    price_at: Callable[[str, str], str | None]
    bounds: Callable[[str, int, int], dict | None]


def _curve_lots(cap, fits, could_fit):
    def search(low, high):
        if high < low or not could_fit(low, high):
            return 0
        if fits(high):
            return high
        if high == low:
            return 0
        mid = (low + high) // 2
        upper = search(mid + 1, high - 1)
        return search(low, mid) if upper == 0 else upper

    return search(1, cap)


def maker_order_prices(market, snapshot):
    import math

    model = snapshot.get("model")
    maximum = snapshot.get("max_size")
    if (
        model is None
        or maximum is None
        or snapshot["market"] != market["id"]
        or snapshot.get("lot_size") != market["lot_size"]
    ):
        return None
    units = units_of_market(market)
    cap = lots_of_size(maximum, units)
    if cap is None or cap <= 0:
        return None

    def curve(size):
        value = size * model["mid"]
        impact = model["bps_per_100k"] * value / 100000 + model["impact_k"] * math.sqrt(
            value
        )
        return model["mid"] * (1 + (model["buy_bps"] + impact) / 10000), model[
            "mid"
        ] * (1 - (model["sell_bps"] + impact) / 10000)

    points = [float(market["lot_size"]), float(maximum)]
    turning = 0
    if model["bps_per_100k"] * model["impact_k"] < 0:
        turning = (
            (-model["impact_k"] / (2 * model["bps_per_100k"] / 100000)) ** 2
            / model["mid"]
            * units.lots_per_unit
        )
        if 1 < turning < cap:
            points.append(turning / units.lots_per_unit)
    for size in points:
        buy, sell = curve(size)
        if not math.isfinite(buy) or not math.isfinite(sell) or buy < sell or sell <= 0:
            return None

    def price_at(side, size):
        lots = lots_of_size(size, units)
        if lots is None or lots == 0 or lots > cap:
            return None
        buy, sell = curve(float(size_of_lots(lots, units)))
        atoms = atoms_of_price(
            format(buy if side == "buy" else sell, ".12f"),
            units,
            "ceil" if side == "buy" else "floor",
        )
        return None if atoms is None or atoms <= 0 else price_of_atoms(atoms, units)

    def bounds(side, low, high):
        ends = [
            price_at(side, size_of_lots(low, units)),
            price_at(side, size_of_lots(high, units)),
        ]
        if None in ends:
            return None
        if low < turning < high:
            for lots in (math.floor(turning), math.ceil(turning)):
                price = price_at(side, size_of_lots(lots, units))
                if price is not None:
                    ends.append(price)
        return {"low": min(ends, key=ratio), "high": max(ends, key=ratio)}

    return OrderPrices(maximum, format(model["mid"], ".12f"), price_at, bounds)
