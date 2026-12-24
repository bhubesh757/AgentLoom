"""Engine persistence. Every function opens its own short tenant transaction (RLS-scoped) and returns
plain data, so no ORM object or session crosses an ``await`` of LLM/tool work.

Run status writes never overwrite a terminal state (a user's cancel always wins), and the lease
columns make sure only one worker executes a run at a time.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

from sqlalchemy import delete, func, or_, select, update

from agentloom.core.db import tenant_session
from agentloom.core.models import RUN_TERMINAL, Agent, Approval, Flow, McpServer, Run, RunEvent, RunStep, ToolCall


@dataclass(frozen=True, slots=True)
class RunRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    flow_id: uuid.UUID | None
    agent_id: uuid.UUID | None
    flow_version: int | None
    status: str
    input: dict[str, Any]
    definition: dict[str, Any] | None
    tokens_in: int
    tokens_out: int
    cost_usd: float
    created_at: datetime
    started_at: datetime | None
    active_ms: int
    provider_attempts: int
    lane: str

    @classmethod
    def of(cls, r: Run) -> RunRow:
        return cls(
            id=r.id,
            tenant_id=r.tenant_id,
            flow_id=r.flow_id,
            agent_id=r.agent_id,
            flow_version=r.flow_version,
            status=r.status,
            input=dict(r.input or {}),
            definition=r.definition,
            tokens_in=r.tokens_in,
            tokens_out=r.tokens_out,
            cost_usd=float(r.cost_usd or 0),
            created_at=r.created_at,
            started_at=r.started_at,
            active_ms=int(r.active_ms or 0),
            provider_attempts=int(r.provider_attempts or 0),
            lane=r.lane,
        )


@dataclass(frozen=True, slots=True)
class StepRow:
    seq: int
    node_id: str
    status: str
    output: Any
    note: str | None


@dataclass(frozen=True, slots=True)
class ApprovalRow:
    id: uuid.UUID
    node_id: str
    tool_id: str | None
    args: dict[str, Any]
    status: str
    risk: str
    message: str
    expires_at: datetime
    reason: str | None

    @classmethod
    def of(cls, a: Approval) -> ApprovalRow:
        return cls(a.id, a.node_id, a.tool_id, dict(a.args or {}), a.status, a.risk, a.message, a.expires_at, a.reason)


@dataclass(frozen=True, slots=True)
class LedgerRow:
    idempotency_key: str
    tool_id: str
    args_hash: str
    status: str
    result: Any
    approval_id: uuid.UUID | None


def _now() -> datetime:
    return datetime.now(UTC)


# ------------------------------------------------------------------ runs and leases
async def get_run(tenant_id: uuid.UUID, run_id: uuid.UUID) -> RunRow | None:
    async with tenant_session(tenant_id) as db:
        r = await db.get(Run, run_id)
        return RunRow.of(r) if r else None


async def claim_lease(tenant_id: uuid.UUID, run_id: uuid.UUID, owner: str, lease_s: float) -> RunRow | None:
    """Take (or renew) the run's lease. ``None`` when another live worker holds it."""
    now = _now()
    async with tenant_session(tenant_id) as db:
        res = await db.execute(
            update(Run)
            .where(
                Run.id == run_id,
                or_(Run.lease_owner.is_(None), Run.lease_expires_at < now, Run.lease_owner == owner),
            )
            .values(lease_owner=owner, lease_expires_at=now + timedelta(seconds=lease_s))
            .returning(Run)
        )
        r = res.scalar_one_or_none()
        return RunRow.of(r) if r else None


async def renew_lease(tenant_id: uuid.UUID, run_id: uuid.UUID, owner: str, lease_s: float) -> bool:
    async with tenant_session(tenant_id) as db:
        res = await db.execute(
            update(Run)
            .where(Run.id == run_id, Run.lease_owner == owner)
            .values(lease_expires_at=_now() + timedelta(seconds=lease_s))
        )
        return bool(res.rowcount)  # type: ignore[attr-defined]


async def release_lease(tenant_id: uuid.UUID, run_id: uuid.UUID, owner: str, add_active_ms: int) -> None:
    async with tenant_session(tenant_id) as db:
        await db.execute(
            update(Run)
            .where(Run.id == run_id, Run.lease_owner == owner)
            .values(lease_owner=None, lease_expires_at=None, active_ms=Run.active_ms + max(0, add_active_ms))
        )


async def set_definition(tenant_id: uuid.UUID, run_id: uuid.UUID, definition: dict[str, Any]) -> None:
    async with tenant_session(tenant_id) as db:
        await db.execute(update(Run).where(Run.id == run_id, Run.definition.is_(None)).values(definition=definition))


async def transition(
    tenant_id: uuid.UUID,
    run_id: uuid.UUID,
    status: str,
    *,
    output: Any = None,
    set_output: bool = False,
    error: str | None = None,
    next_attempt_at: datetime | None = None,
    bump_provider_attempts: bool = False,
    reset_provider_attempts: bool = False,
) -> tuple[bool, str, datetime | None]:
    """Move the run to ``status`` unless it is already terminal.

    Returns ``(changed, previous_status, started_at_before)``. Terminal states set ``finished_at``;
    ``running`` sets ``started_at`` the first time.
    """
    async with tenant_session(tenant_id) as db:
        r = await db.get(Run, run_id, with_for_update=True)
        if r is None:
            return False, "missing", None
        prev, started_before = r.status, r.started_at
        if prev in RUN_TERMINAL:
            return False, prev, started_before
        r.status = status
        if status == "running" and r.started_at is None:
            r.started_at = _now()
        if status in RUN_TERMINAL:
            r.finished_at = _now()
            r.next_attempt_at = None
        if set_output:
            r.output = output
        if error is not None:
            r.error = error[:4000]
        if status == "waiting_provider":
            r.next_attempt_at = next_attempt_at
        if bump_provider_attempts:
            r.provider_attempts = (r.provider_attempts or 0) + 1
        if reset_provider_attempts:
            r.provider_attempts = 0
        db.add(
            RunEvent(
                tenant_id=tenant_id,
                run_id=run_id,
                level=STATUS_LEVEL.get(status, "info"),
                kind="run.status",
                source="engine",
                message=f"{prev} -> {status}" + (f": {error[:300]}" if error else ""),
                data={"from": prev, "to": status},
            )
        )
        return True, prev, started_before


STATUS_LEVEL = {
    "failed": "error",
    "timed_out": "error",
    "blocked": "warn",
    "budget_exceeded": "warn",
    "cancelled": "warn",
}


async def add_event(
    tenant_id: uuid.UUID,
    run_id: uuid.UUID | None,
    kind: str,
    *,
    level: str = "info",
    source: str = "",
    message: str = "",
    data: dict[str, Any] | None = None,
) -> None:
    """Append one row to the operations log (``run_events``). Callers treat failures as non-fatal."""
    async with tenant_session(tenant_id) as db:
        db.add(
            RunEvent(
                tenant_id=tenant_id,
                run_id=run_id,
                level=level,
                kind=kind[:40],
                source=source[:200],
                message=message[:2000],
                data=data or {},
            )
        )


async def charge(tenant_id: uuid.UUID, run_id: uuid.UUID, tokens_in: int, tokens_out: int, cost: float) -> None:
    async with tenant_session(tenant_id) as db:
        await db.execute(
            update(Run)
            .where(Run.id == run_id)
            .values(
                tokens_in=Run.tokens_in + tokens_in,
                tokens_out=Run.tokens_out + tokens_out,
                cost_usd=Run.cost_usd + Decimal(str(round(cost, 6))),
            )
        )


async def lease_active(tenant_id: uuid.UUID, run_id: uuid.UUID) -> bool:
    """True while some worker holds an unexpired lease on the run (it is executing a step)."""
    async with tenant_session(tenant_id) as db:
        exp = (await db.execute(select(Run.lease_expires_at).where(Run.id == run_id))).scalar_one_or_none()
        return exp is not None and exp > _now()


async def run_status(tenant_id: uuid.UUID, run_id: uuid.UUID) -> str | None:
    async with tenant_session(tenant_id) as db:
        return (await db.execute(select(Run.status).where(Run.id == run_id))).scalar_one_or_none()


# ------------------------------------------------------------------ flows and agents
async def get_flow(tenant_id: uuid.UUID, flow_id: uuid.UUID) -> tuple[dict[str, Any], int, str] | None:
    async with tenant_session(tenant_id) as db:
        f = await db.get(Flow, flow_id)
        if f is None or f.deleted_at is not None:
            return None
        return dict(f.definition or {}), f.version, f.status


def _slug(name: str) -> str:
    return "-".join("".join(ch.lower() if ch.isalnum() else " " for ch in name).split())


async def get_agents(tenant_id: uuid.UUID) -> dict[str, dict[str, Any]]:
    """All live agents of the tenant keyed by id (str), plus their name slug as an alias."""
    async with tenant_session(tenant_id) as db:
        rows = (await db.execute(select(Agent).where(Agent.deleted_at.is_(None)))).scalars().all()
        out: dict[str, dict[str, Any]] = {}
        for a in rows:
            spec = {
                "id": str(a.id),
                "name": a.name,
                "role": a.role,
                "description": a.description,
                "provider": a.provider,
                "model": a.model,
                "system_prompt": a.system_prompt,
                "temperature": a.temperature,
                "tools": list(a.tools or []),
                "sub_agents": [str(x) for x in (a.sub_agents or [])],
                "guardrails": list(a.guardrails or []),
                "output_schema": a.output_schema,
                "tags": list(a.tags or []),
                "task_kind": a.task_kind,
                "model_routes": dict(a.model_routes or {}),
            }
            out[str(a.id)] = spec
            out.setdefault(_slug(a.name), spec)
        return out


@dataclass(frozen=True, slots=True)
class McpServerRow:
    name: str
    url: str
    auth_env: str | None
    tool_allowlist: list[str]


async def get_mcp_server(tenant_id: uuid.UUID, name: str) -> McpServerRow | None:
    """An enabled MCP server the tenant registered, by name."""
    async with tenant_session(tenant_id) as db:
        row = (
            await db.execute(select(McpServer).where(McpServer.name == name, McpServer.enabled.is_(True)))
        ).scalar_one_or_none()
        if row is None:
            return None
        return McpServerRow(row.name, row.url, row.auth_env, [str(t) for t in row.tool_allowlist or []])


# ------------------------------------------------------------------ steps
async def get_steps(tenant_id: uuid.UUID, run_id: uuid.UUID) -> dict[str, StepRow]:
    """Latest recorded step per node id (crash-resume: a recorded terminal step is not re-executed)."""
    async with tenant_session(tenant_id) as db:
        rows = (await db.execute(select(RunStep).where(RunStep.run_id == run_id).order_by(RunStep.seq))).scalars().all()
        return {s.node_id: StepRow(s.seq, s.node_id, s.status, s.output, s.note) for s in rows}


async def record_step(
    tenant_id: uuid.UUID,
    run_id: uuid.UUID,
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
    """Insert the step (next ``seq`` under a run row lock) or finish the node's ``waiting`` step."""
    async with tenant_session(tenant_id) as db:
        await db.execute(select(Run.id).where(Run.id == run_id).with_for_update())
        waiting = (
            await db.execute(
                select(RunStep).where(RunStep.run_id == run_id, RunStep.node_id == node_id, RunStep.status == "waiting")
            )
        ).scalar_one_or_none()
        now = _now()
        if waiting is not None:
            waiting.status, waiting.output, waiting.note = status, output, note
            waiting.latency_ms = latency_ms
            waiting.finished_at = None if status == "waiting" else now
            return waiting.seq
        seq = (
            int(
                (
                    await db.execute(select(func.coalesce(func.max(RunStep.seq), 0)).where(RunStep.run_id == run_id))
                ).scalar_one()
            )
            + 1
        )
        db.add(
            RunStep(
                tenant_id=tenant_id,
                run_id=run_id,
                seq=seq,
                node_id=node_id[:200],
                node_type=node_type[:40],
                label=label[:300],
                status=status,
                input=input,
                output=output,
                note=note,
                latency_ms=latency_ms,
                started_at=now - timedelta(milliseconds=latency_ms),
                finished_at=None if status == "waiting" else now,
            )
        )
        return seq


# ------------------------------------------------------------------ approvals
async def find_approval(tenant_id: uuid.UUID, run_id: uuid.UUID, node_id: str) -> ApprovalRow | None:
    async with tenant_session(tenant_id) as db:
        a = (
            await db.execute(
                select(Approval)
                .where(Approval.run_id == run_id, Approval.node_id == node_id)
                .order_by(Approval.created_at.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
        return ApprovalRow.of(a) if a else None


async def get_approval(tenant_id: uuid.UUID, approval_id: uuid.UUID) -> ApprovalRow | None:
    async with tenant_session(tenant_id) as db:
        a = await db.get(Approval, approval_id)
        return ApprovalRow.of(a) if a else None


async def create_approval(
    tenant_id: uuid.UUID,
    run_id: uuid.UUID,
    *,
    node_id: str,
    tool_id: str | None,
    args: dict[str, Any],
    risk: str,
    message: str,
    ttl_minutes: float,
) -> ApprovalRow:
    """Create the approval and move the run to ``waiting_approval`` in one transaction."""
    async with tenant_session(tenant_id) as db:
        run = await db.get(Run, run_id, with_for_update=True)
        a = Approval(
            tenant_id=tenant_id,
            run_id=run_id,
            node_id=node_id,
            tool_id=tool_id,
            args=args,
            risk=risk,
            message=message[:4000],
            status="pending",
            expires_at=_now() + timedelta(minutes=ttl_minutes),
        )
        db.add(a)
        if run is not None and run.status not in RUN_TERMINAL:
            run.status = "waiting_approval"
        await db.flush()
        await db.refresh(a)
        return ApprovalRow.of(a)


async def close_pending_approvals(tenant_id: uuid.UUID, run_id: uuid.UUID, reason: str) -> int:
    """Cancel handling: pending approvals of a finished run can no longer be decided."""
    async with tenant_session(tenant_id) as db:
        res = await db.execute(
            update(Approval)
            .where(Approval.run_id == run_id, Approval.status == "pending")
            .values(status="expired", decided_at=_now(), reason=reason)
        )
        return int(res.rowcount)  # type: ignore[attr-defined]


# ------------------------------------------------------------------ tool-call ledger
async def ledger_get(tenant_id: uuid.UUID, key: str) -> LedgerRow | None:
    async with tenant_session(tenant_id) as db:
        t = (await db.execute(select(ToolCall).where(ToolCall.idempotency_key == key))).scalar_one_or_none()
        return LedgerRow(t.idempotency_key, t.tool_id, t.args_hash, t.status, t.result, t.approval_id) if t else None


async def ledger_signatures(tenant_id: uuid.UUID, run_id: uuid.UUID) -> dict[str, str]:
    async with tenant_session(tenant_id) as db:
        rows = (
            await db.execute(select(ToolCall.args_hash, ToolCall.idempotency_key).where(ToolCall.run_id == run_id))
        ).all()
        return {h: k for h, k in rows}


async def ledger_start(
    tenant_id: uuid.UUID,
    run_id: uuid.UUID,
    *,
    key: str,
    node_key: str,
    tool_id: str,
    args_hash: str,
    args: dict[str, Any],
    approval_id: uuid.UUID | None,
) -> None:
    async with tenant_session(tenant_id) as db:
        await db.execute(delete(ToolCall).where(ToolCall.idempotency_key == key, ToolCall.status == "started"))
        db.add(
            ToolCall(
                tenant_id=tenant_id,
                run_id=run_id,
                node_key=node_key[:300],
                idempotency_key=key,
                tool_id=tool_id,
                args_hash=args_hash,
                args=args,
                status="started",
                approval_id=approval_id,
            )
        )


async def ledger_finish(tenant_id: uuid.UUID, key: str, status: str, result: Any) -> None:
    async with tenant_session(tenant_id) as db:
        await db.execute(
            update(ToolCall)
            .where(ToolCall.idempotency_key == key)
            .values(status=status, result=result, finished_at=_now())
        )


async def ledger_drop(tenant_id: uuid.UUID, key: str) -> None:
    """Forget a call toolgate never executed (needs_approval, or toolgate unreachable)."""
    async with tenant_session(tenant_id) as db:
        await db.execute(delete(ToolCall).where(ToolCall.idempotency_key == key))
