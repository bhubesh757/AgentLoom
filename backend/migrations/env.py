"""Async Alembic environment. Runs as the schema owner (AL_DATABASE_MIGRATION_URL), never as the app role."""

from __future__ import annotations

import asyncio
import os
from logging.config import fileConfig

from alembic import context
from sqlalchemy import pool, text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import create_async_engine

from agentloom.core.models import Base

config = context.config
if config.config_file_name is not None and config.attributes.get("configure_logger", True):
    fileConfig(config.config_file_name, disable_existing_loggers=False)

target_metadata = Base.metadata


def _url() -> str:
    url = config.attributes.get("url") or os.environ.get("AL_DATABASE_MIGRATION_URL")
    if not url:
        raise RuntimeError("Set AL_DATABASE_MIGRATION_URL (owner role) to run migrations.")
    return str(url)


def run_migrations_offline() -> None:
    context.configure(
        url=_url(), target_metadata=target_metadata, literal_binds=True, dialect_opts={"paramstyle": "named"}
    )
    with context.begin_transaction():
        context.run_migrations()


def _ensure_app_login(connection: Connection) -> None:
    """If AL_APP_DB_PASSWORD is set, give agentloom_app LOGIN + that password.

    Runs on every upgrade, so rotating the secret and re-running the migration job rotates the password.
    ALTER ROLE takes no bind parameters: the value goes through a transaction-local setting and %L quoting.
    """
    password = config.attributes.get("app_password") or os.environ.get("AL_APP_DB_PASSWORD")
    if not password:
        return
    connection.execute(text("SELECT set_config('agentloom.app_pw', :pw, true)"), {"pw": password})
    connection.execute(
        text(
            "DO $$ BEGIN EXECUTE format('ALTER ROLE agentloom_app LOGIN PASSWORD %L', "
            "current_setting('agentloom.app_pw')); END $$"
        )
    )
    connection.commit()


def _do_run(connection: Connection) -> None:
    context.configure(
        connection=connection, target_metadata=target_metadata, compare_type=True, transaction_per_migration=True
    )
    with context.begin_transaction():
        context.run_migrations()
    _ensure_app_login(connection)


async def run_migrations_online() -> None:
    engine = create_async_engine(_url(), poolclass=pool.NullPool)
    async with engine.connect() as conn:
        await conn.run_sync(_do_run)
    await engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    asyncio.run(run_migrations_online())
