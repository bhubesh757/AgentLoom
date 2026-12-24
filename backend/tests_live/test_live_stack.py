"""Live end-to-end suite: 200 cases against a RUNNING AgentLoom backend over HTTP.

Nothing is faked here: real API, worker, Postgres and Redis, and a real model for the agent cases.

    AL_LIVE_API_URL=http://localhost:8080 \
    AL_LIVE_PROVIDER=anthropic AL_LIVE_MODEL=claude-opus-5-6 \
    uv run pytest tests_live -q

The stack itself needs the provider key (e.g. ``AL_ANTHROPIC_API_KEY`` in the file named by
``AL_LLM_ENV_FILE`` for ``scripts/dev-stack.sh``) and ``AL_LLM_FALLBACK_PROVIDERS`` empty, so a failing
provider is a failing test instead of a silent mock answer. Every agent case checks the operations log
(``/v1/events``) to prove the answer came from ``AL_LIVE_PROVIDER``/``AL_LIVE_MODEL``.

Layout (200): platform 120 (health, auth, agents, validation, routing, flows, runs, MCP servers, events,
API keys, approvals, tenant isolation) + model 80 (agents created on the live model, answers graded).
"""

from __future__ import annotations

import json
import os
import re
import time
import uuid
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest

API = os.environ.get("AL_LIVE_API_URL", "")
PROVIDER = os.environ.get("AL_LIVE_PROVIDER", "anthropic")
MODEL = os.environ.get("AL_LIVE_MODEL", "claude-opus-5-6")
RUN_TIMEOUT_S = float(os.environ.get("AL_LIVE_RUN_TIMEOUT_S", "300"))
MCP_HOST = os.environ.get("AL_LIVE_MCP_HOST", "mcp.example.test")  # must be in the stack's AL_MCP_ALLOWLIST
TERMINAL = {"succeeded", "failed", "blocked", "cancelled", "timed_out", "budget_exceeded"}

pytestmark = pytest.mark.skipif(not API, reason="set AL_LIVE_API_URL to run the live suite")


# ------------------------------------------------------------------------------------------ plumbing
def _client() -> httpx.Client:
    return httpx.Client(base_url=API, timeout=60.0)


def _token(c: httpx.Client, tenant: str, role: str = "owner", email: str | None = None) -> dict[str, str]:
    r = c.post(
        "/v1/auth/dev-token", json={"tenant_name": tenant, "email": email or f"{role}@{tenant}.test", "role": role}
    )
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


@dataclass
class Ctx:
    c: httpx.Client
    tenant: str
    owner: dict[str, str]
    builder: dict[str, str]
    viewer: dict[str, str]
    approver: dict[str, str]
    other: dict[str, str]  # owner of a second tenant
    agents: dict[str, dict[str, Any]] = field(default_factory=dict)


@pytest.fixture(scope="session")
def ctx() -> Iterator[Ctx]:
    tenant = f"live-{uuid.uuid4().hex[:8]}"
    with _client() as c:
        yield Ctx(
            c=c,
            tenant=tenant,
            owner=_token(c, tenant),
            builder=_token(c, tenant, "builder"),
            viewer=_token(c, tenant, "viewer"),
            approver=_token(c, tenant, "approver"),
            other=_token(c, f"{tenant}-other"),
        )


def _agent(ctx: Ctx, **over: Any) -> dict[str, Any]:
    body = {"name": f"agent-{uuid.uuid4().hex[:6]}", "provider": PROVIDER, "model": MODEL, **over}
    r = ctx.c.post("/v1/agents", headers=ctx.owner, json=body)
    assert r.status_code == 201, r.text
    return dict(r.json())


def _start(ctx: Ctx, *, agent_id: str | None = None, flow_id: str | None = None, text: str = "") -> str:
    body: dict[str, Any] = {"input": {"text": text}}
    body["agentId" if agent_id else "flowId"] = agent_id or flow_id
    r = ctx.c.post("/v1/runs", headers=ctx.owner, json=body)
    assert r.status_code == 202, r.text
    return str(r.json()["id"])


def _wait(c: httpx.Client, headers: dict[str, str], run_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + RUN_TIMEOUT_S
    while time.monotonic() < deadline:
        run = c.get(f"/v1/runs/{run_id}", headers=headers).json()
        if run["status"] in TERMINAL or run["status"] == "waiting_approval":
            return dict(run)
        time.sleep(1.0)
    raise AssertionError(f"run {run_id} did not finish in {RUN_TIMEOUT_S}s")


def _reply(c: httpx.Client, headers: dict[str, str], run_id: str) -> str:
    """Final answer of the run: the supervisor's reply if there is one, else the last agent's."""
    steps = [s for s in c.get(f"/v1/runs/{run_id}/steps", headers=headers).json() if isinstance(s.get("output"), dict)]
    picks = [s for s in steps if s["nodeType"] == "superAgent"] or [s for s in steps if s["nodeType"] == "agent"]
    return str(picks[-1]["output"].get("reply") or "") if picks else ""


def _llm_events(c: httpx.Client, headers: dict[str, str], run_id: str) -> list[dict[str, Any]]:
    items = c.get("/v1/events", headers=headers, params={"runId": run_id, "kind": "llm.", "limit": 200}).json()["items"]
    return [e for e in items if e["kind"] in ("llm.call", "llm.error")]


def _assert_real_model(c: httpx.Client, headers: dict[str, str], run: dict[str, Any]) -> None:
    """The answer must come from the live model, not from a fallback."""
    events = _llm_events(c, headers, run["id"])
    errors = [e for e in events if e["kind"] == "llm.error"]
    assert not errors, f"provider errors: {[e['message'] for e in errors]}"
    calls = [e for e in events if e["kind"] == "llm.call"]
    assert calls, "no llm.call event recorded"
    for e in calls:
        assert e["data"].get("provider") == PROVIDER, e["data"]
        assert e["data"].get("model") == MODEL, e["data"]
    assert run["tokensIn"] > 0 and run["tokensOut"] > 0


def _num(text: str) -> list[str]:
    return re.findall(r"-?\d+(?:\.\d+)?", text.replace(",", ""))


def _json_of(text: str) -> Any:
    s = text.strip()
    if s.startswith("```"):
        s = s.split("\n", 1)[1] if "\n" in s else s
        s = s.rsplit("```", 1)[0]
    start, end = s.find("{"), s.rfind("}")
    return json.loads(s[start : end + 1])


# ======================================================================== 1. health (8)
def test_healthz(ctx: Ctx) -> None:
    r = ctx.c.get("/healthz")
    assert r.status_code == 200 and r.json()["status"] == "ok"


def test_readyz_reports_database_and_redis(ctx: Ctx) -> None:
    body = ctx.c.get("/readyz").json()
    text = json.dumps(body)
    assert "db" in text or "database" in text
    assert "redis" in text


def test_metrics_exposed(ctx: Ctx) -> None:
    r = ctx.c.get("/metrics")
    assert r.status_code == 200 and "al_" in r.text


def test_openapi_lists_core_paths(ctx: Ctx) -> None:
    paths = ctx.c.get("/openapi.json").json()["paths"]
    for p in ("/v1/agents", "/v1/flows", "/v1/runs", "/v1/models", "/v1/mcp-servers", "/v1/events"):
        assert p in paths


def test_docs_page(ctx: Ctx) -> None:
    assert ctx.c.get("/docs").status_code == 200


def test_unknown_route_404(ctx: Ctx) -> None:
    assert ctx.c.get("/v1/does-not-exist", headers=ctx.owner).status_code == 404


def test_request_id_header(ctx: Ctx) -> None:
    r = ctx.c.get("/healthz", headers={"X-Request-ID": "live-req-1"})
    assert r.headers.get("x-request-id") == "live-req-1"


def test_models_endpoint_lists_live_provider(ctx: Ctx) -> None:
    body = ctx.c.get("/v1/models", headers=ctx.owner).json()
    names = {p["provider"] for p in body["providers"]}
    assert PROVIDER in names


# ======================================================================== 2. auth (10)
def test_no_token_401(ctx: Ctx) -> None:
    assert ctx.c.get("/v1/agents").status_code == 401


def test_garbage_token_401(ctx: Ctx) -> None:
    assert ctx.c.get("/v1/agents", headers={"Authorization": "Bearer nope"}).status_code == 401


def test_me_owner(ctx: Ctx) -> None:
    me = ctx.c.get("/v1/me", headers=ctx.owner).json()
    assert me["role"] == "owner"


@pytest.mark.parametrize("role", ["builder", "viewer", "approver"])
def test_me_roles(ctx: Ctx, role: str) -> None:
    assert ctx.c.get("/v1/me", headers=getattr(ctx, role)).json()["role"] == role


def test_dev_token_bad_email_422(ctx: Ctx) -> None:
    assert ctx.c.post("/v1/auth/dev-token", json={"tenant_name": "x", "email": "not-an-email"}).status_code == 422


def test_dev_token_extra_field_422(ctx: Ctx) -> None:
    r = ctx.c.post("/v1/auth/dev-token", json={"tenant_name": "x", "email": "a@b.co", "admin": True})
    assert r.status_code == 422


def test_viewer_cannot_create_agent(ctx: Ctx) -> None:
    assert ctx.c.post("/v1/agents", headers=ctx.viewer, json={"name": "x"}).status_code == 403


def test_approver_cannot_create_agent(ctx: Ctx) -> None:
    assert ctx.c.post("/v1/agents", headers=ctx.approver, json={"name": "x"}).status_code == 403


# ======================================================================== 3. agents CRUD (14)
def test_create_opus_agent(ctx: Ctx) -> None:
    a = _agent(ctx, name="Opus helper", systemPrompt="Be brief.")
    assert a["version"] == 1 and a["provider"] == PROVIDER and a["model"] == MODEL


def test_get_agent(ctx: Ctx) -> None:
    a = _agent(ctx)
    assert ctx.c.get(f"/v1/agents/{a['id']}", headers=ctx.viewer).json()["id"] == a["id"]


def test_list_agents_contains_new(ctx: Ctx) -> None:
    a = _agent(ctx)
    items = ctx.c.get("/v1/agents", headers=ctx.owner, params={"limit": 200}).json()["items"]
    assert a["id"] in {x["id"] for x in items}


def test_builder_can_create_agent(ctx: Ctx) -> None:
    r = ctx.c.post("/v1/agents", headers=ctx.builder, json={"name": "by builder", "provider": PROVIDER, "model": MODEL})
    assert r.status_code == 201


def test_patch_bumps_version(ctx: Ctx) -> None:
    a = _agent(ctx)
    p = ctx.c.patch(f"/v1/agents/{a['id']}", headers=ctx.owner, json={"systemPrompt": "New prompt"}).json()
    assert p["version"] == 2 and p["systemPrompt"] == "New prompt"


def test_patch_twice_version_three(ctx: Ctx) -> None:
    a = _agent(ctx)
    ctx.c.patch(f"/v1/agents/{a['id']}", headers=ctx.owner, json={"name": "n1"})
    p = ctx.c.patch(f"/v1/agents/{a['id']}", headers=ctx.owner, json={"name": "n2"}).json()
    assert p["version"] == 3 and p["name"] == "n2"


def test_delete_agent(ctx: Ctx) -> None:
    a = _agent(ctx)
    assert ctx.c.delete(f"/v1/agents/{a['id']}", headers=ctx.owner).status_code == 204
    assert ctx.c.get(f"/v1/agents/{a['id']}", headers=ctx.owner).status_code == 404


def test_viewer_cannot_delete_agent(ctx: Ctx) -> None:
    a = _agent(ctx)
    assert ctx.c.delete(f"/v1/agents/{a['id']}", headers=ctx.viewer).status_code == 403


def test_get_unknown_agent_404(ctx: Ctx) -> None:
    assert ctx.c.get(f"/v1/agents/{uuid.uuid4()}", headers=ctx.owner).status_code == 404


def test_agent_tags_persist(ctx: Ctx) -> None:
    assert _agent(ctx, tags=["live", "opus"])["tags"] == ["live", "opus"]


def test_agent_output_schema_persists(ctx: Ctx) -> None:
    schema = {"type": "object", "properties": {"x": {"type": "string"}}}
    assert _agent(ctx, outputSchema=schema)["outputSchema"] == schema


def test_agent_model_routes_persist(ctx: Ctx) -> None:
    a = _agent(ctx, modelRoutes={"summarize": {"provider": PROVIDER, "model": MODEL}})
    assert a["modelRoutes"]["summarize"]["model"] == MODEL


def test_agent_task_kind_persists(ctx: Ctx) -> None:
    assert _agent(ctx, taskKind="extract")["taskKind"] == "extract"


def test_super_agent_with_subs(ctx: Ctx) -> None:
    s1, s2 = _agent(ctx, role="sub"), _agent(ctx, role="sub")
    sup = _agent(ctx, role="super", subAgents=[s1["id"], s2["id"]])
    assert set(sup["subAgents"]) == {s1["id"], s2["id"]}


# ======================================================================== 4. agent validation (20)
INVALID_AGENTS: list[tuple[str, dict[str, Any]]] = [
    ("empty name", {"name": ""}),
    ("name too long", {"name": "x" * 201}),
    ("missing name", {}),
    ("temperature negative", {"name": "a", "temperature": -0.1}),
    ("temperature too high", {"name": "a", "temperature": 2.5}),
    ("bad role", {"name": "a", "role": "boss"}),
    ("bad memory", {"name": "a", "memory": "forever"}),
    ("bad task kind", {"name": "a", "taskKind": "dance"}),
    ("bad route task", {"name": "a", "modelRoutes": {"dance": {"provider": "anthropic", "model": "m"}}}),
    ("sub agent not uuid", {"name": "a", "subAgents": ["not-a-uuid"]}),
    ("tools not list", {"name": "a", "tools": "jira"}),
    ("too many tools", {"name": "a", "tools": [f"t{i}" for i in range(201)]}),
    ("too many tags", {"name": "a", "tags": [f"t{i}" for i in range(51)]}),
    ("provider too long", {"name": "a", "provider": "p" * 41}),
    ("model too long", {"name": "a", "model": "m" * 121}),
    ("description too long", {"name": "a", "description": "d" * 4001}),
    ("temperature string", {"name": "a", "temperature": "hot"}),
    ("guardrails not list", {"name": "a", "guardrails": "gr-pii"}),
    ("output schema not object", {"name": "a", "outputSchema": "json"}),
    ("name wrong type", {"name": 123}),
]


@pytest.mark.parametrize(("case", "body"), INVALID_AGENTS, ids=[c for c, _ in INVALID_AGENTS])
def test_invalid_agent_rejected(ctx: Ctx, case: str, body: dict[str, Any]) -> None:
    r = ctx.c.post("/v1/agents", headers=ctx.owner, json=body)
    assert r.status_code == 422, f"{case}: {r.status_code} {r.text[:200]}"


# ======================================================================== 5. model routing (10)
@pytest.mark.parametrize("task", ["chat", "plan", "code", "summarize", "extract", "classify", "route"])
def test_route_preview_pinned_agent_uses_live_model(ctx: Ctx, task: str) -> None:
    a = ctx.agents.setdefault("pinned", _agent(ctx, name="pinned"))
    r = ctx.c.post("/v1/models/route", headers=ctx.owner, json={"agentId": a["id"], "task": task}).json()
    assert r["provider"] == PROVIDER and r["model"] == MODEL


def test_route_override_per_task(ctx: Ctx) -> None:
    a = _agent(ctx, modelRoutes={"summarize": {"provider": "mock", "model": "mock-1"}})
    r = ctx.c.post("/v1/models/route", headers=ctx.owner, json={"agentId": a["id"], "task": "summarize"}).json()
    assert r["model"] == "mock-1"


def test_route_unknown_agent_404(ctx: Ctx) -> None:
    r = ctx.c.post("/v1/models/route", headers=ctx.owner, json={"agentId": str(uuid.uuid4())})
    assert r.status_code == 404


def test_route_bad_task_422(ctx: Ctx) -> None:
    a = _agent(ctx)
    r = ctx.c.post("/v1/models/route", headers=ctx.owner, json={"agentId": a["id"], "task": "dance"})
    assert r.status_code == 422


# ======================================================================== 6. flows (20)
def _flow_body(agent_id: str, name: str = "flow") -> dict[str, Any]:
    return {
        "name": name,
        "nodes": [
            {"id": "t", "type": "trigger", "data": {"label": "In"}},
            {"id": "a", "type": "agent", "data": {"label": "Agent", "refId": agent_id}},
            {"id": "o", "type": "output", "data": {"label": "Out"}},
        ],
        "edges": [{"id": "e1", "source": "t", "target": "a"}, {"id": "e2", "source": "a", "target": "o"}],
    }


def _flow(ctx: Ctx, body: dict[str, Any]) -> dict[str, Any]:
    r = ctx.c.post("/v1/flows", headers=ctx.owner, json=body)
    assert r.status_code == 201, r.text
    return dict(r.json())


def test_create_flow_is_draft(ctx: Ctx) -> None:
    f = _flow(ctx, _flow_body(_agent(ctx)["id"]))
    assert f["status"] == "draft" and f["version"] == 1


def test_publish_valid_flow(ctx: Ctx) -> None:
    f = _flow(ctx, _flow_body(_agent(ctx)["id"]))
    assert ctx.c.post(f"/v1/flows/{f['id']}/publish", headers=ctx.owner).json()["status"] == "published"


def test_patch_flow_graph_back_to_draft_metadata_stays(ctx: Ctx) -> None:
    body = _flow_body(_agent(ctx)["id"])
    f = _flow(ctx, body)
    ctx.c.post(f"/v1/flows/{f['id']}/publish", headers=ctx.owner)
    meta = ctx.c.patch(f"/v1/flows/{f['id']}", headers=ctx.owner, json={"description": "changed"}).json()
    assert meta["status"] == "published" and meta["version"] == 2  # renames keep it live
    body["nodes"][1]["data"]["label"] = "Renamed agent"
    graph = ctx.c.patch(f"/v1/flows/{f['id']}", headers=ctx.owner, json={"nodes": body["nodes"]}).json()
    assert graph["status"] == "draft" and graph["version"] == 3  # graph edits need a new publish


def test_list_flows(ctx: Ctx) -> None:
    f = _flow(ctx, _flow_body(_agent(ctx)["id"]))
    items = ctx.c.get("/v1/flows", headers=ctx.viewer, params={"limit": 200}).json()["items"]
    assert f["id"] in {x["id"] for x in items}


def test_delete_flow(ctx: Ctx) -> None:
    f = _flow(ctx, _flow_body(_agent(ctx)["id"]))
    assert ctx.c.delete(f"/v1/flows/{f['id']}", headers=ctx.owner).status_code == 204
    assert ctx.c.get(f"/v1/flows/{f['id']}", headers=ctx.owner).status_code == 404


def test_viewer_cannot_publish(ctx: Ctx) -> None:
    f = _flow(ctx, _flow_body(_agent(ctx)["id"]))
    assert ctx.c.post(f"/v1/flows/{f['id']}/publish", headers=ctx.viewer).status_code == 403


def _broken(kind: str) -> dict[str, Any]:
    t = {"id": "t", "type": "trigger"}
    a = {"id": "a", "type": "llm"}
    o = {"id": "o", "type": "output"}
    e = [{"id": "e1", "source": "t", "target": "a"}, {"id": "e2", "source": "a", "target": "o"}]
    variants: dict[str, tuple[list[dict[str, Any]], list[dict[str, Any]]]] = {
        "trigger_count": ([a, o], [{"id": "e2", "source": "a", "target": "o"}]),
        "two_triggers": ([t, {"id": "t2", "type": "trigger"}, a, o], [*e, {"id": "e3", "source": "t2", "target": "a"}]),
        "no_output": ([t, a], [e[0]]),
        "dangling_edge": ([t, a, o], [*e, {"id": "e3", "source": "a", "target": "ghost"}]),
        "self_loop": ([t, a, o], [*e, {"id": "e3", "source": "a", "target": "a"}]),
        "edge_into_trigger": ([t, a, o], [*e, {"id": "e3", "source": "a", "target": "t"}]),
        "edge_from_output": ([t, a, o, {"id": "b", "type": "llm"}], [*e, {"id": "e3", "source": "o", "target": "b"}]),
        "orphan_node": ([t, a, o, {"id": "lonely", "type": "llm"}], e),
        "duplicate_node": ([t, a, a, o], e),
        "cycle": (
            [t, a, {"id": "b", "type": "llm"}, o],
            [*e, {"id": "e3", "source": "a", "target": "b"}, {"id": "e4", "source": "b", "target": "a"}],
        ),
    }
    nodes, edges = variants[kind]
    return {"name": f"broken {kind}", "nodes": nodes, "edges": edges}


BROKEN = [
    "trigger_count",
    "two_triggers",
    "no_output",
    "dangling_edge",
    "self_loop",
    "edge_into_trigger",
    "edge_from_output",
    "orphan_node",
    "duplicate_node",
    "cycle",
]


@pytest.mark.parametrize("kind", BROKEN)
def test_publish_rejects_broken_flow(ctx: Ctx, kind: str) -> None:
    f = _flow(ctx, _broken(kind))
    r = ctx.c.post(f"/v1/flows/{f['id']}/publish", headers=ctx.owner)
    assert r.status_code == 422
    expected = "trigger_count" if kind == "two_triggers" else kind
    assert expected in r.text


def test_flow_bad_node_type_422(ctx: Ctx) -> None:
    body = {"name": "x", "nodes": [{"id": "t", "type": "teleport"}], "edges": []}
    assert ctx.c.post("/v1/flows", headers=ctx.owner, json=body).status_code == 422


def test_run_draft_flow_rejected(ctx: Ctx) -> None:
    f = _flow(ctx, _flow_body(_agent(ctx)["id"]))
    r = ctx.c.post("/v1/runs", headers=ctx.owner, json={"flowId": f["id"], "input": {}})
    assert r.status_code in (409, 422)


def test_flow_tenant_isolation(ctx: Ctx) -> None:
    f = _flow(ctx, _flow_body(_agent(ctx)["id"]))
    assert ctx.c.get(f"/v1/flows/{f['id']}", headers=ctx.other).status_code == 404


# ======================================================================== 7. runs API (14)
def test_run_needs_exactly_one_target_none(ctx: Ctx) -> None:
    assert ctx.c.post("/v1/runs", headers=ctx.owner, json={"input": {}}).status_code == 422


def test_run_needs_exactly_one_target_both(ctx: Ctx) -> None:
    body = {"agentId": str(uuid.uuid4()), "flowId": str(uuid.uuid4()), "input": {}}
    assert ctx.c.post("/v1/runs", headers=ctx.owner, json=body).status_code == 422


def test_run_unknown_agent_404(ctx: Ctx) -> None:
    r = ctx.c.post("/v1/runs", headers=ctx.owner, json={"agentId": str(uuid.uuid4()), "input": {}})
    assert r.status_code == 404


def test_run_input_too_big_422(ctx: Ctx) -> None:
    r = ctx.c.post("/v1/runs", headers=ctx.owner, json={"agentId": str(uuid.uuid4()), "input": {"x": "y" * 260_000}})
    assert r.status_code == 422


def test_viewer_cannot_start_run(ctx: Ctx) -> None:
    a = ctx.agents.setdefault("pinned", _agent(ctx, name="pinned"))
    r = ctx.c.post("/v1/runs", headers=ctx.viewer, json={"agentId": a["id"], "input": {}})
    assert r.status_code == 403


def test_blank_idempotency_key_400(ctx: Ctx) -> None:
    a = ctx.agents.setdefault("pinned", _agent(ctx, name="pinned"))
    h = {**ctx.owner, "Idempotency-Key": ""}
    assert ctx.c.post("/v1/runs", headers=h, json={"agentId": a["id"], "input": {}}).status_code == 400


def test_idempotency_conflict_409(ctx: Ctx) -> None:
    a = _agent(ctx, provider="mock", model="mock-1")
    h = {**ctx.owner, "Idempotency-Key": f"k-{uuid.uuid4()}"}
    assert ctx.c.post("/v1/runs", headers=h, json={"agentId": a["id"], "input": {"text": "a"}}).status_code == 202
    assert ctx.c.post("/v1/runs", headers=h, json={"agentId": a["id"], "input": {"text": "b"}}).status_code == 409


def test_idempotency_replay_same_run(ctx: Ctx) -> None:
    a = _agent(ctx, provider="mock", model="mock-1")
    h = {**ctx.owner, "Idempotency-Key": f"k-{uuid.uuid4()}"}
    one = ctx.c.post("/v1/runs", headers=h, json={"agentId": a["id"], "input": {"text": "a"}}).json()
    two = ctx.c.post("/v1/runs", headers=h, json={"agentId": a["id"], "input": {"text": "a"}}).json()
    assert one["id"] == two["id"]


def test_get_unknown_run_404(ctx: Ctx) -> None:
    assert ctx.c.get(f"/v1/runs/{uuid.uuid4()}", headers=ctx.owner).status_code == 404


def test_list_runs(ctx: Ctx) -> None:
    assert isinstance(ctx.c.get("/v1/runs", headers=ctx.viewer).json()["items"], list)


def test_mock_agent_run_succeeds_end_to_end(ctx: Ctx) -> None:
    a = _agent(ctx, provider="mock", model="mock-1")
    run = _wait(ctx.c, ctx.owner, _start(ctx, agent_id=a["id"], text="hello"))
    assert run["status"] == "succeeded"
    assert [s["nodeType"] for s in ctx.c.get(f"/v1/runs/{run['id']}/steps", headers=ctx.owner).json()] == [
        "trigger",
        "agent",
        "output",
    ]


def test_cancel_finished_run_conflict(ctx: Ctx) -> None:
    a = _agent(ctx, provider="mock", model="mock-1")
    run = _wait(ctx.c, ctx.owner, _start(ctx, agent_id=a["id"], text="x"))
    assert ctx.c.post(f"/v1/runs/{run['id']}/cancel", headers=ctx.owner).status_code == 409


def test_run_sse_stream_replays_events(ctx: Ctx) -> None:
    a = _agent(ctx, provider="mock", model="mock-1")
    run = _wait(ctx.c, ctx.owner, _start(ctx, agent_id=a["id"], text="x"))
    with ctx.c.stream("GET", f"/v1/runs/{run['id']}/events", headers=ctx.owner, timeout=15) as r:
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
        got = ""
        for chunk in r.iter_text():
            got += chunk
            if "event:" in got and ("run.status" in got or "succeeded" in got):
                break
        assert "event:" in got


def test_run_tenant_isolation(ctx: Ctx) -> None:
    a = _agent(ctx, provider="mock", model="mock-1")
    rid = _start(ctx, agent_id=a["id"], text="x")
    assert ctx.c.get(f"/v1/runs/{rid}", headers=ctx.other).status_code == 404


# ======================================================================== 8. MCP servers (10)
def _mcp(ctx: Ctx, **over: Any) -> httpx.Response:
    body = {"name": f"mcp-{uuid.uuid4().hex[:6]}", "url": f"https://{MCP_HOST}/mcp", **over}
    return ctx.c.post("/v1/mcp-servers", headers=ctx.owner, json=body)


def test_mcp_register(ctx: Ctx) -> None:
    r = _mcp(ctx, authEnv="AL_MCP_TOKEN_LIVE", toolAllowlist=["search"])
    assert r.status_code == 201, r.text
    assert r.json()["authEnv"] == "AL_MCP_TOKEN_LIVE"


def test_mcp_host_not_allowlisted_422(ctx: Ctx) -> None:
    assert _mcp(ctx, url="https://evil.example.org/mcp").status_code == 422


def test_mcp_bad_auth_env_422(ctx: Ctx) -> None:
    assert _mcp(ctx, authEnv="AWS_SECRET_ACCESS_KEY").status_code == 422


def test_mcp_duplicate_name_409(ctx: Ctx) -> None:
    name = f"dup-{uuid.uuid4().hex[:6]}"
    assert _mcp(ctx, name=name).status_code == 201
    assert _mcp(ctx, name=name).status_code == 409


def test_mcp_list_and_get(ctx: Ctx) -> None:
    s = _mcp(ctx).json()
    assert s["id"] in {x["id"] for x in ctx.c.get("/v1/mcp-servers", headers=ctx.viewer).json()}
    assert ctx.c.get(f"/v1/mcp-servers/{s['id']}", headers=ctx.viewer).json()["name"] == s["name"]


def test_mcp_patch_disable(ctx: Ctx) -> None:
    s = _mcp(ctx).json()
    assert (
        ctx.c.patch(f"/v1/mcp-servers/{s['id']}", headers=ctx.owner, json={"enabled": False}).json()["enabled"] is False
    )


def test_mcp_delete(ctx: Ctx) -> None:
    s = _mcp(ctx).json()
    assert ctx.c.delete(f"/v1/mcp-servers/{s['id']}", headers=ctx.owner).status_code == 204
    assert ctx.c.get(f"/v1/mcp-servers/{s['id']}", headers=ctx.owner).status_code == 404


def test_mcp_builder_cannot_register(ctx: Ctx) -> None:
    body = {"name": "b", "url": f"https://{MCP_HOST}/mcp"}
    assert ctx.c.post("/v1/mcp-servers", headers=ctx.builder, json=body).status_code == 403


def test_mcp_check_unreachable_marks_error(ctx: Ctx) -> None:
    s = _mcp(ctx).json()
    r = ctx.c.post(f"/v1/mcp-servers/{s['id']}/check", headers=ctx.owner, timeout=60)
    assert r.status_code == 200 and r.json()["status"] == "error"


def test_mcp_tenant_isolation(ctx: Ctx) -> None:
    s = _mcp(ctx).json()
    assert ctx.c.get(f"/v1/mcp-servers/{s['id']}", headers=ctx.other).status_code == 404


# ======================================================================== 9. events log (8)
@pytest.fixture(scope="session")
def mock_run(ctx: Ctx) -> dict[str, Any]:
    a = _agent(ctx, provider="mock", model="mock-1")
    return _wait(ctx.c, ctx.owner, _start(ctx, agent_id=a["id"], text="events please"))


def test_events_for_run(ctx: Ctx, mock_run: dict[str, Any]) -> None:
    items = ctx.c.get("/v1/events", headers=ctx.owner, params={"runId": mock_run["id"]}).json()["items"]
    assert {"llm.call", "run.status"} <= {e["kind"] for e in items}


def test_events_kind_prefix(ctx: Ctx, mock_run: dict[str, Any]) -> None:
    items = ctx.c.get("/v1/events", headers=ctx.owner, params={"runId": mock_run["id"], "kind": "run."}).json()["items"]
    assert items and all(e["kind"].startswith("run.") for e in items)


def test_events_kind_exact(ctx: Ctx, mock_run: dict[str, Any]) -> None:
    p = {"runId": mock_run["id"], "kind": "llm.call"}
    items = ctx.c.get("/v1/events", headers=ctx.owner, params=p).json()["items"]
    assert items and all(e["kind"] == "llm.call" for e in items)


def test_events_level_filter(ctx: Ctx, mock_run: dict[str, Any]) -> None:
    items = ctx.c.get("/v1/events", headers=ctx.owner, params={"runId": mock_run["id"], "level": "error"}).json()[
        "items"
    ]
    assert all(e["level"] == "error" for e in items)


def test_events_newest_first(ctx: Ctx, mock_run: dict[str, Any]) -> None:
    items = ctx.c.get("/v1/events", headers=ctx.owner, params={"runId": mock_run["id"]}).json()["items"]
    ids = [int(e["id"]) for e in items]
    assert ids == sorted(ids, reverse=True)


def test_events_limit(ctx: Ctx, mock_run: dict[str, Any]) -> None:
    items = ctx.c.get("/v1/events", headers=ctx.owner, params={"runId": mock_run["id"], "limit": 1}).json()["items"]
    assert len(items) == 1


def test_events_bad_limit_422(ctx: Ctx) -> None:
    assert ctx.c.get("/v1/events", headers=ctx.owner, params={"limit": 0}).status_code == 422


def test_events_tenant_isolation(ctx: Ctx, mock_run: dict[str, Any]) -> None:
    items = ctx.c.get("/v1/events", headers=ctx.other, params={"runId": mock_run["id"]}).json()["items"]
    assert items == []


# ======================================================================== 10. API keys + approvals (6)
def test_api_key_lifecycle(ctx: Ctx) -> None:
    r = ctx.c.post("/v1/api-keys", headers=ctx.owner, json={"name": "live"})
    assert r.status_code == 201, r.text
    created = r.json()
    secret = created["key"]
    assert secret
    listed = ctx.c.get("/v1/api-keys", headers=ctx.owner).json()
    assert created["id"] in {k["id"] for k in listed} and secret not in json.dumps(listed)
    kh = {"Authorization": f"Bearer {secret}"}
    assert ctx.c.get("/v1/agents", headers=kh).status_code == 200
    assert ctx.c.delete(f"/v1/api-keys/{created['id']}", headers=ctx.owner).status_code == 204
    assert ctx.c.get("/v1/agents", headers=kh).status_code == 401


def test_viewer_cannot_create_api_key(ctx: Ctx) -> None:
    assert ctx.c.post("/v1/api-keys", headers=ctx.viewer, json={"name": "x"}).status_code == 403


def test_approvals_list(ctx: Ctx) -> None:
    assert isinstance(ctx.c.get("/v1/approvals", headers=ctx.approver).json()["items"], list)


def test_approval_unknown_404(ctx: Ctx) -> None:
    r = ctx.c.post(f"/v1/approvals/{uuid.uuid4()}/decision", headers=ctx.approver, json={"decision": "approve"})
    assert r.status_code == 404


def test_viewer_cannot_decide(ctx: Ctx) -> None:
    r = ctx.c.post(f"/v1/approvals/{uuid.uuid4()}/decision", headers=ctx.viewer, json={"decision": "approve"})
    assert r.status_code == 403


def test_agent_tenant_isolation(ctx: Ctx) -> None:
    a = _agent(ctx)
    assert ctx.c.get(f"/v1/agents/{a['id']}", headers=ctx.other).status_code == 404


# ======================================================================== 11. live model (80)
@dataclass(frozen=True)
class Case:
    id: str
    agent: str  # key into AGENT_SPECS
    prompt: str
    check: Callable[[str], bool]


AGENT_SPECS: dict[str, dict[str, Any]] = {
    "math": {
        "name": "Math solver",
        "taskKind": "chat",
        "systemPrompt": "You solve arithmetic. Reply with the final number only.",
    },
    "extractor": {
        "name": "Field extractor",
        "taskKind": "extract",
        "systemPrompt": "Extract exactly what is asked from the text. Reply with the extracted value only.",
    },
    "classifier": {
        "name": "Sentiment classifier",
        "taskKind": "classify",
        "systemPrompt": "Classify the sentiment of the text. Reply with one word: positive, negative or neutral.",
    },
    "json": {
        "name": "JSON builder",
        "taskKind": "extract",
        "systemPrompt": "Return the requested JSON object.",
        "outputSchema": {"type": "object"},
    },
    "reasoner": {
        "name": "Logic reasoner",
        "taskKind": "plan",
        "systemPrompt": "Answer the question. End with the short final answer only.",
    },
    "translator": {
        "name": "Translator",
        "taskKind": "chat",
        "systemPrompt": "Translate as asked. Reply with the translation only.",
    },
    "follower": {
        "name": "Instruction follower",
        "taskKind": "chat",
        "systemPrompt": "Follow the formatting instruction exactly.",
    },
    "ops": {
        "name": "Incident triager",
        "taskKind": "classify",
        "systemPrompt": "You triage production alerts. Reply with exactly one severity word: SEV1, SEV2 or SEV3.",
    },
}


def _has_num(expected: float) -> Callable[[str], bool]:
    return lambda r: any(abs(float(n) - expected) < 1e-6 for n in _num(r))


def _has(*words: str) -> Callable[[str], bool]:
    return lambda r: all(w.lower() in r.lower() for w in words)


def _label(word: str) -> Callable[[str], bool]:
    others = {"positive", "negative", "neutral"} - {word}
    return lambda r: word in r.lower() and not any(o in r.lower() for o in others)


def _json_eq(**want: Any) -> Callable[[str], bool]:
    def check(r: str) -> bool:
        try:
            got = _json_of(r)
        except (ValueError, IndexError):
            return False
        return all(str(got.get(k)).lower() == str(v).lower() for k, v in want.items())

    return check


MATH = [(17, 23), (48, 52), (125, 8), (99, 99), (1234, 5), (360, 12), (7, 777), (256, 256), (45, 46), (1001, 11)]
MATH_ADD = [
    (1999, 2001),
    (123456, 654321),
    (89, 11),
    (5000, 4999),
    (31, 69),
    (250, 750),
    (7777, 2223),
    (42, 58),
    (999, 1),
    (60, 40),
]

CASES: list[Case] = [
    *[Case(f"mul-{a}x{b}", "math", f"What is {a} * {b}?", _has_num(a * b)) for a, b in MATH],
    *[Case(f"add-{a}+{b}", "math", f"What is {a} + {b}?", _has_num(a + b)) for a, b in MATH_ADD],
    # extraction (15)
    *[
        Case(f"extract-{i}", "extractor", p, _has(w))
        for i, (p, w) in enumerate(
            [
                ("Email address in: 'Contact priya.n@acme.io for access.'", "priya.n@acme.io"),
                ("Order number in: 'Your order #A-99812 has shipped.'", "A-99812"),
                ("City in: 'The summit moves to Lisbon next spring.'", "Lisbon"),
                ("The year in: 'Founded in 1987, the firm now has 40 staff.'", "1987"),
                ("Invoice total in: 'Invoice INV-7 total due: $1,240.50'", "1,240.50"),
                ("Ticket key in: 'Please look at OPS-4521 before standup.'", "OPS-4521"),
                ("Hostname in: 'Disk full on db-replica-03.internal at 02:14.'", "db-replica-03.internal"),
                ("Person's name in: 'Signed, Dr. Amara Okafor, Chief of Surgery'", "Amara Okafor"),
                ("Phone number in: 'Call us at +44 20 7946 0958 any time.'", "7946 0958"),
                ("Currency code in: 'Settlement will be made in JPY only.'", "JPY"),
                ("HTTP status code in: 'The gateway returned 503 for 4 minutes.'", "503"),
                ("Version in: 'Upgrade to release 4.12.3 fixes the leak.'", "4.12.3"),
                ("Country in: 'Our new office opens in Kenya in May.'", "Kenya"),
                ("Product name in: 'Customers love the AeroPress Go for travel.'", "AeroPress Go"),
                ("Date in: 'The contract ends on 2027-03-31.'", "2027-03-31"),
            ]
        )
    ],
    # sentiment (15)
    *[
        Case(f"sentiment-{i}", "classifier", t, _label(lbl))
        for i, (t, lbl) in enumerate(
            [
                ("I absolutely love this product, best purchase all year!", "positive"),
                ("The support team was wonderful and fixed it in minutes.", "positive"),
                ("Fantastic update, everything feels faster now.", "positive"),
                ("Delighted with the service, will recommend to friends.", "positive"),
                ("This made my day, thank you so much!", "positive"),
                ("Terrible experience, the app crashes every time.", "negative"),
                ("I want a refund, this is the worst service ever.", "negative"),
                ("Awful quality, it broke after one day.", "negative"),
                ("Very disappointed, nobody answered my emails for weeks.", "negative"),
                ("I hate the new design, it is confusing and slow.", "negative"),
                ("The meeting is scheduled for 3 pm on Tuesday.", "neutral"),
                ("The package weighs 2 kilograms.", "neutral"),
                ("Our office is on the fourth floor.", "neutral"),
                ("The report contains twelve pages.", "neutral"),
                ("The train departs from platform 6.", "neutral"),
            ]
        )
    ],
    # JSON output (10)
    *[
        Case(f"json-{i}", "json", p, chk)
        for i, (p, chk) in enumerate(
            [
                (
                    'Return {"city": ..., "country": ...} for: "Paris is the capital of France."',
                    _json_eq(city="Paris", country="France"),
                ),
                ('Return {"name": ..., "age": ...} for: "Lena is 34 years old."', _json_eq(name="Lena", age=34)),
                ('Return {"sum": ...} where sum is 19 + 23.', _json_eq(sum=42)),
                ('Return {"language": ...} naming the language of: "Gracias por todo".', _json_eq(language="Spanish")),
                ('Return {"is_even": true|false} for the number 128.', _json_eq(is_even=True)),
                (
                    'Return {"first": ..., "last": ...} for the name "Ada Lovelace".',
                    _json_eq(first="Ada", last="Lovelace"),
                ),
                ('Return {"count": ...}: how many vowels are in the word "banana"?', _json_eq(count=3)),
                ('Return {"upper": ...} with the word "agentloom" in upper case.', _json_eq(upper="AGENTLOOM")),
                (
                    'Return {"severity": "high"|"low"} for: "Database is down for all customers."',
                    _json_eq(severity="high"),
                ),
                ('Return {"planet": ...}: which planet is known as the Red Planet?', _json_eq(planet="Mars")),
            ]
        )
    ],
    # reasoning (10)
    *[
        Case(f"logic-{i}", "reasoner", p, _has(w))
        for i, (p, w) in enumerate(
            [
                (
                    "All bloops are razzies and all razzies are lazzies. Are all bloops lazzies? Answer yes or no.",
                    "yes",
                ),
                ("Tom is taller than Ann. Ann is taller than Raj. Who is the shortest?", "Raj"),
                ("If today is Monday, what day is it 10 days from now?", "Thursday"),
                ("A farmer has 17 sheep. All but 9 run away. How many sheep are left?", "9"),
                ("What is the next number: 2, 4, 8, 16, ...?", "32"),
                ("Which is heavier: a kilogram of feathers or a kilogram of iron? Answer 'same' if equal.", "same"),
                ("I have 3 apples and buy 2 dozen more. How many apples do I have?", "27"),
                (
                    "A train leaves at 14:20 and the trip takes 2 hours 55 minutes. When does it arrive (HH:MM)?",
                    "17:15",
                ),
                ("How many minutes are in 3.5 hours?", "210"),
                ("If a shirt costs $40 after a 20% discount, what was the original price in dollars?", "50"),
            ]
        )
    ],
    # translation (5)
    *[
        Case(f"translate-{i}", "translator", p, _has(w))
        for i, (p, w) in enumerate(
            [
                ("Translate 'thank you' into Spanish.", "gracias"),
                ("Translate 'good morning' into French.", "bonjour"),
                ("Translate 'cat' into German.", "katze"),
                ("Translate 'water' into Italian.", "acqua"),
                ("Translate 'friend' into Portuguese.", "amigo"),
            ]
        )
    ],
    # instruction following (5)
    Case(
        "follow-upper",
        "follower",
        "Reply with the word apple in upper case and nothing else.",
        lambda r: r.strip().strip(".") == "APPLE",
    ),
    Case(
        "follow-list",
        "follower",
        "List the primary colors red, blue, yellow as a comma-separated line, lower case.",
        _has("red", "blue", "yellow"),
    ),
    Case(
        "follow-count",
        "follower",
        "Write the numbers one to five as digits separated by spaces.",
        lambda r: "1 2 3 4 5" in r,
    ),
    Case(
        "follow-reverse",
        "follower",
        "Reverse the string 'loom' and reply with the result only.",
        lambda r: "mool" in r.lower(),
    ),
    Case(
        "follow-acronym",
        "follower",
        "Give the acronym of 'service level objective' in capitals, nothing else.",
        lambda r: "SLO" in r,
    ),
    # incident triage (0 additional to keep 80; covered by flows below)
]

assert len(CASES) == 80, len(CASES)

FLOW_CASES = [
    ("sev1", "Checkout API returns 500 for 100% of users in all regions.", "SEV1"),
    ("sev3", "A typo was reported in the footer of the marketing page.", "SEV3"),
]
SUPER_CASES = [
    (
        "plan-and-write",
        "Give two short bullet points on how to reduce API latency, then a one-line summary.",
        ("latency",),
    ),
    ("research", "Name the capital of Japan and its approximate population in millions.", ("tokyo",)),
    ("math-check", "Compute 12 * 12 and double-check the result. State the final number.", ("144",)),
]


@dataclass
class LiveResult:
    run: dict[str, Any]
    reply: str


@pytest.fixture(scope="session")
def live(ctx: Ctx) -> dict[str, LiveResult]:
    """Create the live-model agents and flows, start every model run at once, wait for all of them."""
    agents = {k: _agent(ctx, **spec) for k, spec in AGENT_SPECS.items()}
    jobs: dict[str, str] = {c.id: _start(ctx, agent_id=agents[c.agent]["id"], text=c.prompt) for c in CASES}

    ops_flow = _flow(ctx, _flow_body(agents["ops"]["id"], "Incident triage (live)"))
    assert ctx.c.post(f"/v1/flows/{ops_flow['id']}/publish", headers=ctx.owner).status_code == 200
    for key, text, _ in FLOW_CASES:
        jobs[f"flow-{key}"] = _start(ctx, flow_id=ops_flow["id"], text=text)

    subs = [
        _agent(ctx, name="Researcher", role="sub", systemPrompt="Find facts. Be concise."),
        _agent(ctx, name="Writer", role="sub", systemPrompt="Write clear, short answers."),
    ]
    lead = _agent(ctx, name="Lead (live)", role="super", subAgents=[s["id"] for s in subs], systemPrompt="Coordinate.")
    sup_flow = {
        "name": "Supervisor (live)",
        "nodes": [
            {"id": "t", "type": "trigger"},
            {"id": "s", "type": "superAgent", "data": {"label": "Lead", "refId": lead["id"]}},
            {"id": "o", "type": "output"},
        ],
        "edges": [{"id": "e1", "source": "t", "target": "s"}, {"id": "e2", "source": "s", "target": "o"}],
    }
    sf = _flow(ctx, sup_flow)
    assert ctx.c.post(f"/v1/flows/{sf['id']}/publish", headers=ctx.owner).status_code == 200
    for key, text, _ in SUPER_CASES:
        jobs[f"super-{key}"] = _start(ctx, flow_id=sf["id"], text=text)

    def finish(item: tuple[str, str]) -> tuple[str, LiveResult]:
        key, rid = item
        with _client() as c:
            run = _wait(c, ctx.owner, rid)
            return key, LiveResult(run=run, reply=_reply(c, ctx.owner, rid))

    with ThreadPoolExecutor(max_workers=16) as pool:
        return dict(pool.map(finish, jobs.items()))


@pytest.mark.parametrize("case", CASES, ids=[c.id for c in CASES])
def test_live_agent(ctx: Ctx, live: dict[str, LiveResult], case: Case) -> None:
    res = live[case.id]
    assert res.run["status"] == "succeeded", f"{res.run['status']}: {res.run.get('error')}"
    _assert_real_model(ctx.c, ctx.owner, res.run)
    assert case.prompt not in res.reply, "the reply only echoes the prompt"
    assert case.check(res.reply), f"unexpected answer: {res.reply[:300]!r}"


@pytest.mark.parametrize(("key", "text", "want"), FLOW_CASES, ids=[k for k, _, _ in FLOW_CASES])
def test_live_triage_flow(ctx: Ctx, live: dict[str, LiveResult], key: str, text: str, want: str) -> None:
    res = live[f"flow-{key}"]
    assert res.run["status"] == "succeeded", res.run.get("error")
    assert text not in res.reply, "the reply only echoes the alert"
    _assert_real_model(ctx.c, ctx.owner, res.run)
    assert want in res.reply.upper(), res.reply[:300]


@pytest.mark.parametrize(("key", "text", "want"), SUPER_CASES, ids=[k for k, _, _ in SUPER_CASES])
def test_live_supervisor_flow(
    ctx: Ctx, live: dict[str, LiveResult], key: str, text: str, want: tuple[str, ...]
) -> None:
    res = live[f"super-{key}"]
    assert res.run["status"] == "succeeded", res.run.get("error")
    assert text not in res.reply, "the reply only echoes the goal"
    _assert_real_model(ctx.c, ctx.owner, res.run)
    calls = [e for e in _llm_events(ctx.c, ctx.owner, res.run["id"]) if e["kind"] == "llm.call"]
    assert len(calls) >= 2, "a supervisor run should call the model more than once (route + answer)"
    assert all(w in res.reply.lower() for w in want), res.reply[:300]
