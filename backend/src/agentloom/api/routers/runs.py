"""Runs: start (outbox, idempotent), list/get, steps, SSE events, cancel."""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import JSONResponse
from redis.asyncio import Redis
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sse_starlette import EventSourceResponse, ServerSentEvent

from agentloom.api.deps import AppSettings, Reader, RedisDep, Writer
from agentloom.api.pagination import DEFAULT_LIMIT, MAX_LIMIT, page_of, paginate
from agentloom.core import audit, outbox
from agentloom.core.db import tenant_session
from agentloom.core.errors import BadRequest, Conflict, NotFound, ValidationFailed
from agentloom.core.events import publish_event, read_events
from agentloom.core.models import RUN_TERMINAL, Agent, Flow, Run, RunStep
from agentloom.core.schemas import Page, RunAccepted, RunIn, RunOut, RunStatus, RunStepOut
from agentloom.core.telemetry import RUNS

router = APIRouter(prefix="/v1/runs", tags=["runs"])
log = logging.getLogger("agentloom.runs")
IDEMPOTENCY_MAX = 200


def _accepted(run: Run, replay: bool) -> JSONResponse:
    body = RunAccepted.model_validate(run).model_dump(mode="json")
    headers = {"Location": f"/v1/runs/{run.id}"}
    if replay:
        headers["Idempotent-Replayed"] = "true"
    return JSONResponse(body, status_code=202, headers=headers)


async def _existing_by_key(tenant_id: uuid.UUID, key: str) -> Run | None:
    async with tenant_session(tenant_id) as db:
        return (await db.execute(select(Run).where(Run.idempotency_key == key))).scalar_one_or_none()


def _same_request(run: Run, body: RunIn) -> bool:
    return run.flow_id == body.flow_id and run.agent_id == body.agent_id and run.input == body.input


@router.post("", status_code=202, response_model=RunAccepted, summary="Start a run (async, idempotent)")
async def start_run(
    body: RunIn,
    principal: Writer,
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key", max_length=IDEMPOTENCY_MAX)] = None,
) -> JSONResponse:
    if (body.flow_id is None) == (body.agent_id is None):
        raise ValidationFailed("Give exactly one of flowId or agentId.")
    if idempotency_key is not None and not idempotency_key.strip():
        raise BadRequest("Idempotency-Key must not be blank.")
    if idempotency_key:
        existing = await _existing_by_key(principal.tenant_id, idempotency_key)
        if existing is not None:
            if not _same_request(existing, body):
                raise Conflict("This Idempotency-Key was already used with a different request.")
            return _accepted(existing, replay=True)
    try:
        async with tenant_session(principal.tenant_id) as db:
            flow_version: int | None = None
            snapshot: dict[str, Any] | None = None  # the definition this run executes (review R-7)
            if body.flow_id is not None:
                flow = (
                    await db.execute(select(Flow).where(Flow.id == body.flow_id, Flow.deleted_at.is_(None)))
                ).scalar_one_or_none()
                if flow is None:
                    raise NotFound(f"Flow {body.flow_id} not found.")
                if flow.status != "published":
                    raise Conflict("Publish the flow before running it.")
                flow_version, snapshot = flow.version, dict(flow.definition)
            else:
                agent = (
                    await db.execute(select(Agent.id).where(Agent.id == body.agent_id, Agent.deleted_at.is_(None)))
                ).scalar_one_or_none()
                if agent is None:
                    raise NotFound(f"Agent {body.agent_id} not found.")
            lane = "fast" if body.agent_id is not None else "flow"  # engine worker lanes (CONTRACTS v2)
            run = Run(
                tenant_id=principal.tenant_id,
                flow_id=body.flow_id,
                agent_id=body.agent_id,
                flow_version=flow_version,
                definition=snapshot,
                status="queued",
                input=body.input,
                idempotency_key=idempotency_key,
                created_by=principal.user_id,
                lane=lane,
            )
            db.add(run)
            await db.flush()
            await outbox.enqueue(
                db,
                tenant_id=principal.tenant_id,
                topic=outbox.TOPIC_RUN_START,
                key=str(run.id),
                payload={"run_id": str(run.id), "tenant_id": str(principal.tenant_id), "lane": lane},
            )
            await audit.record(
                db,
                tenant_id=principal.tenant_id,
                actor=principal.actor,
                action="run.start",
                target_type="run",
                target_id=run.id,
                data={
                    "flow_id": str(body.flow_id) if body.flow_id else None,
                    "agent_id": str(body.agent_id) if body.agent_id else None,
                },
            )
    except IntegrityError:
        # Lost a race with a concurrent request that used the same Idempotency-Key.
        if not idempotency_key:
            raise
        existing = await _existing_by_key(principal.tenant_id, idempotency_key)
        if existing is None:
            raise
        if not _same_request(existing, body):
            raise Conflict("This Idempotency-Key was already used with a different request.") from None
        return _accepted(existing, replay=True)
    RUNS.labels("queued").inc()
    return _accepted(run, replay=False)


@router.get("", response_model=Page[RunOut], summary="List runs")
async def list_runs(
    principal: Reader,
    status: RunStatus | None = None,
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    cursor: str | None = None,
) -> Page[RunOut]:
    async with tenant_session(principal.tenant_id) as db:
        stmt = select(Run)
        if status:
            stmt = stmt.where(Run.status == status)
        rows, nxt = page_of(list((await db.execute(paginate(stmt, Run, cursor, limit))).scalars()), limit)
        return Page[RunOut](items=[RunOut.model_validate(r) for r in rows], next_cursor=nxt)


async def _get_run(tenant_id: uuid.UUID, run_id: uuid.UUID) -> Run:
    async with tenant_session(tenant_id) as db:
        run = await db.get(Run, run_id)
        if run is None:
            raise NotFound(f"Run {run_id} not found.")
        return run


@router.get("/{run_id}", response_model=RunOut, summary="Get a run")
async def get_run(run_id: uuid.UUID, principal: Reader) -> RunOut:
    return RunOut.model_validate(await _get_run(principal.tenant_id, run_id))


@router.get("/{run_id}/steps", response_model=list[RunStepOut], summary="Steps of a run, in order")
async def get_steps(run_id: uuid.UUID, principal: Reader) -> list[RunStepOut]:
    async with tenant_session(principal.tenant_id) as db:
        if await db.get(Run, run_id) is None:
            raise NotFound(f"Run {run_id} not found.")
        rows = (await db.execute(select(RunStep).where(RunStep.run_id == run_id).order_by(RunStep.seq))).scalars()
        return [RunStepOut.model_validate(s) for s in rows]


async def _event_stream(
    request: Request, redis: Redis, run_id: uuid.UUID, last_id: str, terminal: bool, block_ms: int
) -> AsyncIterator[ServerSentEvent]:
    while True:
        if await request.is_disconnected():
            return
        events = await read_events(redis, run_id, last_id, block_ms=None if terminal else block_ms)
        for event_id, data in events:
            last_id = event_id
            yield ServerSentEvent(
                data=json.dumps(data, default=str), event=str(data.get("type", "message")), id=event_id
            )
            if data.get("type") == "done":
                return
        if terminal and not events:
            return  # replayed everything for a finished run


@router.get("/{run_id}/events", summary="Run events (Server-Sent Events, supports Last-Event-ID)")
async def run_events(
    run_id: uuid.UUID,
    request: Request,
    principal: Reader,
    redis: RedisDep,
    settings: AppSettings,
    last_event_id: Annotated[str | None, Header(alias="Last-Event-ID")] = None,
) -> EventSourceResponse:
    run = await _get_run(principal.tenant_id, run_id)  # 404 across tenants (RLS)
    start = last_event_id or "0-0"
    if not _valid_stream_id(start):
        raise BadRequest("Last-Event-ID must be a Redis stream id like '1700000000000-0'.")
    return EventSourceResponse(
        _event_stream(request, redis, run_id, start, run.status in RUN_TERMINAL, settings.sse_block_ms),
        ping=int(settings.sse_ping_s),
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


def _valid_stream_id(value: str) -> bool:
    ms, _, seq = value.partition("-")
    return ms.isdigit() and (seq == "" or seq.isdigit())


@router.post("/{run_id}/cancel", response_model=RunOut, summary="Cancel a run")
async def cancel_run(run_id: uuid.UUID, principal: Writer, redis: RedisDep) -> RunOut:
    async with tenant_session(principal.tenant_id) as db:
        run = await db.get(Run, run_id, with_for_update=True)
        if run is None:
            raise NotFound(f"Run {run_id} not found.")
        if run.status in RUN_TERMINAL:
            raise Conflict(f"Run is already {run.status}.")
        run.status = "cancelled"
        run.finished_at = datetime.now(UTC)
        await outbox.enqueue(
            db,
            tenant_id=principal.tenant_id,
            topic=outbox.TOPIC_RUN_CANCEL,
            key=str(run.id),
            payload={"run_id": str(run.id), "tenant_id": str(principal.tenant_id)},
        )
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="run.cancel",
            target_type="run",
            target_id=run.id,
        )
        out = RunOut.model_validate(run)
    RUNS.labels("cancelled").inc()
    await _best_effort(publish_event(redis, run_id, {"type": "status", "status": "cancelled"}))
    await _best_effort(publish_event(redis, run_id, {"type": "done", "status": "cancelled"}))
    return out


async def _best_effort(coro: Any) -> None:
    """The database is the source of truth; a missed SSE event must not fail the request."""
    try:
        await asyncio.wait_for(coro, timeout=2.0)
    except Exception:
        log.warning("could not publish run event", exc_info=True)
