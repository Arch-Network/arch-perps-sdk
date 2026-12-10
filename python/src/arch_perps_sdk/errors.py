from typing import Any


class ReadError(Exception):
    def __init__(self, kind: str, detail: dict[str, Any], message: str = ""):
        self.kind = kind
        self.detail = {"upstream": "perps", **detail}
        super().__init__(message or str(detail.get("reason", kind)))


class TransactionError(Exception):
    def __init__(self, kind: str, detail: dict[str, Any], message: str = ""):
        self.kind = kind
        self.detail = detail
        super().__init__(message or str(detail.get("message", kind)))


def invalid(field: str, message: str) -> ReadError:
    return ReadError("invalid-argument", {"reason": field}, f"{field} {message}")


def malformed(field: str, message: str = "has an invalid response value") -> ReadError:
    return ReadError("malformed-response", {"reason": field}, f"{field} {message}")


def refusal(code: str, message: str, status: int = 422) -> ReadError:
    later = {
        "halted",
        "stale_mark",
        "not_settled",
        "orders_full",
        "nonces_full",
        "rfqs_full",
        "accounts_full",
    }
    liquidity = {
        "no_quote",
        "maker_capacity",
        "maker_insufficient_margin",
        "maker_position_limit",
    }
    kind = (
        "unavailable"
        if status >= 500 or status == 429 or code in later
        else "insufficient-liquidity" if code in liquidity else "rejected"
    )
    return ReadError(
        kind,
        {"status": status, "server_code": code, "reason": message[:1024]},
        message[:1024],
    )


def transaction_failure(
    error: Exception,
    *,
    txid: str | None = None,
    outcome: str | None = None,
    logs=None,
    program_error=None,
) -> TransactionError:
    if isinstance(error, TransactionError):
        return error
    message = str(error)
    rules = [
        (
            "rejected",
            (
                "user rejected",
                "user cancelled",
                "user canceled",
                "user denied",
                "request was rejected",
                "rejected by user",
                "did not return a signature",
            ),
        ),
        (
            "wallet-disconnected",
            ("not connected", "reading 'sendmessage'", "extension context invalidated"),
        ),
        ("account-not-ready", ("fee payer account",)),
        (
            "stale-blockhash",
            ("invalid durable nonce", "recent blockhash is unknown or older than"),
        ),
        ("expired", ("expired before confirmation",)),
        ("confirm-timeout", ("not confirmed in",)),
        ("quote-expired", ("quoteexpired", "quote expired")),
        (
            "slippage",
            (
                "tokenmaxexceeded",
                "tokenminsubceeded",
                "exceeded token max",
                "did not meet token min",
                "slippageexceeded",
            ),
        ),
        (
            "market-at-capacity",
            (
                "maxutilisationratereached",
                "maxutilizationratereached",
                "depositcapexceeded",
                "bankassetcapacityexceeded",
                "bankliabilitycapacityexceeded",
            ),
        ),
        (
            "insufficient-fee",
            ("insufficient lamports for fees", "insufficient funds for fee"),
        ),
    ]
    haystack = "\n".join(
        [message, *(str(v) for v in (program_error or {}).values()), *(logs or [])]
    ).lower()
    kind = next(
        (
            kind
            for kind, patterns in rules
            if any(pattern in haystack for pattern in patterns)
        ),
        (
            "network"
            if isinstance(error, ReadError) and error.kind in ("network", "unavailable")
            else "unknown"
        ),
    )
    detail = {"message": message}
    if txid is not None:
        detail["txid"] = txid
    if outcome is not None:
        detail["outcome"] = outcome
    if logs is not None:
        detail["logs"] = logs
    if program_error is not None:
        detail["program_error"] = program_error
    return TransactionError(kind, detail, message)


def program_tables(program_id: str):
    import json
    from importlib.resources import files

    values = json.loads(
        files("arch_perps_sdk").joinpath("program_errors.json").read_text()
    )
    token = "06ddf6e1b9ea84412c10b8df021c100fc8871907c309c33535de209c342363bf"
    return {
        "00" * 32: values["SYSTEM"],
        token: values["TOKEN"],
        program_id: values["PERPS"],
    }


def decode_program_error(transaction, tables, verbose=False):
    import re
    from .crypto import key, base58

    try:
        status = transaction["status"]
        if status.get("type", "").lower() != "failed" or not isinstance(
            status.get("message"), str
        ):
            return None
        message = status["message"]
        match = re.search(
            r"error processing instruction (\d+).*?custom program error: (0x[0-9a-f]+)",
            message,
            re.I,
        )
        if match is None:
            system = re.search(
                r"error processing instruction \d+, error: error occured during running of system program (.+)$",
                message,
                re.I,
            )
            if system is None:
                return None
            value = next(
                (
                    entry
                    for entry in tables.get("00" * 32, {}).get("errors", {}).values()
                    if entry.get("message") == system[1].strip()
                ),
                None,
            )
        else:
            code = int(match[2], 16)
            wire = transaction["runtime_transaction"]["message"]
            caller_key = bytes(
                wire["account_keys"][
                    wire["instructions"][int(match[1])]["program_id_index"]
                ]
            ).hex()
            caller = tables.get(caller_key)
            origin = None
            logs = transaction.get("logs", [])
            for line in logs:
                if line == "Log truncated":
                    break
                failed = re.fullmatch(
                    r"Program ([1-9A-HJ-NP-Za-km-z]{32,44}) failed: custom program error: (0x[0-9a-f]+)",
                    line,
                    re.I,
                )
                if failed is not None and int(failed[2], 16) == code:
                    decoded = key(failed[1], nonzero=False)
                    if base58(decoded) == failed[1]:
                        origin = decoded.hex()
                    break
            table = caller if origin is None else tables.get(origin)
            if table is None and caller is None:
                return None
            value = None
            for line in logs:
                anchor = re.search(
                    r"AnchorError .*?Error Code:\s*([A-Za-z0-9_]+)\.\s*Error Number:\s*(\d+)\.\s*Error Message:\s*(.+)$",
                    line,
                    re.I,
                )
                if anchor is not None and int(anchor[2]) == code:
                    value = {
                        "code": code,
                        "name": anchor[1],
                        "message": anchor[3].rstrip().removesuffix("."),
                    }
                    break
            if value is None and code == 2012:
                value = {
                    "code": 2012,
                    "name": "ConstraintAddress",
                    "message": "An address constraint was violated",
                }
            if value is None:
                if (
                    table is None
                    or origin is None
                    and logs
                    and not table["decodes_with_logs"]
                ):
                    return None
                value = table["errors"].get(str(code))
        return (
            value
            if verbose or value is None
            else {k: v for k, v in value.items() if k in ("code", "name")}
        )
    except (KeyError, IndexError, TypeError, ValueError, ReadError):
        return None
