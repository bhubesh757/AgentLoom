import json
import logging
import uuid
from datetime import UTC, datetime

import pytest
from pydantic import ValidationError

from agentloom.api.middleware import RouteTemplates
from agentloom.api.pagination import decode_cursor, encode_cursor
from agentloom.core.errors import BadRequest
from agentloom.core.events import publish_event, read_events
from agentloom.core.logging import JsonFormatter, bound
from agentloom.core.settings import Settings


def test_prod_requires_oidc() -> None:
    with pytest.raises(ValidationError, match="AL_AUTH_MODE must be 'oidc'"):
        Settings(env="prod", auth_mode="dev")


def test_prod_rejects_wildcard_cors() -> None:
    with pytest.raises(ValidationError, match="AL_CORS_ORIGINS"):
        Settings(
            env="prod",
            auth_mode="oidc",
            oidc_issuer="https://idp",
            oidc_audience="api",
            oidc_jwks_url="https://idp/jwks",
            cors_origins="*",
        )


def test_csv_env_values(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AL_CORS_ORIGINS", "https://a.test, https://b.test")
    monkeypatch.setenv("AL_LLM_FALLBACK_PROVIDERS", "anthropic,mock")
    s = Settings()
    assert s.cors_origins == ["https://a.test", "https://b.test"]
    assert s.llm_fallback_providers == ["anthropic", "mock"]


def test_cursor_round_trip_and_garbage() -> None:
    ts, rid = datetime(2026, 12, 22, 10, 0, tzinfo=UTC), uuid.uuid4()
    assert decode_cursor(encode_cursor(ts, rid)) == (ts, rid)
    with pytest.raises(BadRequest):
        decode_cursor("not-a-cursor!!")


def test_route_templates_prefer_literals() -> None:
    t = RouteTemplates(["/v1/agents/{agent_id}", "/v1/agents/generate", "/v1/runs/{run_id}/events"])
    assert t.match("/v1/agents/generate") == "/v1/agents/generate"
    assert t.match("/v1/agents/42") == "/v1/agents/{agent_id}"
    assert t.match("/v1/runs/1/events") == "/v1/runs/{run_id}/events"
    assert t.match("/v1/agents/1/2") == "unmatched"


def test_json_log_has_context_and_masks_secrets() -> None:
    rec = logging.LogRecord("x", logging.INFO, __file__, 1, "hello", None, None)
    rec.api_key = "al_secret"
    with bound(request_id="rid-1", tenant_id="t-1"):
        from agentloom.core.logging import ContextFilter

        ContextFilter().filter(rec)
    out = json.loads(JsonFormatter().format(rec))
    assert out["msg"] == "hello"
    assert out["request_id"] == "rid-1"
    assert out["tenant_id"] == "t-1"
    assert out["api_key"] == "***"


async def test_events_publish_and_read(fake_redis) -> None:  # type: ignore[no-untyped-def]
    run_id = uuid.uuid4()
    first = await publish_event(fake_redis, run_id, {"type": "status", "status": "running"})
    await publish_event(fake_redis, run_id, {"type": "done", "status": "succeeded"})
    events = await read_events(fake_redis, run_id)
    assert [e[1]["type"] for e in events] == ["status", "done"]
    after = await read_events(fake_redis, run_id, first)
    assert [e[1]["type"] for e in after] == ["done"]
    assert await fake_redis.ttl(f"al:events:{run_id}") > 0
    with pytest.raises(ValueError, match="event type"):
        await publish_event(fake_redis, run_id, {"type": "weird"})
