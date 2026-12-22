"""Webhook triggers (CONTRACTS v2 E). The Rust ingress receives ``POST /hooks/{trigger_id}``, verifies the
HMAC signature with the trigger's secret and calls the internal fire endpoint (see ``internal.py``).

The secret is returned once, at creation. It is an HMAC key, so it must stay readable server-side; it
is protected by RLS and only the SECURITY DEFINER ``agentloom_trigger_lookup`` reads it across tenants.
"""

from __future__ import annotations

import secrets
import uuid
from datetime import datetime

from fastapi import APIRouter, Response
from pydantic import Field
from sqlalchemy import select

from agentloom.api.deps import Reader, Writer
from agentloom.core import audit
from agentloom.core.db import tenant_session
from agentloom.core.errors import NotFound
from agentloom.core.models import Flow, WebhookTrigger
from agentloom.core.schemas import APIModel, OutModel

router = APIRouter(tags=["triggers"])
SECRET_PREFIX = "whsec_"  # noqa: S105 - a prefix, not a secret


class TriggerIn(APIModel):
    name: str = Field(min_length=1, max_length=200)
    dedupe_window_s: int = Field(default=900, ge=0, le=86_400)


class TriggerOut(OutModel):
    id: uuid.UUID
    flow_id: uuid.UUID
    name: str
    url_path: str
    dedupe_window_s: int
    enabled: bool
    created_at: datetime


class TriggerCreated(TriggerOut):
    secret: str


def _out(t: WebhookTrigger, *, with_secret: bool = False) -> TriggerOut:
    data = {
        "id": t.id,
        "flow_id": t.flow_id,
        "name": t.name,
        "url_path": f"/hooks/{t.id}",
        "dedupe_window_s": t.dedupe_window_s,
        "enabled": t.enabled,
        "created_at": t.created_at,
    }
    if with_secret:
        return TriggerCreated.model_validate({**data, "secret": t.secret})
    return TriggerOut.model_validate(data)


@router.post(
    "/v1/flows/{flow_id}/triggers",
    status_code=201,
    response_model=TriggerCreated,
    summary="Create a webhook trigger (the secret is shown once)",
)
async def create_trigger(flow_id: uuid.UUID, body: TriggerIn, principal: Writer) -> TriggerOut:
    async with tenant_session(principal.tenant_id) as db:
        flow = (
            await db.execute(select(Flow.id).where(Flow.id == flow_id, Flow.deleted_at.is_(None)))
        ).scalar_one_or_none()
        if flow is None:
            raise NotFound(f"Flow {flow_id} not found.")
        trig = WebhookTrigger(
            tenant_id=principal.tenant_id,
            flow_id=flow_id,
            name=body.name,
            secret=SECRET_PREFIX + secrets.token_urlsafe(32),
            dedupe_window_s=body.dedupe_window_s,
            enabled=True,
            created_by=principal.user_id,
        )
        db.add(trig)
        await db.flush()
        await db.refresh(trig)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="trigger.create",
            target_type="webhook_trigger",
            target_id=trig.id,
            data={"flow_id": str(flow_id), "name": body.name},
        )
        return _out(trig, with_secret=True)


@router.get("/v1/flows/{flow_id}/triggers", response_model=list[TriggerOut], summary="List a flow's webhook triggers")
async def list_triggers(flow_id: uuid.UUID, principal: Reader) -> list[TriggerOut]:
    async with tenant_session(principal.tenant_id) as db:
        rows = (
            await db.execute(
                select(WebhookTrigger).where(WebhookTrigger.flow_id == flow_id).order_by(WebhookTrigger.created_at)
            )
        ).scalars()
        return [_out(t) for t in rows]


@router.delete("/v1/triggers/{trigger_id}", status_code=204, summary="Delete a webhook trigger")
async def delete_trigger(trigger_id: uuid.UUID, principal: Writer) -> Response:
    async with tenant_session(principal.tenant_id) as db:
        trig = await db.get(WebhookTrigger, trigger_id)
        if trig is None:
            raise NotFound(f"Trigger {trigger_id} not found.")
        await db.delete(trig)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="trigger.delete",
            target_type="webhook_trigger",
            target_id=trigger_id,
        )
    return Response(status_code=204)
