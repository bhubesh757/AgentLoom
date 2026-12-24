"""Shared fixtures: settings factory, fake toolgate transport, fakeredis."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import httpx
import pytest
from fakeredis import FakeAsyncRedis

from agentloom.core.settings import Settings

TEST_JWT_SECRET = "test-only-secret-not-real-0123456789abcdef"

FAKE_TOOLS = [
    {
        "id": "text-word-count",
        "name": "Word count",
        "description": "Count words in text",
        "category": "text",
        "risk": "low",
        "mode": "native",
        "input_schema": {"type": "object"},
    },
    {
        "id": "devops-log-parse",
        "name": "Log parser",
        "description": "Parse server logs and find errors",
        "category": "devops",
        "risk": "low",
        "mode": "native",
        "input_schema": {"type": "object"},
    },
    {
        "id": "devops-restart-service",
        "name": "Restart service",
        "description": "Restart a service or pod",
        "category": "devops",
        "risk": "high",
        "mode": "simulated",
        "input_schema": {"type": "object"},
    },
]


def fake_toolgate_handler(request: httpx.Request) -> httpx.Response:
    """A tiny in-memory toolgate that follows CONTRACTS section 8."""
    if request.headers.get("authorization") != "Bearer change-me":
        return httpx.Response(401, json={"error": "unauthorized"})
    path = request.url.path
    if path == "/readyz":
        return httpx.Response(200, json={"status": "ok"})
    if path == "/v1/tools":
        return httpx.Response(200, json=FAKE_TOOLS)
    if path == "/v1/execute":
        body = json.loads(request.content)
        tool = next((t for t in FAKE_TOOLS if t["id"] == body["tool_id"]), None)
        if tool is None:
            return httpx.Response(404, json={"status": "not_found"})
        if tool["risk"] == "high" and not body.get("approval_id"):
            return httpx.Response(200, json={"status": "needs_approval", "risk": "high", "reason": "high risk"})
        return httpx.Response(200, json={"status": "ok", "output": {"words": 2}, "redactions": [], "latency_ms": 1})
    if path == "/v1/guardrails/check":
        body = json.loads(request.content)
        return httpx.Response(200, json={"allowed": True, "findings": [], "redacted_text": body["text"]})
    return httpx.Response(404)


@pytest.fixture
def toolgate_transport() -> httpx.MockTransport:
    return httpx.MockTransport(fake_toolgate_handler)


@pytest.fixture
def make_settings() -> Callable[..., Settings]:
    def _make(**overrides: Any) -> Settings:
        base: dict[str, Any] = {
            "env": "test",
            "auth_mode": "dev",
            "jwt_secret": TEST_JWT_SECRET,
            "log_json": False,
            "log_level": "WARNING",
            "toolgate_url": "http://toolgate.test",
            "toolgate_token": "change-me",
            "redis_url": "redis://fake",
            "sse_block_ms": 200,
            "sse_ping_s": 15,
        }
        base.update(overrides)
        return Settings(**base)

    return _make


@pytest.fixture
async def fake_redis() -> FakeAsyncRedis:
    r = FakeAsyncRedis(decode_responses=True)
    yield r
    await r.flushall()
    await r.aclose()
