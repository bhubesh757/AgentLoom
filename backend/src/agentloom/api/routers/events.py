"""Operations log (EventOps): LLM, tool and MCP calls, step failures and run status changes, across runs."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Query
from sqlalchemy import select

from agentloom.api.deps import Reader
from agentloom.api.pagination import DEFAULT_LIMIT, MAX_LIMIT
from agentloom.core.db import tenant_session
from agentloom.core.errors import BadRequest
from agentloom.core.models import RunEvent
from agentloom.core.schemas import EventLevel, Page, RunEventOut

router = APIRouter(prefix="/v1/events", tags=["events"])

_LEVELS: dict[str, tuple[str, ...]] = {
    "debug": ("debug", "info", "warn", "error"),
    "info": ("info", "warn", "error"),
    "warn": ("warn", "error"),
    "error": ("error",),
}


@router.get("", response_model=Page[RunEventOut], summary="Search the operations log (newest first)")
async def list_events(
    principal: Reader,
    run_id: Annotated[uuid.UUID | None, Query(alias="runId")] = None,
    level: Annotated[EventLevel | None, Query(description="Minimum level")] = None,
    kind: Annotated[str | None, Query(max_length=40, description="Exact kind, or a prefix ending in '.'")] = None,
    since: datetime | None = None,
    q: Annotated[str | None, Query(max_length=200, description="Substring of source or message")] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    cursor: str | None = None,
) -> Page[RunEventOut]:
    stmt = select(RunEvent)
    if run_id is not None:
        stmt = stmt.where(RunEvent.run_id == run_id)
    if level is not None:
        stmt = stmt.where(RunEvent.level.in_(_LEVELS[level]))
    if kind:
        stmt = stmt.where(RunEvent.kind.startswith(kind) if kind.endswith(".") else RunEvent.kind == kind)
    if since is not None:
        stmt = stmt.where(RunEvent.at >= since)
    if q:
        pattern = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        stmt = stmt.where(RunEvent.source.ilike(pattern, escape="\\") | RunEvent.message.ilike(pattern, escape="\\"))
    if cursor:
        try:
            before = int(cursor)
        except ValueError as exc:
            raise BadRequest("Invalid cursor.") from exc
        stmt = stmt.where(RunEvent.id < before)
    stmt = stmt.order_by(RunEvent.id.desc()).limit(limit + 1)
    async with tenant_session(principal.tenant_id) as db:
        rows = list((await db.execute(stmt)).scalars().all())
        nxt = str(rows[limit - 1].id) if len(rows) > limit else None
        return Page[RunEventOut](items=[RunEventOut.model_validate(r) for r in rows[:limit]], next_cursor=nxt)
