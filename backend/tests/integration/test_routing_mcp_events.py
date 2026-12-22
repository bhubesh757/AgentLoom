"""Migration 0003 end to end: per-task model routing, tenant MCP servers and the operations log."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

import pytest

from agentloom.core.llm import LLMRegistry, LLMRequest, LLMResponse, MockProvider
from agentloom.core.llm.routing import ModelRouter
from agentloom.core.settings import Settings
from agentloom.engine.checkpoint import open_checkpointer
from agentloom.worker.main import Worker
from tests.integration.engine_kit import FakeToolgate, drain, make_engine, run_of, start_run


@pytest.fixture(scope="module")
async def saver(settings: Settings) -> AsyncIterator[Any]:
    async with open_checkpointer(settings.model_copy(update={"checkpointer": "postgres"})) as s:
        yield s


MCP_HOST = "mcp.allowed.test"


@pytest.fixture
def state(app):  # type: ignore[no-untyped-def]
    """``app.state`` with the MCP allowlist set; restored after the test (monkeypatch cannot undo on State)."""
    saved = {k: getattr(app.state, k) for k in ("settings", "mcp_list")}
    app.state.settings = saved["settings"].model_copy(update={"mcp_allowlist": [MCP_HOST]})
    yield app.state
    for k, v in saved.items():
        setattr(app.state, k, v)


class RecordingMock(MockProvider):
    """Mock provider that remembers which model each call asked for."""

    def __init__(self) -> None:
        super().__init__()
        self.seen: list[str] = []

    async def complete(self, req: LLMRequest) -> LLMResponse:
        self.seen.append(req.model)
        return await super().complete(req)


# ------------------------------------------------------------------ agents + /v1/models
async def test_agent_routing_fields_roundtrip(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("builder"))["headers"]
    body = {
        "name": "SQL coder",
        "provider": "auto",
        "model": "auto",
        "taskKind": "code",
        "modelRoutes": {"summarize": {"provider": "mock", "model": "mock-small"}},
    }
    r = await client.post("/v1/agents", json=body, headers=h)
    assert r.status_code == 201, r.text
    a = r.json()
    assert a["taskKind"] == "code"
    assert a["modelRoutes"] == {"summarize": {"provider": "mock", "model": "mock-small"}}

    r = await client.post("/v1/models/route", json={"agentId": a["id"], "task": "summarize"}, headers=h)
    assert r.json() == {"task": "summarize", "provider": "mock", "model": "mock-small", "source": "agent-route"}
    r = await client.post("/v1/models/route", json={"agentId": a["id"]}, headers=h)
    assert r.json()["task"] == "code"
    assert r.json()["source"] == "default"
    r = await client.post("/v1/models/route", json={"name": "Ticket triage"}, headers=h)
    assert r.json()["task"] == "classify"

    r = await client.patch(f"/v1/agents/{a['id']}", json={"modelRoutes": None, "taskKind": None}, headers=h)
    assert r.status_code == 200, r.text
    assert r.json()["modelRoutes"] == {}
    assert r.json()["taskKind"] is None

    bad = await client.post("/v1/agents", json={**body, "taskKind": "poetry"}, headers=h)
    assert bad.status_code == 422


async def test_models_endpoint(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("viewer"))["headers"]
    r = await client.get("/v1/models", headers=h)
    assert r.status_code == 200, r.text
    body = r.json()
    assert {p["provider"] for p in body["providers"]} >= {"mock"}
    assert {"provider", "defaultModel", "breaker", "failures", "isDefault", "isFallback"} <= set(body["providers"][0])
    assert [x["task"] for x in body["routes"]] == ["chat", "plan", "code", "summarize", "extract", "classify", "route"]


# ------------------------------------------------------------------ /v1/mcp-servers
async def test_mcp_servers_crud_and_check(client, login, state, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    seen: list[tuple[str, str | None]] = []

    async def fake_list(url: str, timeout_s: float, *, token: str | None = None) -> list[dict[str, Any]]:
        seen.append((url, token))
        if "broken" in url:
            raise ConnectionError("refused")
        return [{"name": "search", "description": "Search issues", "inputSchema": {"type": "object"}}]

    state.mcp_list = fake_list
    monkeypatch.setenv("AL_MCP_TOKEN_JIRA", "jira-token")
    owner = await login("owner")
    h = owner["headers"]
    body = {"name": "jira", "url": "https://mcp.allowed.test/mcp", "connector": "jira", "authEnv": "AL_MCP_TOKEN_JIRA"}

    builder = await login("builder", tenant=owner["tenant"])
    assert (await client.post("/v1/mcp-servers", json=body, headers=builder["headers"])).status_code == 403
    r = await client.post("/v1/mcp-servers", json={**body, "url": "https://evil.test/mcp"}, headers=h)
    assert r.status_code == 422
    r = await client.post("/v1/mcp-servers", json={**body, "authEnv": "AL_JWT_SECRET"}, headers=h)
    assert r.status_code == 422  # can never point at another secret

    r = await client.post("/v1/mcp-servers", json=body, headers=h)
    assert r.status_code == 201, r.text
    srv = r.json()
    assert srv["status"] == "unknown"
    assert srv["authEnv"] == "AL_MCP_TOKEN_JIRA"
    assert (await client.post("/v1/mcp-servers", json=body, headers=h)).status_code == 409

    r = await client.post(f"/v1/mcp-servers/{srv['id']}/check", headers=builder["headers"])
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "ok"
    assert r.json()["tools"][0]["name"] == "search"
    assert seen == [("https://mcp.allowed.test/mcp", "jira-token")]

    r = await client.patch(
        f"/v1/mcp-servers/{srv['id']}", json={"url": "https://mcp.allowed.test/broken", "enabled": False}, headers=h
    )
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "unknown"
    assert r.json()["tools"] == []
    assert r.json()["enabled"] is False
    r = await client.post(f"/v1/mcp-servers/{srv['id']}/check", headers=h)
    assert r.json()["status"] == "error"
    assert "refused" in r.json()["lastError"]

    other = await login("owner")
    assert (await client.get(f"/v1/mcp-servers/{srv['id']}", headers=other["headers"])).status_code == 404
    assert (await client.get("/v1/mcp-servers", headers=other["headers"])).json() == []

    assert (await client.delete(f"/v1/mcp-servers/{srv['id']}", headers=h)).status_code == 204
    assert (await client.get(f"/v1/mcp-servers/{srv['id']}", headers=h)).status_code == 404


# ------------------------------------------------------------------ engine: routing + events + registered MCP
async def test_engine_routes_by_task_and_logs_events(client, login, settings, redis, saver) -> None:  # type: ignore[no-untyped-def]
    owner = await login("owner")
    h = owner["headers"]
    provider = RecordingMock()
    llm = LLMRegistry(
        {"mock": provider},
        default="mock",
        fallbacks=[],
        router=ModelRouter.from_config("mock", {"code": "mock:mock-coder", "chat": "mock:mock-chat"}),
    )
    w = Worker(settings, redis=redis, engine=make_engine(settings, redis, FakeToolgate(), llm=llm, checkpointer=saver))
    r = await client.post(
        "/v1/agents",
        json={"name": "Regex helper", "provider": "auto", "model": "auto", "systemPrompt": "Write code."},
        headers=h,
    )
    agent_id = r.json()["id"]
    run_id = await start_run(client, h, agent=agent_id, input={"text": "match emails"})
    await drain(w)
    assert (await run_of(client, h, run_id))["status"] == "succeeded"
    assert provider.seen == ["mock-coder"]  # "Regex helper" -> code task -> routed model

    r = await client.get(f"/v1/events?runId={run_id}", headers=h)
    assert r.status_code == 200, r.text
    events = r.json()["items"]
    llm_calls = [e for e in events if e["kind"] == "llm.call"]
    assert len(llm_calls) == 1
    assert llm_calls[0]["data"]["task"] == "code"
    assert llm_calls[0]["data"]["route"] == "default"
    assert llm_calls[0]["data"]["model"] == "mock-coder"
    statuses = [e["data"]["to"] for e in reversed(events) if e["kind"] == "run.status"]
    assert statuses[-1] == "succeeded"

    r = await client.get("/v1/events?kind=run.&limit=1", headers=h)
    assert len(r.json()["items"]) == 1
    assert r.json()["nextCursor"]
    r2 = await client.get(f"/v1/events?kind=run.&cursor={r.json()['nextCursor']}", headers=h)
    assert r2.json()["items"][0]["id"] < r.json()["items"][0]["id"]
    assert (await client.get("/v1/events?level=error", headers=h)).json()["items"] == []
    assert (await client.get("/v1/events?cursor=nope", headers=h)).status_code == 400
    other = await login("owner")
    assert (await client.get(f"/v1/events?runId={run_id}", headers=other["headers"])).json()["items"] == []


async def test_engine_mcp_node_uses_registered_server(  # type: ignore[no-untyped-def]
    client, login, state, settings, redis, saver, monkeypatch
) -> None:
    monkeypatch.setenv("AL_MCP_TOKEN_GH", "gh-token")
    owner = await login("owner")
    h = owner["headers"]
    r = await client.post(
        "/v1/mcp-servers",
        json={
            "name": "github",
            "url": "https://mcp.allowed.test/gh",
            "authEnv": "AL_MCP_TOKEN_GH",
            "toolAllowlist": ["search_issues"],
        },
        headers=h,
    )
    assert r.status_code == 201, r.text
    calls: list[tuple[str, str, str | None]] = []

    async def fake_mcp(url: str, tool: str, args: dict[str, Any], timeout_s: float, *, token: str | None = None) -> Any:
        calls.append((url, tool, token))
        return {"items": 2}

    def flow(name: str, server: str, tool: str) -> dict[str, Any]:
        return {
            "name": name,
            "nodes": [
                {"id": "t", "type": "trigger", "data": {"label": "in"}},
                {"id": "m", "type": "mcp", "data": {"label": "GH", "config": {"server": server, "tool": tool}}},
                {"id": "o", "type": "output", "data": {"label": "out"}},
            ],
            "edges": [{"id": "1", "source": "t", "target": "m"}, {"id": "2", "source": "m", "target": "o"}],
        }

    s = settings.model_copy(update={"mcp_allowlist": ["mcp.allowed.test"]})
    w = Worker(s, redis=redis, engine=make_engine(s, redis, FakeToolgate(), checkpointer=saver, mcp_call=fake_mcp))
    runs = {}
    for key, server, tool in (
        ("ok", "github", "search_issues"),
        ("denied", "github", "delete_repo"),
        ("missing", "gitlab", "search_issues"),
    ):
        fid = (await client.post("/v1/flows", json=flow(key, server, tool), headers=h)).json()["id"]
        assert (await client.post(f"/v1/flows/{fid}/publish", headers=h)).status_code == 200
        runs[key] = await start_run(client, h, flow=fid, input={"text": "x"})
    await drain(w)
    ok = await run_of(client, h, runs["ok"])
    assert ok["status"] == "succeeded", ok
    assert ok["output"]["result"] == {"items": 2}
    assert (await run_of(client, h, runs["denied"]))["status"] == "blocked"
    missing = await run_of(client, h, runs["missing"])
    assert missing["status"] == "failed"
    assert "not registered" in missing["error"]
    assert calls == [("https://mcp.allowed.test/gh", "search_issues", "gh-token")]

    ev = (await client.get(f"/v1/events?runId={runs['ok']}&kind=mcp.call", headers=h)).json()["items"]
    assert ev[0]["source"] == "github/search_issues"
    warn = (await client.get(f"/v1/events?runId={runs['missing']}&level=warn", headers=h)).json()["items"]
    assert {e["kind"] for e in warn} >= {"step.error", "run.status"}
