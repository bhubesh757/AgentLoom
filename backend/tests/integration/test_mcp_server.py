"""AgentLoom MCP server over real Streamable HTTP (httpx2 ASGI transport, in process) with the mcp SDK client."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

import httpx2
import pytest
from asgi_lifespan import LifespanManager
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from starlette.applications import Starlette

from agentloom.mcp_server.main import create_app
from tests.integration.conftest import published_flow


@pytest.fixture(scope="module")
async def mcp_app(settings) -> AsyncIterator[Starlette]:  # type: ignore[no-untyped-def]
    app = create_app(settings)
    async with LifespanManager(app):
        yield app


def _client(app: Starlette, key: str | None) -> Client:
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    http = httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://mcp.test", headers=headers)
    return Client(streamable_http_client("http://mcp.test/mcp", http_client=http))


def _data(result: Any) -> dict[str, Any]:
    assert not result.is_error, result
    structured = getattr(result, "structured_content", None)
    if structured is not None:
        return dict(structured.get("result", structured))
    return dict(json.loads(result.content[0].text))


async def _key(client, login, role: str = "builder") -> tuple[str, dict[str, Any]]:  # type: ignore[no-untyped-def]
    who = await login(role)
    r = await client.post("/v1/api-keys", json={"name": "mcp"}, headers=who["headers"])
    assert r.status_code == 201, r.text
    return str(r.json()["key"]), who


async def test_tools_listed_with_descriptions(mcp_app, client, login) -> None:  # type: ignore[no-untyped-def]
    key, _ = await _key(client, login)
    async with _client(mcp_app, key) as c:
        tools = {t.name: t for t in (await c.list_tools()).tools}
    assert set(tools) == {"list_agents", "list_flows", "start_run", "get_run", "list_pending_approvals"}
    assert (
        "only a person" in tools["list_pending_approvals"].description.lower()
        or "never" in tools["list_pending_approvals"].description.lower()
    )
    assert not any("decide" in n or "approve" in n for n in tools)


async def test_flow_run_round_trip_and_tenant_isolation(mcp_app, client, login) -> None:  # type: ignore[no-untyped-def]
    key, who = await _key(client, login)
    fid = await published_flow(client, who["headers"])
    async with _client(mcp_app, key) as c:
        flows = _data(await c.call_tool("list_flows", {}))["flows"]
        assert [f["id"] for f in flows] == [fid]
        started = _data(
            await c.call_tool("start_run", {"flow_id": fid, "input": {"text": "hi"}, "idempotency_key": "k1"})
        )
        again = _data(
            await c.call_tool("start_run", {"flow_id": fid, "input": {"text": "hi"}, "idempotency_key": "k1"})
        )
        assert again["run_id"] == started["run_id"]
        assert again["replayed"] is True
        run = _data(await c.call_tool("get_run", {"run_id": started["run_id"], "include_steps": True}))
        assert run["status"] == "queued"
        assert run["steps"] == []
        bad = await c.call_tool("start_run", {"flow_id": fid, "agent_id": fid})
        assert bad.is_error
        assert "exactly one" in bad.content[0].text
        assert _data(await c.call_tool("list_pending_approvals", {}))["approvals"] == []
    other_key, _ = await _key(client, login)
    async with _client(mcp_app, other_key) as c:
        assert _data(await c.call_tool("list_flows", {}))["flows"] == []
        res = await c.call_tool("get_run", {"run_id": started["run_id"]})
        assert res.is_error
        assert "No run" in res.content[0].text
    r = await client.get(f"/v1/runs/{started['run_id']}", headers=who["headers"])
    assert r.json()["status"] == "queued"


async def test_viewer_key_cannot_start_runs(mcp_app, client, login) -> None:  # type: ignore[no-untyped-def]
    owner = await login("owner")
    fid = await published_flow(client, owner["headers"])
    viewer = await login("viewer", tenant=owner["tenant"])
    r = await client.post("/v1/api-keys", json={"name": "v"}, headers=viewer["headers"])
    if r.status_code == 403:  # viewers may not create keys at all: also fine
        return
    async with _client(mcp_app, r.json()["key"]) as c:
        res = await c.call_tool("start_run", {"flow_id": fid})
        assert res.is_error
        assert "cannot start runs" in res.content[0].text


async def test_auth_and_health(mcp_app) -> None:  # type: ignore[no-untyped-def]
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=mcp_app), base_url="http://mcp.test") as h:
        assert (await h.post("/mcp", json={})).status_code == 401
        assert (await h.post("/mcp", json={}, headers={"Authorization": "Bearer nope"})).status_code == 401
        assert (await h.get("/healthz")).json()["status"] == "ok"
        assert "al_mcp_tool_calls_total" in (await h.get("/metrics")).text
    async with _client(mcp_app, "al_not-a-real-key") as c:  # well-formed but unknown key: the tool refuses
        res = await c.call_tool("list_flows", {})
        assert res.is_error
        assert "Invalid or revoked API key" in res.content[0].text
