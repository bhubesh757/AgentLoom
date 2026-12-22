import httpx
import pytest

from agentloom.core.logging import request_id_var
from agentloom.core.toolgate_client import ToolgateClient, ToolgateUnavailable


def _client(handler, retries: int = 2) -> ToolgateClient:  # type: ignore[no-untyped-def]
    return ToolgateClient("http://tg.test", "change-me", retries=retries, transport=httpx.MockTransport(handler))


async def test_list_tools_and_auth_header(toolgate_transport: httpx.MockTransport) -> None:
    c = ToolgateClient("http://tg.test", "change-me", transport=toolgate_transport)
    tools = await c.list_tools()
    assert {t.id for t in tools} >= {"text-word-count"}
    assert await c.health() is True
    await c.aclose()


@pytest.mark.parametrize(
    ("code", "status"),
    [
        (403, "denied"),
        (404, "not_found"),
        (413, "too_large"),
        (422, "invalid_args"),
        (429, "rate_limited"),
        (504, "timeout"),
        (502, "upstream_error"),
    ],
)
async def test_execute_maps_status_codes(code: int, status: str) -> None:
    c = _client(lambda r: httpx.Response(code, headers={"Retry-After": "3"}, json={"reason": "nope"}))
    res = await c.execute(tenant_id="t", run_id="r", tool_id="x", args={})
    assert res.status == status
    assert res.http_status == code
    assert res.reason == "nope"
    if status == "rate_limited":
        assert res.retry_after_s == 3


async def test_execute_needs_approval(toolgate_transport: httpx.MockTransport) -> None:
    c = ToolgateClient("http://tg.test", "change-me", transport=toolgate_transport)
    res = await c.execute(tenant_id="t", run_id="r", tool_id="devops-restart-service", args={})
    assert (res.status, res.risk) == ("needs_approval", "high")
    ok = await c.execute(tenant_id="t", run_id="r", tool_id="devops-restart-service", args={}, approval_id="a1")
    assert ok.status == "ok"
    await c.aclose()


async def test_get_retries_on_503_then_succeeds() -> None:
    calls = []

    def handler(r: httpx.Request) -> httpx.Response:
        calls.append(r)
        return httpx.Response(503) if len(calls) < 2 else httpx.Response(200, json=[])

    assert await _client(handler).list_tools() == []
    assert len(calls) == 2


async def test_execute_is_not_retried_on_5xx() -> None:
    calls = []

    def handler(r: httpx.Request) -> httpx.Response:
        calls.append(r)
        return httpx.Response(503)

    with pytest.raises(ToolgateUnavailable):
        await _client(handler).execute(tenant_id="t", run_id="r", tool_id="x", args={})
    assert len(calls) == 1


async def test_connect_error_retried_then_raises() -> None:
    calls = []

    def handler(r: httpx.Request) -> httpx.Response:
        calls.append(r)
        raise httpx.ConnectError("refused")

    with pytest.raises(ToolgateUnavailable):
        await _client(handler, retries=1).execute(tenant_id="t", run_id="r", tool_id="x", args={})
    assert len(calls) == 2


async def test_request_id_is_forwarded() -> None:
    seen = {}

    def handler(r: httpx.Request) -> httpx.Response:
        seen["rid"] = r.headers.get("x-request-id")
        return httpx.Response(
            200,
            json={
                "allowed": False,
                "findings": [{"kind": "pii-redaction", "action": "redact", "message": "email"}],
                "redacted_text": "x",
            },
        )

    token = request_id_var.set("req-123")
    try:
        res = await _client(handler).check_guardrails("a@b.c", "input", ["pii-redaction"])
    finally:
        request_id_var.reset(token)
    assert seen["rid"] == "req-123"
    assert res.allowed is False
    assert res.findings[0].kind == "pii-redaction"
