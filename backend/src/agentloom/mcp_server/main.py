"""AgentLoom as an MCP server (CONTRACTS section 9): ``uvicorn agentloom.mcp_server.main:app --port 8081``.

Streamable HTTP at ``/mcp`` (stateless, JSON responses, so any replica can serve any request), plus
``/healthz`` and ``/metrics``. Auth: ``Authorization: Bearer al_<api key>``; the key maps to its tenant
and acts with its creator's role (RLS scopes every query). Tools: ``list_agents``, ``list_flows``,
``start_run``, ``get_run``, ``list_pending_approvals``. No tool can decide an approval: that stays with
a human in the app.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, Any

from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from prometheus_client import CONTENT_TYPE_LATEST, Counter, generate_latest
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp, Receive, Scope, Send

from agentloom import __version__
from agentloom.core import audit, db, outbox
from agentloom.core.db import tenant_session
from agentloom.core.errors import AppError
from agentloom.core.logging import configure_logging
from agentloom.core.models import Agent, Approval, Flow, Run, RunStep
from agentloom.core.security import API_KEY_PREFIX, Principal, resolve_api_key
from agentloom.core.settings import Settings
from agentloom.core.telemetry import RUNS

MCP_CALLS = Counter("al_mcp_tool_calls_total", "MCP server tool calls", ["tool", "outcome"])
INSTRUCTIONS = (
    "AgentLoom runs AI agents and flows. Typical use: list_flows -> start_run with a flow id -> get_run "
    "until the status is final. A run that pauses for a human shows status 'waiting_approval'; "
    "list_pending_approvals shows what waits, but only a person can approve it in the AgentLoom app."
)


class ToolFailure(ToolError):
    """Raised inside a tool: the client sees ``isError`` with this message, which says how to fix the call."""


async def _principal(ctx: Context[Any, Any]) -> Principal:
    headers = ctx.headers or {}
    auth = headers.get("authorization") or headers.get("Authorization") or ""
    scheme, _, cred = auth.partition(" ")
    if scheme.lower() != "bearer" or not cred.startswith(API_KEY_PREFIX):
        raise ToolFailure(
            "Send 'Authorization: Bearer al_<api key>' (create a key in AgentLoom > Settings > API keys)."
        )
    try:
        return await resolve_api_key(cred.strip())
    except AppError as exc:
        raise ToolFailure(exc.detail) from exc


def _uuid(value: str, what: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError as exc:
        raise ToolFailure(f"{what} must be a UUID like 3f0c...; call list_flows or list_agents to find ids.") from exc


def build_server() -> MCPServer:
    server = MCPServer(name="agentloom", instructions=INSTRUCTIONS, version=__version__)

    @server.tool()
    async def list_agents(ctx: Context[Any, Any], limit: Annotated[int, Field(ge=1, le=200)] = 50) -> dict[str, Any]:
        """List the agents in your AgentLoom workspace (id, name, role, description, tools).

        Use it to find an agent id for start_run. Does not run anything. For multi-step workflows use
        list_flows instead.
        """
        p = await _principal(ctx)
        async with tenant_session(p.tenant_id) as s:
            rows = (
                await s.execute(
                    select(Agent).where(Agent.deleted_at.is_(None)).order_by(Agent.created_at.desc()).limit(limit)
                )
            ).scalars()
            out = [
                {"id": str(a.id), "name": a.name, "role": a.role, "description": a.description[:300], "tools": a.tools}
                for a in rows
            ]
        MCP_CALLS.labels("list_agents", "ok").inc()
        return {"agents": out}

    @server.tool()
    async def list_flows(
        ctx: Context[Any, Any],
        published_only: bool = True,
        limit: Annotated[int, Field(ge=1, le=200)] = 50,
    ) -> dict[str, Any]:
        """List flows (multi-step workflows): id, name, status, version, description.

        Only published flows can be started with start_run; set published_only=false to also see drafts.
        """
        p = await _principal(ctx)
        async with tenant_session(p.tenant_id) as s:
            stmt = select(Flow).where(Flow.deleted_at.is_(None))
            if published_only:
                stmt = stmt.where(Flow.status == "published")
            rows = (await s.execute(stmt.order_by(Flow.created_at.desc()).limit(limit))).scalars()
            out = [
                {
                    "id": str(f.id),
                    "name": f.name,
                    "status": f.status,
                    "version": f.version,
                    "description": f.description[:300],
                }
                for f in rows
            ]
        MCP_CALLS.labels("list_flows", "ok").inc()
        return {"flows": out}

    @server.tool()
    async def start_run(
        ctx: Context[Any, Any],
        flow_id: str | None = None,
        agent_id: str | None = None,
        input: dict[str, Any] | None = None,
        idempotency_key: Annotated[str | None, Field(max_length=200)] = None,
    ) -> dict[str, Any]:
        """Start a run of a published flow OR an agent (give exactly one id) and return its run id at once.

        The run is asynchronous: poll get_run with the returned run_id. input is a JSON object, for a flow
        usually {"text": "..."} or the event payload. Reusing the same idempotency_key returns the same run
        instead of starting a second one. Needs a key whose creator may build (builder, admin or owner).
        """
        p = await _principal(ctx)
        if not p.can("write"):
            raise ToolFailure(f"This API key acts as '{p.role}', which cannot start runs; use a builder's key.")
        if (flow_id is None) == (agent_id is None):
            raise ToolFailure("Give exactly one of flow_id or agent_id.")
        payload = input or {}
        key = idempotency_key or None
        if key:
            async with tenant_session(p.tenant_id) as s:
                old = (await s.execute(select(Run).where(Run.idempotency_key == key))).scalar_one_or_none()
                if old is not None:
                    same = (
                        old.flow_id == (_uuid(flow_id, "flow_id") if flow_id else None)
                        and old.agent_id == (_uuid(agent_id, "agent_id") if agent_id else None)
                        and (old.input or {}) == payload
                    )
                    if not same:
                        raise ToolFailure("That idempotency_key was already used for a different run; use a new key.")
                    return {"run_id": str(old.id), "status": old.status, "replayed": True}
        try:
            async with tenant_session(p.tenant_id) as s:
                fid = _uuid(flow_id, "flow_id") if flow_id else None
                aid = _uuid(agent_id, "agent_id") if agent_id else None
                version: int | None = None
                snapshot: dict[str, Any] | None = None
                if fid is not None:
                    flow = (
                        await s.execute(select(Flow).where(Flow.id == fid, Flow.deleted_at.is_(None)))
                    ).scalar_one_or_none()
                    if flow is None:
                        raise ToolFailure(f"No flow {fid} in this workspace; call list_flows.")
                    if flow.status != "published":
                        raise ToolFailure("That flow is a draft; publish it in AgentLoom first.")
                    version, snapshot = flow.version, dict(flow.definition)
                elif (
                    await s.execute(select(Agent.id).where(Agent.id == aid, Agent.deleted_at.is_(None)))
                ).scalar_one_or_none() is None:
                    raise ToolFailure(f"No agent {aid} in this workspace; call list_agents.")
                lane = "fast" if aid is not None else "flow"
                run = Run(
                    tenant_id=p.tenant_id,
                    flow_id=fid,
                    agent_id=aid,
                    flow_version=version,
                    definition=snapshot,
                    status="queued",
                    input=payload,
                    idempotency_key=key,
                    created_by=p.user_id,
                    lane=lane,
                )
                s.add(run)
                await s.flush()
                await outbox.enqueue(
                    s,
                    tenant_id=p.tenant_id,
                    topic=outbox.TOPIC_RUN_START,
                    key=str(run.id),
                    payload={"run_id": str(run.id), "tenant_id": str(p.tenant_id), "lane": lane},
                )
                await audit.record(
                    s,
                    tenant_id=p.tenant_id,
                    actor=f"mcp:{p.actor}",
                    action="run.start",
                    target_type="run",
                    target_id=run.id,
                    data={"via": "mcp"},
                )
                run_id = run.id
        except IntegrityError as exc:
            raise ToolFailure("That idempotency_key was just used; call start_run again to get its run.") from exc
        RUNS.labels("queued").inc()
        MCP_CALLS.labels("start_run", "ok").inc()
        return {"run_id": str(run_id), "status": "queued", "replayed": False}

    @server.tool()
    async def get_run(ctx: Context[Any, Any], run_id: str, include_steps: bool = False) -> dict[str, Any]:
        """Get a run's status, output and error (and its steps when include_steps=true).

        Final statuses: succeeded, failed, blocked, cancelled, timed_out, budget_exceeded. waiting_approval
        means a person must approve a step in the AgentLoom app; poll again later.
        """
        p = await _principal(ctx)
        rid = _uuid(run_id, "run_id")
        async with tenant_session(p.tenant_id) as s:
            run = await s.get(Run, rid)
            if run is None:
                raise ToolFailure(f"No run {rid} in this workspace.")
            out: dict[str, Any] = {
                "run_id": str(run.id),
                "status": run.status,
                "output": run.output,
                "error": run.error,
                "tokens": run.tokens_in + run.tokens_out,
                "cost_usd": float(run.cost_usd),
                "created_at": run.created_at.isoformat(),
                "finished_at": run.finished_at.isoformat() if run.finished_at else None,
            }
            if include_steps:
                steps = (await s.execute(select(RunStep).where(RunStep.run_id == rid).order_by(RunStep.seq))).scalars()
                out["steps"] = [
                    {"seq": x.seq, "node_id": x.node_id, "type": x.node_type, "status": x.status, "note": x.note}
                    for x in steps
                ]
        MCP_CALLS.labels("get_run", "ok").inc()
        return out

    @server.tool()
    async def list_pending_approvals(
        ctx: Context[Any, Any], limit: Annotated[int, Field(ge=1, le=200)] = 50
    ) -> dict[str, Any]:
        """List steps waiting for a human decision (run, tool, risk, message, expiry).

        Read-only: approving or rejecting is only possible for a person in the AgentLoom app, never
        through MCP.
        """
        p = await _principal(ctx)
        async with tenant_session(p.tenant_id) as s:
            rows = (
                await s.execute(
                    select(Approval).where(Approval.status == "pending").order_by(Approval.created_at).limit(limit)
                )
            ).scalars()
            out = [
                {
                    "approval_id": str(a.id),
                    "run_id": str(a.run_id),
                    "tool_id": a.tool_id,
                    "risk": a.risk,
                    "message": a.message[:500],
                    "expires_at": a.expires_at.isoformat(),
                }
                for a in rows
            ]
        MCP_CALLS.labels("list_pending_approvals", "ok").inc()
        return {"approvals": out, "note": "Decisions are made by a person in the AgentLoom app."}

    async def healthz(_: Request) -> Response:
        return JSONResponse({"status": "ok", "version": __version__})

    async def metrics(_: Request) -> Response:
        return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)

    server.custom_route("/healthz", methods=["GET"])(healthz)
    server.custom_route("/metrics", methods=["GET"])(metrics)

    return server


class RequireApiKey:
    """401 at the HTTP layer for /mcp requests without ``Bearer al_...`` (tools re-check the key itself)."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"].startswith("/mcp"):
            headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
            scheme, _, cred = headers.get("authorization", "").partition(" ")
            if scheme.lower() != "bearer" or not cred.startswith(API_KEY_PREFIX):
                resp = JSONResponse(
                    {"error": "unauthorized", "detail": "Send 'Authorization: Bearer al_<api key>'."},
                    status_code=401,
                    headers={"WWW-Authenticate": "Bearer"},
                )
                await resp(scope, receive, send)
                return
        await self.app(scope, receive, send)


def create_app(settings: Settings | None = None) -> Starlette:
    if settings is None:
        os.environ.setdefault("AL_SERVICE_NAME", "agentloom-mcp")
        settings = Settings()
    configure_logging(settings.log_level, settings.log_json)
    server = build_server()
    # host 0.0.0.0: no localhost-only DNS-rebinding guard; the service is cluster-internal and needs an API key
    app = server.streamable_http_app(
        streamable_http_path="/mcp",
        stateless_http=True,
        json_response=True,
        host="0.0.0.0",  # noqa: S104
    )
    inner = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(a: Starlette) -> AsyncIterator[None]:
        owns = not db.is_initialised()
        db.init_db(settings)
        try:
            async with inner(a):
                yield
        finally:
            if owns:
                await db.dispose_db()

    app.router.lifespan_context = lifespan
    app.add_middleware(RequireApiKey)
    return app


def __getattr__(name: str) -> Starlette:
    """Lazy ``app`` (``uvicorn agentloom.mcp_server.main:app``) so imports never read the environment."""
    if name == "app":
        instance = create_app()
        globals()["app"] = instance
        return instance
    raise AttributeError(name)
