"""Agent execution: a single agent (port of the front end's ``runAgent``) and a supervisor that
delegates to sub agents through :class:`HandoffContract` / :class:`ResultEnvelope` (design F2).

Single agent: input guardrails -> auto-run up to 4 low/medium-risk tools whose args can be filled
from the text (high-risk tools are never auto-run by an agent; they need a ``tool`` node and a
human) -> one LLM call -> output guardrails.

Supervisor: each turn it sees only the goal and the compact envelopes so far, and picks the next
sub agent or ``FINISH`` (``Command(goto=...)`` in the design; here the choice is a JSON reply). A
reply that is not a valid choice falls back to the configured order. Each delegation is a
separate, context-isolated sub-agent run; its reply is checked against the sub agent's
``output_schema`` and re-asked up to ``max_reasks`` times. Every delegation is recorded as its own
run step ``<node>/<agent>#<turn>`` so a crash mid-supervisor resumes without re-running finished
delegations.
"""

from __future__ import annotations

import json
import time
from typing import Any

from agentloom.core.llm import ChatMessage, LLMRequest
from agentloom.core.llm.mock import SCHEMA_PREFIX, SUPERVISOR_MARKER
from agentloom.engine.conditions import js_stringify, text
from agentloom.engine.context import RunContext
from agentloom.engine.contracts import Budget, EnvelopeUsage, HandoffContract, ResultEnvelope, schema_errors
from agentloom.engine.fill import fill_tool_input

# front-end guardrail policy ids -> toolgate guardrail kinds (and the stage they apply to)
POLICY_KINDS: dict[str, tuple[str, str]] = {
    "gr-pii": ("pii-redaction", "input"),
    "gr-injection": ("prompt-injection", "input"),
    "gr-length": ("max-length", "input"),
    "gr-topic": ("topic-block", "input"),
    "gr-secret": ("secret-leak", "output"),
}
TOOLGATE_KINDS = {"pii-redaction", "prompt-injection", "max-length", "topic-block", "secret-leak"}
MAX_AUTO_TOOLS = 4


def policy_kinds(policy_ids: list[str], stage: str) -> list[str]:
    """Toolgate kinds for an agent's guardrail ids. Output checks also run the input-stage redactors."""
    out: list[str] = []
    for pid in policy_ids:
        kind, pstage = POLICY_KINDS.get(pid, (pid if pid in TOOLGATE_KINDS else "", ""))
        if not kind:
            continue
        if pstage in ("", stage) or (stage == "output" and kind == "pii-redaction"):
            out.append(kind)
    return sorted(set(out))


def _findings(check: Any) -> str:
    return "; ".join(f.message for f in check.findings if f.action == "block") or "blocked by guardrail"


async def _tool_lines(ctx: RunContext, tool_ids: list[str]) -> str:
    cat = await ctx.catalog()
    return "\n".join(f"- {t}: {cat[t].description}" for t in tool_ids if t in cat)


def agent_messages(agent: dict[str, Any], user: str, tool_lines: str, extra: str | None) -> list[ChatMessage]:
    """Port of ``buildAgentMessages``."""
    parts = [
        agent.get("system_prompt") or "",
        f"Tools you can use:\n{tool_lines}" if tool_lines else "",
        extra or "",
        f"{SCHEMA_PREFIX}{json.dumps(agent['output_schema'])}" if agent.get("output_schema") else "",
    ]
    return [
        ChatMessage(role="system", content="\n\n".join(p for p in parts if p)),
        ChatMessage(role="user", content=user),
    ]


async def _auto_tools(
    ctx: RunContext, node_key: str, agent: dict[str, Any], body: str, allowed: list[str], max_calls: int
) -> list[dict[str, Any]]:
    cat = await ctx.catalog()
    calls: list[dict[str, Any]] = []
    for tid in allowed[:MAX_AUTO_TOOLS]:
        if len(calls) >= max_calls:
            break
        info = cat.get(tid)
        if info is None or info.risk == "high":
            continue
        args = fill_tool_input(info.input_schema, body)
        res = await ctx.call_tool(f"{node_key}:{tid}", tid, args, risk=info.risk)
        calls.append(
            {"tool": tid, "ok": res.status == "ok", "output": res.output if res.status == "ok" else res.reason}
        )
    return calls


async def run_agent(
    ctx: RunContext,
    node_key: str,
    agent: dict[str, Any],
    user_text: str,
    *,
    allowed_tools: list[str] | None = None,
    max_tool_calls: int = MAX_AUTO_TOOLS,
    extra: str | None = None,
) -> dict[str, Any]:
    """One agent turn. Returns ``{"output", "blocked"?, "calls", "usage"}``."""
    t0 = time.perf_counter()
    in_kinds = policy_kinds(agent.get("guardrails") or [], "input")
    body = user_text
    if in_kinds:
        g = await ctx.guard(body, "input", in_kinds)
        if not g.allowed:
            return {"output": None, "blocked": _findings(g), "calls": [], "usage": {}}
        body = g.redacted_text if g.redacted_text is not None else body
    tools = allowed_tools if allowed_tools is not None else list(agent.get("tools") or [])
    calls = await _auto_tools(ctx, node_key, agent, body, tools, max_tool_calls)
    context = f"Context gathered:\n{text({'tools': calls})[:4000]}" if calls else None
    extra_text = "\n\n".join(x for x in (extra, context) if x) or None
    choice, task, how = ctx.route(agent)
    req = LLMRequest(
        provider=choice.provider,
        model=choice.model,
        messages=agent_messages(agent, body, await _tool_lines(ctx, tools), extra_text),
        temperature=float(agent.get("temperature") or 0.2),
        json=bool(agent.get("output_schema")),
    )
    resp = await ctx.complete(req, name=f"agent:{agent.get('name', '?')}", task=task, route=how)
    reply = resp.text
    out_kinds = policy_kinds(agent.get("guardrails") or [], "output")
    if out_kinds:
        og = await ctx.guard(reply, "output", out_kinds)
        if not og.allowed:
            return {"output": None, "blocked": _findings(og), "calls": calls, "usage": {}}
        reply = og.redacted_text if og.redacted_text is not None else reply
    usage = {"tokens_in": resp.usage.input, "tokens_out": resp.usage.output, "cost_usd": resp.cost_usd}
    return {
        "output": {"reply": reply, "tools": calls, "latencyMs": int((time.perf_counter() - t0) * 1000)},
        "calls": calls,
        "usage": usage,
    }


def _parse_json(reply: str) -> Any:
    s = reply.strip()
    if s.startswith("```"):
        s = s.strip("`")
        s = s[s.find("\n") + 1 :] if "\n" in s else s
    try:
        return json.loads(s)
    except ValueError:
        start, end = s.find("{"), s.rfind("}")
        if 0 <= start < end:
            try:
                return json.loads(s[start : end + 1])
            except ValueError:
                return None
        return None


async def delegate(ctx: RunContext, node_key: str, sub: dict[str, Any], contract: HandoffContract) -> ResultEnvelope:
    """Run one sub agent on a contract and return a validated envelope (re-asks on bad output)."""
    name = sub.get("name", "sub agent")
    allowed = [t for t in (sub.get("tools") or []) if t in contract.allowed_tools]
    spec = {**sub, "output_schema": contract.output_schema}
    usage = EnvelopeUsage()
    feedback: str | None = None
    for attempt in range(ctx.governor.limits.max_reasks + 1):
        user = json.dumps(contract.model_dump(mode="json"), ensure_ascii=False)
        r = await run_agent(
            ctx,
            f"{node_key}#{attempt}",
            spec,
            user,
            allowed_tools=allowed if attempt == 0 else [],
            max_tool_calls=contract.budget.max_tool_calls,
            extra=feedback,
        )
        u = r.get("usage") or {}
        usage = EnvelopeUsage(
            tokens_in=usage.tokens_in + int(u.get("tokens_in", 0)),
            tokens_out=usage.tokens_out + int(u.get("tokens_out", 0)),
            tool_calls=usage.tool_calls + len(r.get("calls") or []),
            cost_usd=usage.cost_usd + float(u.get("cost_usd", 0.0)),
        )
        if r.get("blocked"):
            return ResultEnvelope(agent=name, status="blocked", error=str(r["blocked"]), usage=usage)
        reply = str((r.get("output") or {}).get("reply", ""))
        if usage.tokens_in + usage.tokens_out > contract.budget.max_tokens:
            return ResultEnvelope(agent=name, status="failed", error="sub agent exceeded its token budget", usage=usage)
        if not contract.output_schema:
            return ResultEnvelope(agent=name, status="ok", output={"reply": reply}, usage=usage)
        data = _parse_json(reply)
        errs = ["reply is not valid JSON"] if data is None else schema_errors(data, contract.output_schema)
        if not errs:
            conf = data.get("confidence") if isinstance(data, dict) else None
            evidence = data.get("evidence") if isinstance(data, dict) else None
            return ResultEnvelope(
                agent=name,
                status="ok",
                output=data,
                confidence=float(conf) if isinstance(conf, int | float) and 0 <= conf <= 1 else None,
                evidence=[str(e) for e in evidence][:50] if isinstance(evidence, list) else [],
                usage=usage,
            )
        feedback = "Your previous reply was rejected: " + "; ".join(errs) + ". Reply again with JSON only."
    return ResultEnvelope(
        agent=name, status="failed", error=f"output did not match the schema after re-asks: {feedback}", usage=usage
    )


def _route_prompt(
    sup: dict[str, Any], goal: str, names: list[str], asked: list[str], envs: list[ResultEnvelope]
) -> str:
    return "\n".join(
        [
            sup.get("system_prompt") or "You are a supervisor.",
            SUPERVISOR_MARKER,
            "Pick the next sub agent for the goal, or FINISH when the envelopes answer it.",
            'Reply with JSON only: {"next": "<agent name>" | "FINISH", "reason": "..."}',
            f"Candidates: {', '.join(names)}",
            f"Already asked: {', '.join(asked)}",
            f"Goal: {goal[:2000]}",
            f"Envelopes so far: {js_stringify([e.compact() for e in envs])[:6000]}",
        ]
    )


async def run_supervisor(ctx: RunContext, node_id: str, sup: dict[str, Any], goal_text: str) -> dict[str, Any]:
    """Supervisor loop. Returns ``{"output", "blocked"?}``; raises ``BudgetExceeded`` on the turn limit."""
    t0 = time.perf_counter()
    in_kinds = policy_kinds(sup.get("guardrails") or [], "input")
    goal = goal_text
    if in_kinds:
        g = await ctx.guard(goal, "input", in_kinds)
        if not g.allowed:
            return {"output": None, "blocked": _findings(g)}
        goal = g.redacted_text if g.redacted_text is not None else goal
    subs = [ctx.agents[s] for s in (sup.get("sub_agents") or []) if s in ctx.agents]
    by_name = {s["name"]: s for s in subs}
    names = list(by_name)
    envelopes: list[ResultEnvelope] = []
    asked: list[str] = []
    turns = 0
    while names:
        ctx.governor.check()
        choice, task, how = ctx.route(sup, "route")
        req = LLMRequest(
            provider=choice.provider,
            model=choice.model,
            messages=[
                ChatMessage(role="system", content=_route_prompt(sup, goal, names, asked, envelopes)),
                ChatMessage(role="user", content=goal[:4000]),
            ],
            temperature=0.0,
            json=True,
        )
        decision = _parse_json(
            (await ctx.complete(req, name=f"supervisor:{sup.get('name')}", task=task, route=how)).text
        )
        nxt = decision.get("next") if isinstance(decision, dict) else None
        if nxt == "FINISH" and asked:
            break
        if nxt not in by_name or asked.count(str(nxt)) > ctx.governor.limits.max_reasks:
            nxt = next((n for n in names if n not in asked), None)  # fall back to the configured order
            if nxt is None:
                break
        turns += 1
        ctx.governor.check_turn(turns)
        sub = by_name[str(nxt)]
        step_id = f"{node_id}/{_slug(sub['name'])}#{turns}"
        done = ctx.recorded(step_id)
        if done is not None and isinstance(done.output, dict) and "status" in done.output:
            env = ResultEnvelope.model_validate(done.output)
        else:
            contract = HandoffContract(
                goal=goal[:4000],
                inputs={
                    "task": goal[:2000],
                    "from": sup.get("name", "supervisor"),
                    "prior": [e.compact(500) for e in envelopes],
                },
                allowed_tools=list(sub.get("tools") or []),
                budget=Budget(),
                output_schema=sub.get("output_schema"),
            )
            s0 = time.perf_counter()
            env = await delegate(ctx, step_id, sub, contract)
            env = ResultEnvelope.model_validate(env.model_dump())  # the supervisor only reads validated envelopes
            await ctx.record(
                node_id=step_id,
                node_type="agent",
                label=f"{sup.get('name')} -> {sub['name']}",
                status={"ok": "ok", "blocked": "blocked", "needs_approval": "waiting"}.get(env.status, "error"),
                input=contract.model_dump(mode="json"),
                output=env.model_dump(mode="json"),
                note=env.error,
                latency_ms=int((time.perf_counter() - s0) * 1000),
            )
        envelopes.append(env)
        asked.append(sub["name"])
    choice, task, how = ctx.route(sup)
    final = LLMRequest(
        provider=choice.provider,
        model=choice.model,
        messages=[
            ChatMessage(
                role="system",
                content=(sup.get("system_prompt") or "")
                + "\n\nCombine the sub-agent results into one answer. Results:\n"
                + js_stringify([e.compact() for e in envelopes])[:8000],
            ),
            ChatMessage(role="user", content=goal[:4000]),
        ],
        temperature=float(sup.get("temperature") or 0.2),
    )
    resp = await ctx.complete(final, name=f"supervisor:{sup.get('name')}", task=task, route=how)
    reply = resp.text
    out_kinds = policy_kinds(sup.get("guardrails") or [], "output")
    if out_kinds:
        og = await ctx.guard(reply, "output", out_kinds)
        if not og.allowed:
            return {"output": None, "blocked": _findings(og)}
        reply = og.redacted_text if og.redacted_text is not None else reply
    return {
        "output": {
            "reply": reply,
            "subAgents": [e.compact() for e in envelopes],
            "turns": turns,
            "latencyMs": int((time.perf_counter() - t0) * 1000),
        }
    }


def _slug(name: str) -> str:
    return "-".join("".join(ch.lower() if ch.isalnum() else " " for ch in name).split()) or "agent"
