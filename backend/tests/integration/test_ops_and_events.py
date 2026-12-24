import json
import uuid

import httpx
from asgi_lifespan import LifespanManager
from fakeredis import FakeAsyncRedis
from sqlalchemy import text

from agentloom.api.main import create_app
from agentloom.core import outbox
from agentloom.core.db import system_session, tenant_session
from agentloom.core.events import publish_event
from tests.integration.conftest import published_flow


async def test_healthz_and_readyz(client) -> None:  # type: ignore[no-untyped-def]
    assert (await client.get("/healthz")).json() == {"status": "ok", "version": "0.1.0", "git_sha": None}
    r = await client.get("/readyz")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "checks": {"database": "ok", "redis": "ok", "toolgate": "ok"}}


async def test_readyz_503_when_toolgate_down(settings) -> None:  # type: ignore[no-untyped-def]
    down = httpx.MockTransport(lambda r: (_ for _ in ()).throw(httpx.ConnectError("refused")))
    app = create_app(settings, redis=FakeAsyncRedis(decode_responses=True), toolgate_transport=down)
    async with (
        LifespanManager(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://x") as c,
    ):
        r = await c.get("/readyz")
        tools = await c.get("/v1/tools", headers={"Authorization": "Bearer x"})
    assert r.status_code == 503
    assert r.json()["checks"]["toolgate"] == "fail"
    assert tools.status_code == 401  # auth runs before the upstream call


async def test_metrics_and_request_id(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("viewer")
    r = await client.get("/v1/agents", headers={**who["headers"], "X-Request-ID": "trace-me-123"})
    assert r.headers["x-request-id"] == "trace-me-123"
    bad = await client.get("/v1/agents", headers={**who["headers"], "X-Request-ID": "bad id\nwith newline"})
    assert bad.headers["x-request-id"] != "bad id\nwith newline"
    m = await client.get("/metrics")
    assert m.status_code == 200
    assert 'al_http_requests_total{method="GET",route="/v1/agents",status="200"}' in m.text
    assert "al_http_request_duration_seconds_bucket" in m.text
    assert "al_runs_total" in m.text


async def test_unknown_route_is_problem_json(client) -> None:  # type: ignore[no-untyped-def]
    r = await client.get("/v1/nope")
    assert r.status_code == 404
    assert r.headers["content-type"].startswith("application/problem+json")
    assert r.json()["instance"] == "/v1/nope"


async def test_tools_catalog(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("viewer")
    r = await client.get("/v1/tools", headers=who["headers"])
    assert r.status_code == 200
    assert {t["id"] for t in r.json()} == {"text-word-count", "devops-log-parse", "devops-restart-service"}
    assert r.json()[0]["inputSchema"] == {"type": "object"}


async def test_sse_replays_events_until_done(client, login, redis) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    fid = await published_flow(client, who["headers"])
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=who["headers"])).json()["id"]
    await publish_event(redis, run_id, {"type": "status", "status": "running"})
    first_step = await publish_event(redis, run_id, {"type": "step", "seq": 1, "node_id": "a"})
    await publish_event(redis, run_id, {"type": "done", "status": "succeeded"})

    r = await client.get(f"/v1/runs/{run_id}/events", headers=who["headers"])
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    events = _parse_sse(r.text)
    assert [e["event"] for e in events] == ["status", "step", "done"]
    assert json.loads(events[1]["data"])["node_id"] == "a"
    assert events[1]["id"] == first_step

    resumed = await client.get(f"/v1/runs/{run_id}/events", headers={**who["headers"], "Last-Event-ID": first_step})
    assert [e["event"] for e in _parse_sse(resumed.text)] == ["done"]
    bad = await client.get(f"/v1/runs/{run_id}/events", headers={**who["headers"], "Last-Event-ID": "x"})
    assert bad.status_code == 400


async def test_sse_is_tenant_scoped(client, login) -> None:  # type: ignore[no-untyped-def]
    a, b = await login("builder"), await login("builder")
    fid = await published_flow(client, a["headers"])
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=a["headers"])).json()["id"]
    assert (await client.get(f"/v1/runs/{run_id}/events", headers=b["headers"])).status_code == 404


async def test_cancel_publishes_done_event(client, login, redis) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    fid = await published_flow(client, who["headers"])
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=who["headers"])).json()["id"]
    await client.post(f"/v1/runs/{run_id}/cancel", headers=who["headers"])
    r = await client.get(f"/v1/runs/{run_id}/events", headers=who["headers"])
    assert [e["event"] for e in _parse_sse(r.text)] == ["status", "done"]


async def test_outbox_relay_helpers_work_across_tenants(client, login) -> None:  # type: ignore[no-untyped-def]
    a, b = await login("builder"), await login("builder")
    for who in (a, b):
        fid = await published_flow(client, who["headers"])
        await client.post("/v1/runs", json={"flowId": fid}, headers=who["headers"])
    async with system_session() as db:  # the app role, no tenant: only SECURITY DEFINER helpers see rows
        pending, lag = await outbox.stats(db)
        claimed = await outbox.claim_batch(db, limit=1000)
        assert pending >= 2
        assert lag >= 0
        assert {str(m.tenant_id) for m in claimed} >= {a["tenant_id"], b["tenant_id"]}
        assert all(m.attempts >= 1 for m in claimed)
        assert await outbox.mark_published(db, [m.id for m in claimed]) == len(claimed)
    async with system_session() as db:
        assert (await outbox.stats(db))[0] == 0
        assert await outbox.claim_batch(db) == []


async def test_expire_approvals_helper(client, login) -> None:  # type: ignore[no-untyped-def]
    async with system_session() as db:
        rows = (await db.execute(text("SELECT * FROM agentloom_expire_approvals(10)"))).all()
        count = (await db.execute(text("SELECT agentloom_pending_approvals_count()"))).scalar_one()
    assert isinstance(rows, list)
    assert count >= 0


async def test_knowledge_chunks_fallback_array(login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    async with tenant_session(who["tenant_id"]) as db:
        await db.execute(
            text("INSERT INTO knowledge_chunks (tenant_id, source, content, embedding) VALUES (:t, 's', 'c', :e)"),
            {"t": uuid.UUID(who["tenant_id"]), "e": [0.1] * 1536},
        )
        dims = (await db.execute(text("SELECT array_length(embedding, 1) FROM knowledge_chunks"))).scalar_one()
    assert dims == 1536


def _parse_sse(body: str) -> list[dict[str, str]]:
    events = []
    for block in body.replace("\r\n", "\n").split("\n\n"):
        fields: dict[str, str] = {}
        for line in block.splitlines():
            if line.startswith(":") or ":" not in line:
                continue
            k, _, v = line.partition(":")
            fields[k] = v.lstrip(" ")
        if "event" in fields:
            events.append(fields)
    return events
