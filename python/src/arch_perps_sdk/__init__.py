from .client import PerpsSdk
from .crypto import Agent, create_agent
from .errors import ReadError, TransactionError
from . import math, history
from .history import trades, trading_summary
from .models import agent_authorized
from .math import available


def create_perps_sdk(**options) -> PerpsSdk:
    return PerpsSdk(**options)


__all__ = [
    "PerpsSdk",
    "create_perps_sdk",
    "Agent",
    "create_agent",
    "ReadError",
    "TransactionError",
    "math",
    "history",
    "trades",
    "trading_summary",
    "agent_authorized",
    "available",
]
