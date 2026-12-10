import dataclasses
import json
import re
from pathlib import Path

import pytest

from arch_perps_sdk import math


def snake(name):
    return re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name).lower()


def decode(value):
    if isinstance(value, list):
        return [decode(v) for v in value]
    if isinstance(value, dict):
        if set(value) == {"$bigint"}:
            return int(value["$bigint"])
        value = {snake(k): decode(v) for k, v in value.items()}
        if "_steps" in value:
            steps = value["_steps"]
            units = math.market_units(math.lots_per_unit_of(value["lot_size"]), 6)

            def price_at(side, size):
                return next(
                    (
                        step["ask" if side == "buy" else "bid"]
                        for step in steps
                        if math.ratio(size) <= math.ratio(step["max_size"])
                    ),
                    None,
                )

            def bounds(side, low, high):
                a, b = price_at(side, math.size_of_lots(low, units)), price_at(
                    side, math.size_of_lots(high, units)
                )
                if a is None or b is None:
                    return None
                return (
                    {"low": a, "high": b}
                    if math.ratio(a) <= math.ratio(b)
                    else {"low": b, "high": a}
                )

            return math.OrderPrices(
                value["max_size"], value["midpoint"], price_at, bounds
            )
        if set(value) == {"lots_per_unit", "decimals", "size_decimals"}:
            return math.MarketUnits(**value)
    return value


def plain(value):
    if dataclasses.is_dataclass(value):
        return dataclasses.asdict(value)
    return value


CASES = json.loads((Path(__file__).parent / "fixtures/math-parity.json").read_text())


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_typescript_math_parity(case):
    name = snake(case["name"].removeprefix("perps"))
    function = getattr(math, name)
    args = decode(case["args"])
    if "throws" in case:
        with pytest.raises(Exception):
            function(*args)
    else:
        assert plain(function(*args)) == plain(decode(case["result"]))


@pytest.mark.parametrize(
    "file,function", [("trades", "trades"), ("trading-summary", "trading_summary")]
)
def test_history_parity(file, function):
    from arch_perps_sdk import history

    cases = json.loads(
        (Path(__file__).parent / f"fixtures/{file}-parity.json").read_text()
    )
    for case in cases:
        if "throws" in case:
            with pytest.raises(Exception):
                getattr(history, function)(*decode(case["args"]))
        else:
            assert getattr(history, function)(*decode(case["args"])) == decode(
                case["result"]
            )
