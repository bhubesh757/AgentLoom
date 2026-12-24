"""Async database access with per-tenant Row Level Security.

Usage (API handlers, engine, worker)::

    async with tenant_session(tenant_id) as db:   # one transaction, RLS scoped to tenant
        db.add(Run(...))
        await outbox.enqueue(db, tenant_id=..., topic="runs.start", key=str(run_id), payload={...})
    # committed here (rolled back if the block raised)

``tenant_session`` runs ``set_config('app.tenant_id', <uuid>, true)`` which is the bind-parameter
form of ``SET LOCAL app.tenant_id``: it lasts until the transaction ends, so pooled connections never
leak a tenant. Do NOT call ``commit()`` inside the block and do not use the session after it exits.

``system_session()`` opens a transaction with no tenant set: RLS hides every tenant row, so it is
only useful for the SECURITY DEFINER helpers created by the migration
(``agentloom_outbox_claim``, ``agentloom_resolve_api_key`` ...).
"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine

from agentloom.core.settings import Settings, get_settings

_engine: AsyncEngine | None = None
_sessionmaker: async_sessionmaker[AsyncSession] | None = None


def make_engine(settings: Settings, url: str | None = None) -> AsyncEngine:
    """Create an engine with sane pool limits and a server-side statement timeout."""
    return create_async_engine(
        url or settings.database_url,
        pool_size=settings.db_pool_size,
        max_overflow=settings.db_max_overflow,
        pool_timeout=settings.db_pool_timeout_s,
        pool_pre_ping=True,
        pool_recycle=1800,
        connect_args={
            "server_settings": {
                "statement_timeout": str(settings.db_statement_timeout_ms),
                "application_name": settings.service_name,
            }
        },
    )


def init_db(settings: Settings | None = None, engine: AsyncEngine | None = None) -> AsyncEngine:
    """Initialise the process-wide engine (idempotent). Called from app/worker startup."""
    global _engine, _sessionmaker
    if engine is not None:
        _engine = engine
    elif _engine is None:
        _engine = make_engine(settings or get_settings())
    _sessionmaker = async_sessionmaker(_engine, expire_on_commit=False, autoflush=True)
    return _engine


def is_initialised() -> bool:
    return _engine is not None


def get_engine() -> AsyncEngine:
    if _engine is None:
        return init_db()
    return _engine


async def dispose_db() -> None:
    global _engine, _sessionmaker
    if _engine is not None:
        await _engine.dispose()
    _engine, _sessionmaker = None, None


def _maker() -> async_sessionmaker[AsyncSession]:
    if _sessionmaker is None:
        init_db()
    assert _sessionmaker is not None
    return _sessionmaker


async def set_tenant(session: AsyncSession, tenant_id: uuid.UUID | str) -> None:
    """Scope the current transaction to ``tenant_id`` (SET LOCAL semantics)."""
    tid = str(uuid.UUID(str(tenant_id)))  # validates the value
    await session.execute(text("SELECT set_config('app.tenant_id', :tid, true)"), {"tid": tid})


@asynccontextmanager
async def tenant_session(tenant_id: uuid.UUID | str) -> AsyncIterator[AsyncSession]:
    """One transaction scoped to a tenant. Commits on success, rolls back on error."""
    async with _maker()() as session, session.begin():
        await set_tenant(session, tenant_id)
        yield session


@asynccontextmanager
async def system_session() -> AsyncIterator[AsyncSession]:
    """One transaction with no tenant (RLS hides all tenant rows). For SECURITY DEFINER helpers."""
    async with _maker()() as session, session.begin():
        yield session


async def ping() -> None:
    async with get_engine().connect() as conn:
        await conn.execute(text("SELECT 1"))
