"""LangGraph checkpointer: ``AsyncPostgresSaver`` on a psycopg pool in prod (tables come from Alembic
migration 0002, the app role never runs ``setup()``), ``InMemorySaver`` for unit tests.

    async with open_checkpointer(settings) as saver:
        engine = Engine(..., checkpointer=saver)
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from agentloom.core.settings import Settings

log = logging.getLogger("agentloom.engine.checkpoint")
EXPECTED_SCHEMA_VERSIONS = 10


def psycopg_url(sqlalchemy_url: str) -> str:
    """``postgresql+asyncpg://`` (SQLAlchemy) -> ``postgresql://`` (libpq/psycopg)."""
    scheme, sep, rest = sqlalchemy_url.partition("://")
    return f"postgresql://{rest}" if sep and scheme.startswith("postgresql") else sqlalchemy_url


@asynccontextmanager
async def open_checkpointer(settings: Settings, *, max_size: int = 10) -> AsyncIterator[Any]:
    if settings.checkpointer == "memory":
        from langgraph.checkpoint.memory import InMemorySaver

        yield InMemorySaver()
        return
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
    from psycopg.rows import dict_row
    from psycopg_pool import AsyncConnectionPool

    pool: AsyncConnectionPool[Any] = AsyncConnectionPool(
        psycopg_url(settings.database_url),
        min_size=1,
        max_size=max_size,
        open=False,
        kwargs={
            "autocommit": True,
            "prepare_threshold": 0,
            "row_factory": dict_row,
            "application_name": f"{settings.service_name}-checkpoints",
        },
    )
    await pool.open(wait=True, timeout=30)
    try:
        async with pool.connection() as conn:
            cur = await conn.execute("SELECT count(*) AS n FROM checkpoint_migrations")
            row = await cur.fetchone()
            n = int(row["n"]) if row else 0
        if n < EXPECTED_SCHEMA_VERSIONS:
            log.warning("checkpoint schema has %s/%s versions; run 'alembic upgrade head'", n, EXPECTED_SCHEMA_VERSIONS)
        yield AsyncPostgresSaver(pool)
    finally:
        await pool.close()
