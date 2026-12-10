from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from typing import Any

import httpx

from .errors import ReadError, malformed, refusal


class RpcError(ReadError):
    def __init__(self, code: int | None, message: str):
        self.code = code
        super().__init__("rejected", {"reason": message, "rpc_code": code}, message)


class Transport:
    def __init__(
        self,
        client: httpx.AsyncClient,
        headers: Mapping[str, str] | Callable[[], Mapping[str, str]] | None = None,
    ):
        self.client = client
        self.headers = headers
        self._id = 0

    async def request(
        self, method: str, url: str, body: Any = None, *, timeout: float = 10
    ) -> Any:
        headers = self.headers() if callable(self.headers) else self.headers
        try:
            response = await self.client.request(
                method,
                url,
                json=body if method == "POST" else None,
                headers=headers,
                timeout=timeout,
                **({"follow_redirects": False} if method == "POST" else {}),
            )
        except httpx.TimeoutException as error:
            raise ReadError(
                "unavailable", {"reason": "timeout"}, "Upstream request timed out"
            ) from error
        except httpx.RequestError as error:
            raise ReadError(
                "network", {"reason": type(error).__name__}, "Upstream request failed"
            ) from error
        try:
            parsed = json.loads(
                response.content,
                parse_constant=lambda _: (_ for _ in ()).throw(
                    ValueError("nonfinite JSON")
                ),
            )
        except (ValueError, UnicodeError):
            if response.is_success:
                raise malformed("body", "is not JSON") from None
            parsed = {}
        if not response.is_success:
            value = parsed if isinstance(parsed, dict) else {}
            error = refusal(
                str(value.get("error", "")),
                str(value.get("message", f"HTTP {response.status_code}")),
                response.status_code,
            )
            if "cause" in value:
                error.detail["server_diagnostic"] = value["cause"]
            raise error
        return parsed

    async def rpc(self, url: str, method: str, params: Any) -> Any:
        self._id += 1
        request_id = self._id
        response = await self.request(
            "POST",
            url,
            {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params},
        )
        if (
            not isinstance(response, dict)
            or response.get("jsonrpc") != "2.0"
            or type(response.get("id")) is not int
            or response["id"] != request_id
        ):
            raise malformed(method, "has an invalid JSON-RPC envelope")
        if "result" in response and "error" in response:
            raise malformed(method, "has both a JSON-RPC result and an error")
        if response.get("error") is not None:
            error = response["error"]
            if not isinstance(error, dict) or not isinstance(error.get("message"), str):
                raise malformed(method, "has an invalid JSON-RPC error")
            code = error.get("code")
            if type(code) is not int or abs(code) > 2**53 - 1:
                code = None
            raise RpcError(code, error["message"])
        if "result" not in response:
            raise malformed(method, "has no result")
        return response["result"]
