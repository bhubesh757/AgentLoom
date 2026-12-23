"""Internal endpoints for the Rust ingress (CONTRACTS v2 D/E). Guarded by ``AL_INTERNAL_TOKEN`` (constant-time
compare); 404 when the token is not configured. The gateway never routes ``/internal``.

* ``GET  /internal/v1/triggers/{id}``       -> ``{id, tenant_id, flow_id, secret, dedupe_window_s, enabled}``
* ``POST /internal/v1/triggers/{id}/fire``  ``{payload, dedupe_key}`` -> ``{run_id, deduplicated}``

Dedupe: the run's idempotency key is ``hook:<trigger_id>:<dedupe_key>``. A repeat inside the trigger's
``dedupe_window_s`` returns the first run (``deduplicated: true``); after the window the old run's key is
retired (suffixed with its id) and a new run starts. The trigger id is part of the key so two triggers of
one tenant never share a run.
"""

from __future__ import annotations

import hmac
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError

from agentloom.core import audit, outbox
from agentloom.core.db import system_session, tenant_session
from agentloom.core.errors import Conflict, NotFound, Unauthorized
from agentloom.core.models import Flow, Run
from agentloom.core.settings import Settings
from agentloom.core.telemetry import RUNS


async def require_internal(request: Request, authorization: Annotated[str | None, Header()] = None) -> None:
    settings: Settings = request.app.state.settings
    token = settings.internal_token.get_secret_value() if settings.internal_token else ""
    if not token:
        raise NotFound("Not found.")
    given = (authorization or "").encode()
    if not hmac.compare_digest(given, f"Bearer {token}".encode()):
        raise Unauthorized("Invalid service token.", headers={"WWW-Authenticate": "Bearer"})


router = APIRouter(prefix="/internal/v1", tags=["internal"], dependencies=[Depends(require_internal)])


class TriggerInternal(BaseModel):
    id: uuid.UUID
    tenant_id: uuid.UUID
    flow_id: uuid.UUID
    secret: str
    dedupe_window_s: int
    enabled: bool


class FireIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    payload: Any = None
    dedupe_key: str = Field(min_length=1, max_length=100, pattern=r"^[A-Za-z0-9._:\-]+$")


class FireOut(BaseModel):
    run_id: uuid.UUID
    deduplicated: bool


async def _lookup(trigger_id: uuid.UUID) -> TriggerInternal:
    async with system_session() as db:
        row = (await db.execute(text("SELECT * FROM agentloom_trigger_lookup(:id)"), {"id": trigger_id})).first()
    if row is None:
        raise NotFound(f"Trigger {trigger_id} not found.")
    return TriggerInternal.model_validate(dict(row._mapping))


@router.get("/triggers/{trigger_id}", response_model=TriggerInternal, summary="Trigger lookup for the ingress")
async def get_trigger(trigger_id: uuid.UUID) -> TriggerInternal:
    return await _lookup(trigger_id)


async def _existing(tenant_id: uuid.UUID, key: str) -> Run | None:
    async with tenant_session(tenant_id) as db:
        return (await db.execute(select(Run).where(Run.idempotency_key == key))).scalar_one_or_none()


@router.post("/triggers/{trigger_id}/fire", response_model=FireOut, summary="Start a run from a verified webhook")
async def fire(trigger_id: uuid.UUID, body: FireIn) -> FireOut:
    trig = await _lookup(trigger_id)
    if not trig.enabled:
        raise Conflict("Trigger is disabled.")
    key = f"hook:{trig.id}:{body.dedupe_key}"
    run_input: dict[str, Any] = body.payload if isinstance(body.payload, dict) else {"payload": body.payload}
    try:
        async with tenant_session(trig.tenant_id) as db:
            old = (
                await db.execute(select(Run).where(Run.idempotency_key == key).with_for_update())
            ).scalar_one_or_none()
            if old is not None:
                if old.created_at > datetime.now(UTC) - timedelta(seconds=trig.dedupe_window_s):
                    return FireOut(run_id=old.id, deduplicated=True)
                old.idempotency_key = f"{key}:{old.id}"[:200]  # retire the key: the window has passed
                await db.flush()
            flow = (
                await db.execute(select(Flow).where(Flow.id == trig.flow_id, Flow.deleted_at.is_(None)))
            ).scalar_one_or_none()
            if flow is None:
                raise NotFound("The trigger's flow was deleted.")
            if flow.status != "published":
                raise Conflict("Publish the flow before its trigger can start runs.")
            run = Run(
                tenant_id=trig.tenant_id,
                flow_id=flow.id,
                flow_version=flow.version,
                definition=dict(flow.definition),  # snapshot: later edits do not change this run
                status="queued",
                input=run_input,
                idempotency_key=key,
                lane="flow",
            )
            db.add(run)
            await db.flush()
            await outbox.enqueue(
                db,
                tenant_id=trig.tenant_id,
                topic=outbox.TOPIC_RUN_START,
                key=str(run.id),
                payload={"run_id": str(run.id), "tenant_id": str(trig.tenant_id), "lane": "flow"},
            )
            await audit.record(
                db,
                tenant_id=trig.tenant_id,
                actor=f"trigger:{trig.id}",
                action="run.start",
                target_type="run",
                target_id=run.id,
                data={"flow_id": str(flow.id), "trigger_id": str(trig.id), "dedupe_key": body.dedupe_key},
            )
            run_id = run.id
    except IntegrityError:
        existing = await _existing(trig.tenant_id, key)  # lost a race with the same delivery
        if existing is None:
            raise
        return FireOut(run_id=existing.id, deduplicated=True)
    RUNS.labels("queued").inc()
    return FireOut(run_id=run_id, deduplicated=False)
