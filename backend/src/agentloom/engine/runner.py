"""Run executor: claim the run's lease, compile its flow, execute or resume the LangGraph graph from its
checkpoint, and map the outcome to the run state machine (approved design F2):

``queued -> running -> (waiting_approval <-> running) -> succeeded | failed | blocked``;
governor -> ``budget_exceeded`` / ``timed_out`` (with the partial result); all LLM providers down ->
``waiting_provider`` (re-queued with backoff by the worker); user cancel wins over everything.

Idempotency: one worker per run (lease in ``runs``), the graph resumes after the last checkpointed
superstep, a node with a recorded finished step is not executed again, and tool calls go through the
``tool_calls`` ledger keyed ``<run_id>:<node>``.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from langchain_core.runnables import RunnableConfig
from langgraph.types import Command
from redis.asyncio import Redis

from agentloom.core.llm import LLMRegistry, LLMUnavailable
from agentloom.core.logging import run_id_var, tenant_id_var
from agentloom.core.models import RUN_TERMINAL
from agentloom.core.settings import Settings
from agentloom.core.telemetry import RUN_DURATION, RUN_START_LATENCY, RUNS
from agentloom.core.toolgate_client import ToolgateClient
from agentloom.engine import store
from agentloom.engine.conditions import parse_input
from agentloom.engine.context import McpCaller, RunContext, _jsonable
from agentloom.engine.errors import GovernorStop, LeaseLost, RunCancelled, StepFailed, WorkerStopping
from agentloom.engine.governor import Governor, Limits
from agentloom.engine.graph import CompiledFlow, compile_flow, initial_state
from agentloom.engine.mcp_client import call_mcp_tool

log = logging.getLogger("agentloom.engine.runner")

# outcomes returned to the worker
BUSY, SKIPPED, WAITING, REQUEUE, LEASE_LOST = "busy", "skipped", "waiting_approval", "requeue", "lease_lost"


def agent_definition(agent_id: uuid.UUID) -> dict[str, Any]:
    """A one-agent run is the flow ``trigger -> agent -> output``."""
    return {
        "nodes": [
            {"id": "trigger", "type": "trigger", "data": {"label": "Input"}},
            {"id": "agent", "type": "agent", "data": {"label": "Agent", "refId": str(agent_id)}},
            {"id": "output", "type": "output", "data": {"label": "Output"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger", "target": "agent"},
            {"id": "e2", "source": "agent", "target": "output"},
        ],
    }


class Engine:
    def __init__(
        self,
        settings: Settings,
        *,
        redis: Redis,
        toolgate: ToolgateClient,
        llm: LLMRegistry,
        checkpointer: Any,
        worker_id: str,
        mcp_call: McpCaller | None = call_mcp_tool,
        stop_event: asyncio.Event | None = None,
    ) -> None:
        self.settings, self.redis, self.toolgate, self.llm = settings, redis, toolgate, llm
        self.checkpointer, self.worker_id, self.mcp_call = checkpointer, worker_id, mcp_call
        self.stop_event = stop_event or asyncio.Event()
        self.limits = Limits.from_settings(settings)

    # ------------------------------------------------------------------ public
    async def execute(self, run_id: uuid.UUID, tenant_id: uuid.UUID, *, resume: dict[str, Any] | None = None) -> str:
        """Run or resume. Returns a final run status, ``waiting_approval``, ``waiting_provider`` or one of
        ``busy`` (another worker holds the lease), ``skipped`` (nothing to do), ``requeue`` (SIGTERM),
        ``lease_lost``. Unexpected errors propagate so the queue redelivers the message."""
        run_id_var.set(str(run_id))
        tenant_id_var.set(str(tenant_id))
        row = await store.claim_lease(tenant_id, run_id, self.worker_id, self.settings.worker_lease_s)
        if row is None:
            return BUSY
        governor = Governor(
            self.limits, tokens=row.tokens_in + row.tokens_out, cost_usd=row.cost_usd, active_ms_before=row.active_ms
        )
        ctx = RunContext(
            settings=self.settings,
            tenant_id=tenant_id,
            run_id=run_id,
            redis=self.redis,
            toolgate=self.toolgate,
            llm=self.llm,
            governor=governor,
            worker_id=self.worker_id,
            mcp_call=self.mcp_call,
            stop_event=self.stop_event,
        )
        heartbeat = asyncio.create_task(self._heartbeat(ctx))
        try:
            return await self._execute(ctx, row, resume)
        finally:
            heartbeat.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await heartbeat
            if not ctx.lease_lost:
                await store.release_lease(tenant_id, run_id, self.worker_id, governor.segment_ms())
            with contextlib.suppress(Exception):
                await self.llm.tracer.flush()

    async def cancel(self, run_id: uuid.UUID, tenant_id: uuid.UUID) -> str:
        """``runs.cancel``: the API already set ``cancelled``; close approvals and drop the checkpoint.
        A worker executing the run notices at its next step boundary."""
        status = await store.run_status(tenant_id, run_id)
        if status == "cancelled":
            await store.close_pending_approvals(tenant_id, run_id, "run cancelled")
            row = await store.claim_lease(tenant_id, run_id, self.worker_id, self.settings.worker_lease_s)
            if row is not None:
                await self._drop_checkpoint(run_id)
                await store.release_lease(tenant_id, run_id, self.worker_id, 0)
        return status or SKIPPED

    # ------------------------------------------------------------------ internals
    async def _heartbeat(self, ctx: RunContext) -> None:
        every = max(1.0, self.settings.worker_lease_s / 3)
        while True:
            await asyncio.sleep(every)
            ok = await store.renew_lease(ctx.tenant_id, ctx.run_id, self.worker_id, self.settings.worker_lease_s)
            if not ok:
                ctx.lease_lost = True
                log.error("lost the run lease; stopping at the next step")
                return

    async def _definition(self, row: store.RunRow) -> dict[str, Any]:
        if row.definition:
            return row.definition
        if row.agent_id is not None:
            definition = agent_definition(row.agent_id)
        else:
            assert row.flow_id is not None
            flow = await store.get_flow(row.tenant_id, row.flow_id)
            if flow is None:
                raise StepFailed("The flow was deleted before the run started.")
            definition, version, status = flow
            if status != "published" or (row.flow_version is not None and version != row.flow_version):
                raise StepFailed(
                    f"The flow changed after the run was queued (v{row.flow_version} -> v{version}, {status}); "
                    "publish it and start a new run."
                )
        await store.set_definition(row.tenant_id, row.id, definition)
        return definition

    async def _execute(self, ctx: RunContext, row: store.RunRow, resume: dict[str, Any] | None) -> str:
        if row.status in RUN_TERMINAL:
            if row.status != "succeeded":
                await self._drop_checkpoint(row.id)
            return SKIPPED
        try:
            definition = await self._definition(row)
        except StepFailed as exc:
            await self._finish(ctx, "failed", None, str(exc))
            return "failed"
        ctx.agents = await store.get_agents(ctx.tenant_id)
        ctx.steps = await store.get_steps(ctx.tenant_id, ctx.run_id)
        ctx.governor.calls = {h: k for h, k in (await store.ledger_signatures(ctx.tenant_id, ctx.run_id)).items()}
        try:
            compiled = compile_flow(definition, ctx, self.checkpointer)
        except StepFailed as exc:
            await self._finish(ctx, "failed", None, str(exc))
            return "failed"
        config: RunnableConfig = {
            "configurable": {"thread_id": str(ctx.run_id)},
            "recursion_limit": compiled.recursion_limit,
        }
        snapshot = await compiled.graph.aget_state(config)
        pending = list(snapshot.interrupts or ())
        graph_input: Any
        if pending:
            # Resume every interrupt whose approval is decided in the database (the message only wakes us
            # up; the decision itself is always re-read from the approvals table).
            decided: dict[str, Any] = {}
            for i in pending:
                aid = i.value.get("approval_id") if isinstance(i.value, dict) else None
                appr = await store.get_approval(ctx.tenant_id, uuid.UUID(str(aid))) if aid else None
                if appr is not None and appr.status != "pending":
                    decided[i.id] = {"approval_id": str(appr.id), "decision": appr.status}
            if not decided:
                if row.status != "waiting_approval":
                    await store.transition(ctx.tenant_id, ctx.run_id, "waiting_approval")
                return WAITING
            graph_input = Command(resume=decided)
        elif row.status == "waiting_approval":
            return SKIPPED  # nothing is waiting in the graph: an old or duplicate message
        elif snapshot.created_at is not None and not snapshot.next:
            return await self._finalize(ctx, compiled, config)  # finished before a crash, not finalized
        elif snapshot.created_at is not None:
            graph_input = None  # continue from the last checkpoint
        else:
            graph_input = initial_state(parse_input(row.input))

        changed, prev, _ = await store.transition(ctx.tenant_id, ctx.run_id, "running")
        if not changed:
            return SKIPPED
        if prev == "queued":
            RUN_START_LATENCY.observe(max(0.0, (datetime.now(UTC) - row.created_at).total_seconds()))
            RUNS.labels("running").inc()
        if prev != "running":
            await ctx.emit({"type": "status", "status": "running"})

        try:
            result = await compiled.graph.ainvoke(graph_input, config)
        except GovernorStop as exc:
            partial = await self._partial(compiled, config)
            await self._finish(ctx, exc.status, partial, str(exc))
            return exc.status
        except LLMUnavailable as exc:
            return await self._provider_wait(ctx, row, str(exc))
        except RunCancelled:
            await store.close_pending_approvals(ctx.tenant_id, ctx.run_id, "run cancelled")
            await self._drop_checkpoint(ctx.run_id)
            return "cancelled"
        except WorkerStopping:
            return REQUEUE
        except LeaseLost:
            return LEASE_LOST
        if "__interrupt__" in result:
            return WAITING
        return await self._finalize(ctx, compiled, config, result)

    async def _partial(self, compiled: CompiledFlow, config: RunnableConfig) -> dict[str, Any]:
        state = (await compiled.graph.aget_state(config)).values
        values = {k: v for k, v in (state.get("values") or {}).items() if k != "__input__"}
        return {"partial": True, "last": (state.get("last") or {}).get("value"), "values": values}

    async def _finalize(
        self, ctx: RunContext, compiled: CompiledFlow, config: RunnableConfig, state: dict[str, Any] | None = None
    ) -> str:
        if state is None:
            state = dict((await compiled.graph.aget_state(config)).values)
        halted = state.get("halted")
        out = state.get("output") or state.get("last") or {}
        output = out.get("value") if isinstance(out, dict) else None
        if halted:
            status = "blocked" if halted.get("status") == "blocked" else "failed"
            await self._finish(ctx, status, output, str(halted.get("note") or status))
        else:
            await self._finish(ctx, "succeeded", output, None)
            status = "succeeded"
        await self._drop_checkpoint(ctx.run_id)
        return status

    async def _finish(self, ctx: RunContext, status: str, output: Any, error: str | None) -> None:
        changed, _prev, started = await store.transition(
            ctx.tenant_id,
            ctx.run_id,
            status,
            output=_jsonable(output),
            set_output=True,
            error=error,
            reset_provider_attempts=True,
        )
        if not changed:
            return
        RUNS.labels(status).inc()
        if started is not None:
            RUN_DURATION.observe(max(0.0, (datetime.now(UTC) - started).total_seconds()))
        await ctx.emit({"type": "status", "status": status, "error": error})
        await ctx.emit({"type": "done", "status": status, "output": _jsonable(output), "error": error})

    async def _provider_wait(self, ctx: RunContext, row: store.RunRow, error: str) -> str:
        attempts = row.provider_attempts + 1
        if attempts > self.settings.provider_retry_max:
            await self._finish(ctx, "failed", None, f"LLM providers unavailable after {attempts - 1} retries: {error}")
            return "failed"
        delay = min(300.0, self.settings.provider_retry_base_s * 2 ** (attempts - 1))
        await store.transition(
            ctx.tenant_id,
            ctx.run_id,
            "waiting_provider",
            next_attempt_at=datetime.now(UTC) + timedelta(seconds=delay),
            bump_provider_attempts=True,
            error=f"waiting for an LLM provider (attempt {attempts}): {error}",
        )
        await ctx.emit({"type": "status", "status": "waiting_provider", "retryInS": delay})
        return "waiting_provider"

    async def _drop_checkpoint(self, run_id: uuid.UUID) -> None:
        delete = getattr(self.checkpointer, "adelete_thread", None)
        if delete is not None:
            with contextlib.suppress(Exception):
                await delete(str(run_id))
