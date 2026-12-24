"""Node handlers, one per front-end node type. Each returns a :class:`NodeResult`; the graph wrapper
records the step, publishes the event and updates run variables.

Human-in-the-loop (``humanApproval`` and high-risk ``tool`` nodes): the handler creates an
``approvals`` row (run -> ``waiting_approval``), records a ``waiting`` step and calls LangGraph
``interrupt()``. The worker resumes the graph with ``Command(resume=...)`` after a decision; the node
then re-runs from the top, finds its approval row and re-reads its status from the database (the
resume payload is never trusted). An approved tool runs with the exact args stored on the approval.
"""

from __future__ import annotations

import time
import uuid
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

from langgraph.types import interrupt

from agentloom.core.llm import ChatMessage, LLMRequest
from agentloom.engine import store
from agentloom.engine.agents import POLICY_KINDS, TOOLGATE_KINDS, run_agent, run_supervisor
from agentloom.engine.conditions import eval_condition, render_template, text
from agentloom.engine.context import RunContext
from agentloom.engine.errors import StepFailed
from agentloom.engine.fill import fill_tool_input
from agentloom.engine.mcp_client import token_from_env


@dataclass
class NodeResult:
    status: str = "ok"  # ok | blocked | error
    output: Any = None
    note: str | None = None
    branch: str | None = None


def _data(node: dict[str, Any]) -> dict[str, Any]:
    d = node.get("data") or {}
    return d if isinstance(d, dict) else {}


def _config(node: dict[str, Any]) -> dict[str, Any]:
    c = _data(node).get("config") or {}
    return c if isinstance(c, dict) else {}


def label_of(node: dict[str, Any]) -> str:
    return str(_data(node).get("label") or node.get("id") or "")


def _agent_for(ctx: RunContext, node: dict[str, Any]) -> dict[str, Any]:
    ref = str(_data(node).get("refId") or "")
    agent = ctx.agents.get(ref)
    if agent is None:
        raise StepFailed("Agent not found: pick one in the node settings")
    return agent


async def await_approval(
    ctx: RunContext,
    node: dict[str, Any],
    *,
    tool_id: str | None,
    args: dict[str, Any],
    risk: str,
    message: str,
    value: Any,
) -> store.ApprovalRow:
    """Create (once) and wait for a human decision. Returns the decided approval row."""
    node_id = str(node["id"])
    appr = await store.find_approval(ctx.tenant_id, ctx.run_id, node_id)
    if appr is None:
        appr = await store.create_approval(
            ctx.tenant_id,
            ctx.run_id,
            node_id=node_id,
            tool_id=tool_id,
            args=args,
            risk=risk,
            message=message,
            ttl_minutes=ctx.settings.approval_ttl_minutes,
        )
        await ctx.record(
            node_id=node_id,
            node_type=str(node.get("type")),
            label=label_of(node),
            status="waiting",
            input=value,
            output=None,
            note=f"Waiting for approval {appr.id}",
            latency_ms=0,
        )
        await ctx.emit(
            {
                "type": "approval",
                "approval": {
                    "id": str(appr.id),
                    "nodeId": node_id,
                    "toolId": tool_id,
                    "args": args,
                    "risk": risk,
                    "message": message,
                    "status": "pending",
                    "expiresAt": appr.expires_at.isoformat(),
                },
            }
        )
        await ctx.emit({"type": "status", "status": "waiting_approval"})
    while appr.status == "pending":
        interrupt({"approval_id": str(appr.id), "node_id": node_id, "tool_id": tool_id, "message": message})
        fresh = await store.get_approval(ctx.tenant_id, appr.id)
        if fresh is None:
            raise StepFailed("approval disappeared")
        appr = fresh
    return appr


def _blocked_by(appr: store.ApprovalRow) -> NodeResult:
    if appr.status == "rejected":
        return NodeResult("blocked", None, f"Rejected by human{': ' + appr.reason if appr.reason else ''}")
    return NodeResult("blocked", None, "Approval expired (no decision in time); nothing was run")


async def handle(ctx: RunContext, node: dict[str, Any], value: Any, variables: dict[str, Any]) -> NodeResult:
    ntype = str(node.get("type"))
    data, cfg = _data(node), _config(node)
    match ntype:
        case "trigger":
            return NodeResult(output=value)
        case "output":
            return NodeResult(output=value)
        case "agent":
            agent = _agent_for(ctx, node)
            if agent.get("role") == "super" and agent.get("sub_agents"):
                r = await run_supervisor(ctx, str(node["id"]), agent, text(value))
            else:
                r = await run_agent(ctx, str(node["id"]), agent, text(value))
            if r.get("blocked"):
                return NodeResult("blocked", None, str(r["blocked"]))
            return NodeResult(output=r["output"])
        case "superAgent":
            agent = _agent_for(ctx, node)
            r = await run_supervisor(ctx, str(node["id"]), agent, text(value))
            if r.get("blocked"):
                return NodeResult("blocked", None, str(r["blocked"]))
            return NodeResult(output=r["output"])
        case "llm":
            choice, task, how = ctx.route(
                {"provider": cfg.get("provider"), "model": cfg.get("model"), "task_kind": cfg.get("task") or "chat"}
            )
            req = LLMRequest(
                provider=choice.provider,
                model=choice.model,
                messages=[
                    ChatMessage(role="system", content=str(cfg.get("prompt") or "You are a helpful assistant.")),
                    ChatMessage(role="user", content=text(value)),
                ],
            )
            resp = await ctx.complete(req, name=f"llm:{label_of(node)}", task=task, route=how)
            return NodeResult(output=resp.text)
        case "guardrail":
            return await _guardrail(ctx, data, cfg, value)
        case "condition":
            expr = str(cfg.get("expression") or "true")
            branch = "true" if eval_condition(expr, variables) else "false"
            return NodeResult(output=value, note=f"{expr} → {branch}", branch=branch)
        case "humanApproval":
            msg = str(cfg.get("message") or label_of(node))
            appr = await await_approval(ctx, node, tool_id=None, args={}, risk="high", message=msg, value=value)
            if appr.status != "approved":
                return _blocked_by(appr)
            return NodeResult(output=value, note="Approved")
        case "tool":
            return await _tool(ctx, node, cfg, value, variables)
        case "mcp":
            return await _mcp(ctx, cfg, value)
        case "transform":
            tpl = str(cfg.get("template") or "{{input}}")
            return NodeResult(output=render_template(tpl, value, variables))
    raise StepFailed(f"Unknown node type '{ntype}'")


async def _guardrail(ctx: RunContext, data: dict[str, Any], cfg: dict[str, Any], value: Any) -> NodeResult:
    ref = str(data.get("refId") or "")
    kinds: list[str] = [k for k in (cfg.get("policies") or []) if k in TOOLGATE_KINDS]
    stage = str(cfg.get("stage") or "input")
    if ref in POLICY_KINDS:
        kind, pstage = POLICY_KINDS[ref]
        kinds.append(kind)
        stage = pstage
    elif ref in TOOLGATE_KINDS:
        kinds.append(ref)
    if not kinds:
        return NodeResult(output=value, note=f"No server-side check for policy '{ref or 'none'}'")
    body = text(value)
    g = await ctx.guard(body, "output" if stage == "output" else "input", sorted(set(kinds)))
    if not g.allowed:
        return NodeResult("blocked", None, "; ".join(f.message for f in g.findings if f.action == "block"))
    if g.redacted_text is not None and g.redacted_text != body:
        return NodeResult(output=g.redacted_text, note="Redacted")
    return NodeResult(output=value)


async def _tool(
    ctx: RunContext, node: dict[str, Any], cfg: dict[str, Any], value: Any, variables: dict[str, Any]
) -> NodeResult:
    node_id = str(node["id"])
    tool_id = str(_data(node).get("refId") or cfg.get("toolId") or "")
    info = (await ctx.catalog()).get(tool_id)
    if info is None:
        raise StepFailed(f"Unknown tool {tool_id}")
    appr = await store.find_approval(ctx.tenant_id, ctx.run_id, node_id)
    if appr is None:
        args = fill_tool_input(info.input_schema, value, cfg, variables)
        res = await ctx.call_tool(node_id, tool_id, args, risk=info.risk)
        if res.status != "needs_approval":
            return _tool_result(res.status, res.output, res.reason)
        msg = f"Run {info.name} ({res.risk or info.risk} risk)? {res.reason or ''}".strip()
        appr = await await_approval(
            ctx, node, tool_id=tool_id, args=args, risk=res.risk or info.risk, message=msg, value=value
        )
    else:
        appr = await await_approval(
            ctx, node, tool_id=tool_id, args=appr.args, risk=appr.risk, message=appr.message, value=value
        )
    if appr.status != "approved":
        return _blocked_by(appr)
    res = await ctx.call_tool(node_id, tool_id, appr.args, risk=info.risk, approval_id=appr.id)
    if res.status == "needs_approval":
        raise StepFailed("toolgate still asks for approval after it was granted")
    return _tool_result(res.status, res.output, res.reason, note="Approved")


def _tool_result(status: str, output: Any, reason: str | None, note: str | None = None) -> NodeResult:
    if status == "ok":
        return NodeResult(output=output, note=note)
    if status == "denied":
        return NodeResult("blocked", None, f"Denied by policy: {reason}")
    raise StepFailed(reason or "tool failed")


async def _mcp(ctx: RunContext, cfg: dict[str, Any], value: Any) -> NodeResult:
    """Call one MCP tool. ``config.server`` is either a URL or the name of a server the tenant registered
    (``/v1/mcp-servers``), which adds its bearer token and its tool allowlist."""
    ref = str(cfg.get("server_url") or cfg.get("serverUrl") or cfg.get("server") or "")
    tool = str(cfg.get("tool") or "")
    if not tool or not ref:
        raise StepFailed("MCP node needs config.server (URL or registered server name) and config.tool")
    token: str | None = None
    source = ref
    if ref.startswith(("http://", "https://")):
        url = ref
    else:
        server = await store.get_mcp_server(ctx.tenant_id, ref)
        if server is None:
            raise StepFailed(f"MCP server '{ref}' is not registered or is disabled")
        if server.tool_allowlist and tool not in server.tool_allowlist:
            return NodeResult("blocked", None, f"Tool '{tool}' is not allowed on MCP server '{ref}'")
        url = server.url
        try:
            token = token_from_env(server.auth_env)
        except ValueError as exc:
            raise StepFailed(f"MCP server '{ref}': {exc}") from exc
    host = (urlparse(url).hostname or "").lower()
    if host not in {h.lower() for h in ctx.settings.mcp_allowlist}:
        return NodeResult("blocked", None, f"MCP server '{host}' is not on the allowlist (AL_MCP_ALLOWLIST)")
    if ctx.mcp_call is None:
        raise StepFailed("MCP client is not configured")
    raw_args = cfg.get("args")
    args: dict[str, Any] = raw_args if isinstance(raw_args, dict) else {"input": text(value)}
    t0 = time.perf_counter()
    try:
        if token:
            result = await ctx.mcp_call(url, tool, dict(args), ctx.settings.mcp_timeout_s, token=token)
        else:
            result = await ctx.mcp_call(url, tool, dict(args), ctx.settings.mcp_timeout_s)
    except Exception as exc:
        await ctx.log_event(
            "mcp.call", level="error", source=f"{source}/{tool}"[:200], message=f"{type(exc).__name__}: {exc}"[:500]
        )
        if isinstance(exc, StepFailed):
            raise
        raise StepFailed(f"MCP call failed: {type(exc).__name__}: {exc}") from exc
    ms = int((time.perf_counter() - t0) * 1000)
    await ctx.log_event("mcp.call", source=f"{source}/{tool}"[:200], message="ok", data={"host": host, "latencyMs": ms})
    return NodeResult(output={"server": host, "tool": tool, "result": result, "latencyMs": ms})


def new_id() -> str:
    return uuid.uuid4().hex
