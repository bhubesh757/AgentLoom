"""Flows CRUD and publish (graph validation). Editing a published flow makes it a draft again."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Query, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from agentloom.api.deps import Reader, Writer
from agentloom.api.pagination import DEFAULT_LIMIT, MAX_LIMIT, page_of, paginate
from agentloom.core import audit
from agentloom.core.db import tenant_session
from agentloom.core.errors import NotFound, ValidationFailed
from agentloom.core.flows import validate_flow
from agentloom.core.models import Flow
from agentloom.core.schemas import FlowDefinition, FlowIn, FlowOut, FlowPatch, Page

router = APIRouter(prefix="/v1/flows", tags=["flows"])


def _to_out(f: Flow) -> FlowOut:
    d = f.definition or {}
    return FlowOut.model_validate(
        {
            "id": f.id,
            "name": f.name,
            "description": f.description,
            "nodes": d.get("nodes", []),
            "edges": d.get("edges", []),
            "status": f.status,
            "version": f.version,
            "created_at": f.created_at,
            "updated_at": f.updated_at,
        }
    )


def _definition(defn: FlowDefinition) -> dict[str, object]:
    return defn.model_dump(mode="json", by_alias=True, exclude_none=True)


async def _get_live(db: AsyncSession, flow_id: uuid.UUID, *, lock: bool = False) -> Flow:
    stmt = select(Flow).where(Flow.id == flow_id, Flow.deleted_at.is_(None))
    if lock:
        stmt = stmt.with_for_update()
    flow = (await db.execute(stmt)).scalar_one_or_none()
    if flow is None:
        raise NotFound(f"Flow {flow_id} not found.")
    return flow


@router.get("", response_model=Page[FlowOut], summary="List flows")
async def list_flows(
    principal: Reader,
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    cursor: str | None = None,
) -> Page[FlowOut]:
    async with tenant_session(principal.tenant_id) as db:
        stmt = paginate(select(Flow).where(Flow.deleted_at.is_(None)), Flow, cursor, limit)
        rows, nxt = page_of(list((await db.execute(stmt)).scalars()), limit)
        return Page[FlowOut](items=[_to_out(f) for f in rows], next_cursor=nxt)


@router.post("", status_code=201, response_model=FlowOut, summary="Create a flow (draft)")
async def create_flow(body: FlowIn, principal: Writer) -> FlowOut:
    defn = FlowDefinition(nodes=body.nodes, edges=body.edges)
    async with tenant_session(principal.tenant_id) as db:
        flow = Flow(
            tenant_id=principal.tenant_id,
            name=body.name,
            description=body.description,
            definition=_definition(defn),
            status="draft",
        )
        db.add(flow)
        await db.flush()
        await db.refresh(flow)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="flow.create",
            target_type="flow",
            target_id=flow.id,
            data={"name": flow.name},
        )
        return _to_out(flow)


@router.get("/{flow_id}", response_model=FlowOut, summary="Get a flow")
async def get_flow(flow_id: uuid.UUID, principal: Reader) -> FlowOut:
    async with tenant_session(principal.tenant_id) as db:
        return _to_out(await _get_live(db, flow_id))


@router.patch("/{flow_id}", response_model=FlowOut, summary="Update a flow (version + 1, back to draft)")
async def patch_flow(flow_id: uuid.UUID, body: FlowPatch, principal: Writer) -> FlowOut:
    changes = body.model_dump(exclude_unset=True, by_alias=False)
    async with tenant_session(principal.tenant_id) as db:
        flow = await _get_live(db, flow_id, lock=True)
        if not changes:
            return _to_out(flow)
        if "name" in changes:
            flow.name = changes["name"]
        if "description" in changes:
            flow.description = changes["description"]
        if "nodes" in changes or "edges" in changes:
            current = FlowDefinition.model_validate(flow.definition)
            defn = FlowDefinition(
                nodes=body.nodes if body.nodes is not None else current.nodes,
                edges=body.edges if body.edges is not None else current.edges,
            )
            flow.definition = _definition(defn)
            flow.status = "draft"
        flow.version += 1
        flow.updated_at = datetime.now(UTC)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="flow.update",
            target_type="flow",
            target_id=flow.id,
            data={"fields": sorted(changes)},
        )
        await db.flush()
        return _to_out(flow)


@router.delete("/{flow_id}", status_code=204, summary="Soft-delete a flow")
async def delete_flow(flow_id: uuid.UUID, principal: Writer) -> Response:
    async with tenant_session(principal.tenant_id) as db:
        flow = await _get_live(db, flow_id, lock=True)
        flow.deleted_at = datetime.now(UTC)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="flow.delete",
            target_type="flow",
            target_id=flow.id,
        )
    return Response(status_code=204)


@router.post("/{flow_id}/publish", response_model=FlowOut, summary="Validate and publish a flow")
async def publish_flow(flow_id: uuid.UUID, principal: Writer) -> FlowOut:
    async with tenant_session(principal.tenant_id) as db:
        flow = await _get_live(db, flow_id, lock=True)
        issues = validate_flow(FlowDefinition.model_validate(flow.definition))
        if issues:
            raise ValidationFailed(
                "The flow is not valid and cannot be published.", extra={"errors": [i.as_dict() for i in issues]}
            )
        if flow.status != "published":
            flow.status = "published"
            flow.updated_at = datetime.now(UTC)
            await audit.record(
                db,
                tenant_id=principal.tenant_id,
                actor=principal.actor,
                action="flow.publish",
                target_type="flow",
                target_id=flow.id,
                data={"version": flow.version},
            )
        await db.flush()
        return _to_out(flow)
