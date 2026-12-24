"""Per-run services handed to node handlers: step recording + events, governed LLM calls, ledgered
tool calls through toolgate, guardrail checks, the tool catalog and the MCP client."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from redis.asyncio import Redis

from agentloom.core.events import publish_event
from agentloom.core.llm import LLMRegistry, LLMRequest, LLMResponse
from agentloom.core.llm.routing import ModelChoice
from agentloom.core.settings import Settings
from agentloom.core.telemetry import RUN_STEPS
from agentloom.core.toolgate_client import ExecuteResult, GuardrailCheck, ToolgateClient, ToolgateUnavailable, ToolInfo
from agentloom.engine import store
from agentloom.engine.errors import LeaseLost, RunCancelled, StepFailed, WorkerStopping
from agentloom.engine.governor import Governor, call_signature

log = logging.getLogger("agentloom.engine")

# (server_url, tool, args, timeout_s) -> result; a ``token=`` keyword is passed only for servers with auth.
McpCaller = Callable[..., Awaitable[Any]]

_CATALOG: dict[str, tuple[float, dict[str, ToolInfo]]] = {}
CATALOG_TTL_S = 60.0
MAX_TOOL_RESULT_CHARS = 20_000


def _jsonable(value: Any) -> Any:
    """Round-trip through JSON so checkpoints and JSONB columns only ever see plain JSON."""
    return json.loads(json.dumps(value, default=str))


def cap_result(value: Any, limit: int = MAX_TOOL_RESULT_CHARS) -> Any:
    """Design F6 'size cap': keep the head of very large tool results."""
    raw = json.dumps(value, default=str)
    if len(raw) <= limit:
        return value
    return {"truncated": True, "head": raw[:limit], "original_chars": len(raw)}


@dataclass
class ToolOutcome:
    status: str  # ok | needs_approval | denied | error
    output: Any = None
    reason: str | None = None
    risk: str | None = None
    reused: bool = False


@dataclass
class RunContext:
    settings: Settings
    tenant_id: uuid.UUID
    run_id: uuid.UUID
    redis: Redis
    toolgate: ToolgateClient
    llm: LLMRegistry
    governor: Governor
    worker_id: str
    mcp_call: McpCaller | None = None
    steps: dict[str, store.StepRow] = field(default_factory=dict)
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    agents: dict[str, dict[str, Any]] = field(default_factory=dict)
    lease_lost: bool = False
    step_count: int = 0

    # ---------------------------------------------------------------- events and steps
    async def emit(self, event: dict[str, Any]) -> None:
        try:
            await asyncio.wait_for(publish_event(self.redis, self.run_id, _jsonable(event)), timeout=2.0)
        except Exception:
            log.warning("could not publish run event", exc_info=True)

    async def log_event(
        self, kind: str, *, level: str = "info", source: str = "", message: str = "", data: dict[str, Any] | None = None
    ) -> None:
        """Operations log (``run_events``). Never fails the run: a lost log row is only logged."""
        try:
            await store.add_event(
                self.tenant_id,
                self.run_id,
                kind,
                level=level,
                source=source,
                message=message,
                data=_jsonable(data or {}),
            )
        except Exception:
            log.warning("could not write run event %s", kind, exc_info=True)

    def recorded(self, node_id: str) -> store.StepRow | None:
        """A finished step recorded before a crash/redelivery (not ``waiting``)."""
        s = self.steps.get(node_id)
        return s if s is not None and s.status != "waiting" else None

    async def record(
        self,
        *,
        node_id: str,
        node_type: str,
        label: str,
        status: str,
        input: Any,
        output: Any,
        note: str | None,
        latency_ms: int,
    ) -> int:
        inp, out = _jsonable(cap_result(input)), _jsonable(cap_result(output))
        seq = await store.record_step(
            self.tenant_id,
            self.run_id,
            node_id=node_id,
            node_type=node_type,
            label=label,
            status=status,
            input=inp,
            output=out,
            note=note,
            latency_ms=latency_ms,
        )
        self.steps[node_id] = store.StepRow(seq, node_id, status, out, note)
        RUN_STEPS.labels(node_type, status).inc()
        if status in ("error", "blocked"):
            await self.log_event(
                f"step.{status}",
                level="error" if status == "error" else "warn",
                source=f"{node_type}:{label}"[:200],
                message=note or "",
                data={"seq": seq, "nodeId": node_id},
            )
        await self.emit(
            {
                "type": "step",
                "step": {
                    "seq": seq,
                    "nodeId": node_id,
                    "nodeType": node_type,
                    "label": label,
                    "status": status,
                    "output": out,
                    "note": note,
                    "latencyMs": latency_ms,
                },
            }
        )
        return seq

    async def checkpoint_guard(self) -> None:
        """Between steps: lease, cancel flag, SIGTERM and run-wide limits."""
        if self.lease_lost:
            raise LeaseLost("lease lost")
        status = await store.run_status(self.tenant_id, self.run_id)
        if status == "cancelled":
            raise RunCancelled("cancelled")
        if self.stop_event.is_set():
            raise WorkerStopping("worker is stopping")
        self.step_count += 1
        if self.step_count > self.governor.limits.max_steps:
            from agentloom.engine.errors import BudgetExceeded

            raise BudgetExceeded("steps", f"Run exceeded {self.governor.limits.max_steps} steps.")
        self.governor.check()

    # ---------------------------------------------------------------- LLM
    def route(self, agent: dict[str, Any], task: str | None = None) -> tuple[ModelChoice, str, str]:
        """Provider/model for one LLM call of ``agent`` doing ``task`` (inferred when ``None``)."""
        return self.llm.route(agent, task)

    async def complete(
        self, req: LLMRequest, *, name: str, task: str | None = None, route: str | None = None
    ) -> LLMResponse:
        self.governor.check()
        meta = {"run_id": str(self.run_id), **({"task": task} if task else {}), **({"route": route} if route else {})}
        try:
            resp = await self.llm.complete(req, trace_id=str(self.run_id), name=name, metadata=meta)
        except Exception as exc:
            await self.log_event(
                "llm.error",
                level="error",
                source=name,
                message=f"{type(exc).__name__}: {exc}"[:500],
                data={"provider": req.provider, "model": req.model, "task": task},
            )
            raise
        await store.charge(self.tenant_id, self.run_id, resp.usage.input, resp.usage.output, resp.cost_usd)
        self.governor.charge(resp.usage.input + resp.usage.output, resp.cost_usd)
        await self.log_event(
            "llm.call",
            source=name,
            message=f"{resp.provider}:{resp.model}",
            data={
                "provider": resp.provider,
                "model": resp.model,
                "requested": f"{req.provider}:{req.model}",
                "task": task,
                "route": route,
                "tokensIn": resp.usage.input,
                "tokensOut": resp.usage.output,
                "costUsd": resp.cost_usd,
                "latencyMs": resp.latency_ms,
            },
        )
        return resp

    # ---------------------------------------------------------------- toolgate
    async def catalog(self) -> dict[str, ToolInfo]:
        key = self.settings.toolgate_url
        hit = _CATALOG.get(key)
        if hit and time.monotonic() - hit[0] < CATALOG_TTL_S:
            return hit[1]
        tools = {t.id: t for t in await self.toolgate.list_tools()}
        _CATALOG[key] = (time.monotonic(), tools)
        return tools

    async def guard(
        self, text: str, direction: Literal["input", "output"], kinds: list[str], options: dict[str, Any] | None = None
    ) -> GuardrailCheck:
        try:
            return await self.toolgate.check_guardrails(text, direction, kinds, options)
        except ToolgateUnavailable as exc:  # fail closed: no guardrail, no step
            raise StepFailed(f"Guardrail service unavailable: {exc}") from exc

    async def call_tool(
        self,
        node_key: str,
        tool_id: str,
        args: dict[str, Any],
        *,
        risk: str = "high",
        approval_id: uuid.UUID | None = None,
    ) -> ToolOutcome:
        """Execute a tool exactly once per ``<run_id>:<node_key>`` (design F6: idempotency key = run + step).

        A finished ledger row is reused. A ``started`` row means a worker died mid-call: a low-risk
        (read-only) tool is called again, anything else fails the step instead of risking a second
        side effect. ``needs_approval`` and unreachable toolgate leave no ledger row.
        """
        key = f"{self.run_id}:{node_key}"
        args_hash = call_signature(tool_id, args)
        row = await store.ledger_get(self.tenant_id, key)
        if row is not None and row.status in ("ok", "error"):
            res = row.result or {}
            return ToolOutcome(res.get("status", row.status), res.get("output"), res.get("reason"), reused=True)
        if row is not None and row.status == "started" and risk != "low":
            raise StepFailed(
                f"Tool '{tool_id}' was interrupted by a worker crash and its outcome is unknown; "
                "it is not repeated automatically. Check the target system, then start a new run."
            )
        self.governor.note_call(tool_id, args, key)
        await store.ledger_start(
            self.tenant_id,
            self.run_id,
            key=key,
            node_key=node_key,
            tool_id=tool_id,
            args_hash=args_hash,
            args=args,
            approval_id=approval_id,
        )
        res = await self._execute(key, tool_id, args, approval_id)
        if res.status == "needs_approval":
            await store.ledger_drop(self.tenant_id, key)
            return ToolOutcome("needs_approval", reason=res.reason, risk=res.risk or "high")
        outcome = self._outcome(res)
        await store.ledger_finish(
            self.tenant_id,
            key,
            "ok" if outcome.status == "ok" else "error",
            _jsonable({"status": outcome.status, "output": cap_result(outcome.output), "reason": outcome.reason}),
        )
        await self.log_event(
            "tool.call",
            level="info" if outcome.status == "ok" else "warn",
            source=tool_id,
            message=outcome.status if outcome.reason is None else f"{outcome.status}: {outcome.reason}"[:500],
            data={"nodeKey": node_key, "toolId": tool_id, "status": outcome.status, "risk": risk},
        )
        return outcome

    async def _execute(
        self, key: str, tool_id: str, args: dict[str, Any], approval_id: uuid.UUID | None
    ) -> ExecuteResult:
        for attempt in range(3):
            try:
                res = await self.toolgate.execute(
                    tenant_id=self.tenant_id,
                    run_id=self.run_id,
                    tool_id=tool_id,
                    args=args,
                    approval_id=approval_id,
                    idempotency_key=key,
                )
            except ToolgateUnavailable as exc:
                if "unreachable" in str(exc):  # never reached toolgate: nothing ran
                    await store.ledger_drop(self.tenant_id, key)
                raise StepFailed(f"Tool service unavailable: {exc}") from exc
            if res.status == "rate_limited" and attempt < 2:  # rejected before running: safe to wait and retry
                await asyncio.sleep(min(10.0, res.retry_after_s or 1.0))
                self.governor.check()
                continue
            return res
        return res

    @staticmethod
    def _outcome(res: ExecuteResult) -> ToolOutcome:
        if res.status == "ok":
            return ToolOutcome("ok", res.output)
        if res.status == "denied":
            return ToolOutcome("denied", reason=res.reason or "denied by policy")
        return ToolOutcome("error", reason=f"{res.status}: {res.reason or 'tool failed'}")


def stable_hash(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()[:16]
