"""Python toolgate client against a REAL toolgate (CONTRACTS section 8).

Skipped unless AL_TEST_TOOLGATE_URL is set, e.g.:
  TG_PORT=58090 TG_SERVICE_TOKEN=change-me <target>/debug/toolgate &
  AL_TEST_TOOLGATE_URL=http://127.0.0.1:58090 uv run pytest tests/contract
"""

import os
import uuid

import pytest

from agentloom.core.toolgate_client import ToolgateClient

URL = os.environ.get("AL_TEST_TOOLGATE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="AL_TEST_TOOLGATE_URL not set")


@pytest.fixture
async def tg():  # type: ignore[no-untyped-def]
    c = ToolgateClient(URL or "", os.environ.get("AL_TEST_TOOLGATE_TOKEN", "change-me"), retries=0)
    yield c
    await c.aclose()


async def test_catalog_shape(tg) -> None:  # type: ignore[no-untyped-def]
    tools = {t.id: t for t in await tg.list_tools()}
    assert "math-calculate" in tools
    assert tools["devops-restart-service"].risk == "high"
    assert all(t.input_schema.get("type") == "object" for t in tools.values())


async def test_execute_outcomes(tg) -> None:  # type: ignore[no-untyped-def]
    t, r = uuid.uuid4(), uuid.uuid4()
    ok = await tg.execute(tenant_id=t, run_id=r, tool_id="math-calculate", args={"expression": "2+3*4"})
    assert ok.status == "ok"
    assert ok.output["result"] == 14
    assert ok.latency_ms is not None
    gated = await tg.execute(
        tenant_id=t, run_id=r, tool_id="devops-restart-service", args={"service": "api", "environment": "dev"}
    )
    assert gated.status == "needs_approval"
    assert (await tg.execute(tenant_id=t, run_id=r, tool_id="nope", args={})).status == "not_found"
    bad = await tg.execute(tenant_id=t, run_id=r, tool_id="math-calculate", args={"extra": 1})
    assert bad.status == "invalid_args"


async def test_guardrails_redact_email(tg) -> None:  # type: ignore[no-untyped-def]
    res = await tg.check_guardrails("mail me at a@b.com", "input", ["pii-redaction"])
    assert res.allowed is True
    assert res.findings[0].kind == "pii-redaction"
    assert res.findings[0].span is not None
    assert "a@b.com" not in (res.redacted_text or "")
