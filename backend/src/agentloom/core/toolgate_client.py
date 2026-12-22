"""Typed async client for the Rust toolgate (CONTRACTS section 8).

    client = ToolgateClient.from_settings(settings)
    result = await client.execute(tenant_id=t, run_id=r, tool_id="math-evaluate", args={...})
    match result.status:
        case "ok": ...               # result.output, result.redactions
        case "needs_approval": ...   # result.risk, result.reason -> create an approval + interrupt()
        case "denied" | "not_found" | "invalid_args" | "too_large" | "rate_limited" | "timeout"
             | "upstream_error": ...

``execute`` never raises for a toolgate *decision*; it raises :class:`ToolgateUnavailable` only when
toolgate cannot be reached (after retries). Retries: GETs and guardrail checks retry on connect
errors and 502/503/504; ``execute`` retries only when the request never reached toolgate
(connect error), because a tool may have side effects. ``X-Request-ID`` is forwarded; W3C
``traceparent`` is added by the OTel httpx instrumentation when tracing is on.
"""

from __future__ import annotations

import asyncio
import random
import uuid
from typing import Any, Literal

import httpx
from pydantic import BaseModel, ConfigDict, Field

from agentloom.core.logging import request_id_var
from agentloom.core.settings import Settings

ExecuteStatus = Literal[
    "ok",
    "needs_approval",
    "denied",
    "not_found",
    "invalid_args",
    "too_large",
    "rate_limited",
    "timeout",
    "upstream_error",
]


class ToolgateUnavailable(Exception):
    """Toolgate could not be reached or answered with an unexpected error."""


class ToolInfo(BaseModel):
    id: str
    name: str
    description: str = ""
    category: str = "utility"
    risk: Literal["low", "medium", "high"] = "low"
    mode: str = "native"
    input_schema: dict[str, Any] = Field(default_factory=dict)


class ExecuteResult(BaseModel):
    status: ExecuteStatus
    output: Any = None
    redactions: list[Any] = Field(default_factory=list)
    latency_ms: float | None = None
    tool_id: str | None = None
    risk: str | None = None
    reason: str | None = None
    retry_after_s: float | None = None
    http_status: int


class Span(BaseModel):
    """Unicode code point offsets (Python ``str`` indices) into the checked text."""

    start: int
    end: int


class GuardrailFinding(BaseModel):
    model_config = ConfigDict(extra="allow")
    kind: str
    action: str
    message: str
    type: str | None = None
    span: Span | None = None
    score: float | None = None
    signals: list[str] | None = None


class GuardrailCheck(BaseModel):
    allowed: bool
    findings: list[GuardrailFinding] = Field(default_factory=list)
    redacted_text: str | None = None


_STATUS_BY_CODE: dict[int, ExecuteStatus] = {
    403: "denied",
    404: "not_found",
    413: "too_large",
    422: "invalid_args",
    429: "rate_limited",
    502: "upstream_error",  # web-http-get could not reach its remote host (Rust dev note, Dec 22)
    504: "timeout",
}
_RETRYABLE = {502, 503, 504}


class ToolgateClient:
    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout_s: float = 12.0,
        retries: int = 2,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.retries = retries
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            timeout=httpx.Timeout(timeout_s, connect=2.0),
            headers={"Authorization": f"Bearer {token}", "User-Agent": "agentloom-api"},
            limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
            transport=transport,
        )

    @classmethod
    def from_settings(cls, settings: Settings, transport: httpx.AsyncBaseTransport | None = None) -> ToolgateClient:
        return cls(
            settings.toolgate_url,
            settings.toolgate_token.get_secret_value(),
            timeout_s=settings.toolgate_timeout_s,
            retries=settings.toolgate_retries,
            transport=transport,
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    def _headers(self) -> dict[str, str]:
        rid = request_id_var.get()
        return {"X-Request-ID": rid} if rid else {}

    async def _request(
        self, method: str, url: str, *, json: Any = None, safe_retry: bool, headers: dict[str, str] | None = None
    ) -> httpx.Response:
        attempt = 0
        while True:
            try:
                resp = await self._client.request(
                    method, url, json=json, headers={**self._headers(), **(headers or {})}
                )
                if safe_retry and resp.status_code in _RETRYABLE and attempt < self.retries:
                    raise _Retry
                return resp
            except (httpx.ConnectError, httpx.ConnectTimeout, _Retry) as exc:
                if attempt >= self.retries:
                    if isinstance(exc, _Retry):
                        return resp
                    raise ToolgateUnavailable(f"toolgate unreachable: {exc!r}") from exc
            except httpx.TimeoutException as exc:
                if not safe_retry or attempt >= self.retries:
                    raise ToolgateUnavailable("toolgate timed out") from exc
            except httpx.HTTPError as exc:
                raise ToolgateUnavailable(f"toolgate error: {exc!r}") from exc
            attempt += 1
            await asyncio.sleep(min(2.0, 0.1 * 2**attempt) * (0.5 + random.random()))  # noqa: S311

    async def health(self) -> bool:
        try:
            resp = await self._request("GET", "/readyz", safe_retry=False)
            return resp.status_code == 200
        except ToolgateUnavailable:
            return False

    async def list_tools(self) -> list[ToolInfo]:
        resp = await self._request("GET", "/v1/tools", safe_retry=True)
        if resp.status_code != 200:
            raise ToolgateUnavailable(f"toolgate /v1/tools returned {resp.status_code}")
        data = resp.json()
        items = data.get("tools", data) if isinstance(data, dict) else data
        return [ToolInfo.model_validate(t) for t in items]

    async def execute(
        self,
        *,
        tenant_id: uuid.UUID | str,
        run_id: uuid.UUID | str,
        tool_id: str,
        args: dict[str, Any],
        approval_id: uuid.UUID | str | None = None,
        idempotency_key: str | None = None,
    ) -> ExecuteResult:
        """``idempotency_key`` (engine: ``<run_id>:<node key>``) is sent as the ``Idempotency-Key`` header."""
        body: dict[str, Any] = {"tenant_id": str(tenant_id), "run_id": str(run_id), "tool_id": tool_id, "args": args}
        if approval_id is not None:
            body["approval_id"] = str(approval_id)
        extra = {"Idempotency-Key": idempotency_key} if idempotency_key else None
        resp = await self._request("POST", "/v1/execute", json=body, safe_retry=False, headers=extra)
        code = resp.status_code
        try:
            data: dict[str, Any] = resp.json() if resp.content else {}
        except ValueError:
            data = {}
        if code == 200:
            status = data.get("status", "ok")
            if status not in ("ok", "needs_approval"):
                raise ToolgateUnavailable(f"unexpected toolgate status {status!r}")
            return ExecuteResult(http_status=code, **{**data, "status": status})
        if code in _STATUS_BY_CODE:
            retry_after = resp.headers.get("Retry-After")
            return ExecuteResult(
                status=_STATUS_BY_CODE[code],
                http_status=code,
                reason=data.get("reason") or data.get("detail") or data.get("error"),
                retry_after_s=float(retry_after) if retry_after and retry_after.replace(".", "", 1).isdigit() else None,
            )
        raise ToolgateUnavailable(f"toolgate /v1/execute returned {code}")

    async def check_guardrails(
        self,
        text: str,
        direction: Literal["input", "output"],
        policies: list[str],
        options: dict[str, Any] | None = None,
    ) -> GuardrailCheck:
        body: dict[str, Any] = {"text": text, "direction": direction, "policies": policies}
        if options:
            body["options"] = options
        resp = await self._request("POST", "/v1/guardrails/check", json=body, safe_retry=True)
        if resp.status_code != 200:
            raise ToolgateUnavailable(f"toolgate guardrails returned {resp.status_code}")
        return GuardrailCheck.model_validate(resp.json())


class _Retry(Exception):
    pass
