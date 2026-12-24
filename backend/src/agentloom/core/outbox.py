"""Transactional outbox (CONTRACTS section 6).

Producer side (API)::

    async with tenant_session(tid) as db:
        db.add(run)
        await enqueue(db, tenant_id=tid, topic=TOPIC_RUN_START, key=str(run.id), payload={...})

The row commits atomically with the business change. The worker relay then moves rows to Redis:

    async with system_session() as db:            # no tenant: uses SECURITY DEFINER helpers
        rows = await claim_batch(db, limit=100)   # FOR UPDATE SKIP LOCKED, attempts += 1
        for r in rows: await redis.xadd(RUNS_STREAM, {...})
        await mark_published(db, [r.id for r in rows])
    # commit releases the row locks

Delivery is at-least-once; consumers must be idempotent per (run_id, seq).
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from agentloom.core.models import Outbox

TOPIC_RUN_START = "runs.start"
TOPIC_RUN_RESUME = "runs.resume"
TOPIC_RUN_CANCEL = "runs.cancel"


async def enqueue(
    session: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    topic: str,
    key: str,
    payload: dict[str, Any],
) -> Outbox:
    """Add an outbox row in the caller's transaction and flush it (so ``row.id`` is set)."""
    row = Outbox(tenant_id=tenant_id, topic=topic, key=key, payload=payload)
    session.add(row)
    await session.flush()
    return row


@dataclass(frozen=True, slots=True)
class OutboxMessage:
    id: int
    tenant_id: uuid.UUID
    topic: str
    key: str
    payload: dict[str, Any]
    created_at: datetime
    attempts: int


async def claim_batch(session: AsyncSession, limit: int = 100) -> list[OutboxMessage]:
    """Lock up to ``limit`` unpublished rows across all tenants (relay only)."""
    res = await session.execute(text("SELECT * FROM agentloom_outbox_claim(:n)"), {"n": limit})
    return [OutboxMessage(**dict(r._mapping)) for r in res]


async def mark_published(session: AsyncSession, ids: list[int]) -> int:
    """Mark claimed rows as published. Returns the number updated."""
    if not ids:
        return 0
    res = await session.execute(text("SELECT agentloom_outbox_mark_published(:ids)"), {"ids": ids})
    return int(res.scalar_one())


async def stats(session: AsyncSession) -> tuple[int, float]:
    """(pending rows, age in seconds of the oldest pending row) for ``al_outbox_lag_seconds``."""
    res = await session.execute(text("SELECT pending, oldest_age_s FROM agentloom_outbox_stats()"))
    row = res.one()
    return int(row.pending), float(row.oldest_age_s or 0.0)
