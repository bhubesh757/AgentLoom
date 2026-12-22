"""The Alembic migration and the ORM models describe the same schema; the migration round-trips."""

import os
import subprocess

import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from agentloom.core.models import TENANT_TABLES, Base
from tests.integration.conftest import ROOT, _migrate, run_in_thread


async def test_models_match_migrated_schema(db_urls) -> None:  # type: ignore[no-untyped-def]
    engine = create_async_engine(db_urls["AL_DATABASE_MIGRATION_URL"])

    def _diff(conn):  # type: ignore[no-untyped-def]
        ctx = MigrationContext.configure(conn, opts={"compare_type": True})
        return compare_metadata(ctx, Base.metadata)

    async with engine.connect() as conn:
        diff = await conn.run_sync(_diff)
        forced = set(
            (
                await conn.execute(text("SELECT relname FROM pg_class WHERE relrowsecurity AND relforcerowsecurity"))
            ).scalars()
        )
    await engine.dispose()
    assert diff == []
    assert forced == set(TENANT_TABLES)


async def test_downgrade_and_upgrade_round_trip(db_urls) -> None:  # type: ignore[no-untyped-def]
    if os.environ.get("AL_TEST_DATABASE_URL"):
        pytest.skip("round trip needs the throwaway cluster")
    env = {**os.environ, "PGTEST_DB": "agentloom_roundtrip"}
    proc = await run_in_thread(
        lambda: subprocess.run(
            ["bash", str(ROOT / "scripts/test-db.sh"), "reset"], env=env, check=True, capture_output=True, text=True
        )
    )
    out = proc.stdout
    url = next(line.split("=", 1)[1] for line in out.splitlines() if line.startswith("AL_DATABASE_MIGRATION_URL"))
    await run_in_thread(lambda: _migrate(url))
    await run_in_thread(lambda: _migrate(url, "base", down=True))
    await run_in_thread(lambda: _migrate(url, app_password="rotated-test-only"))
    engine = create_async_engine(url)
    async with engine.connect() as conn:
        sql = "SELECT count(*) FROM pg_policies WHERE policyname = 'tenant_isolation'"
        n = (await conn.execute(text(sql))).scalar()
    await engine.dispose()
    assert n == len(TENANT_TABLES)
    # AL_APP_DB_PASSWORD support: the app role can now log in to the fresh database with that password
    # (the role is cluster-wide, so restore the session password afterwards)
    app_url = url.replace("agentloom_owner:owner-test-only", "agentloom_app:rotated-test-only")
    app_engine = create_async_engine(app_url)
    try:
        async with app_engine.connect() as conn:
            assert (await conn.execute(text("SELECT current_user"))).scalar() == "agentloom_app"
    finally:
        await app_engine.dispose()
        await run_in_thread(lambda: _migrate(url, app_password="app-test-only"))
