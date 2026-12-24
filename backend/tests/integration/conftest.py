"""Integration fixtures: a REAL Postgres 16 (scripts/test-db.sh), Alembic migrations as the owner role,
the API connected as the non-owner ``agentloom_app`` role, fakeredis and a fake toolgate.

Set AL_TEST_DATABASE_URL + AL_TEST_DATABASE_MIGRATION_URL to use an existing database instead
(the app-role URL must not be the owner, or RLS is not exercised).
"""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from typing import Any

import httpx
import pytest
from alembic import command
from alembic.config import Config
from asgi_lifespan import LifespanManager
from fakeredis import FakeAsyncRedis
from fastapi import FastAPI

from agentloom.api.main import create_app
from agentloom.core.settings import Settings
from tests.conftest import TEST_JWT_SECRET, fake_toolgate_handler

ROOT = Path(__file__).resolve().parents[2]
PG_BIN = os.environ.get("PG_BIN", "/usr/lib/postgresql/16/bin")


def _start_test_db() -> dict[str, str]:
    if not shutil.which("initdb", path=PG_BIN) and not Path(PG_BIN, "initdb").exists():
        pytest.skip("Postgres 16 binaries not found; set PG_BIN or AL_TEST_DATABASE_URL")
    out = subprocess.run(
        ["bash", str(ROOT / "scripts/test-db.sh"), "start"], check=True, capture_output=True, text=True
    ).stdout
    return dict(line.split("=", 1) for line in out.splitlines() if line.startswith("AL_DATABASE"))


def _migrate(url: str, revision: str = "head", down: bool = False, app_password: str | None = None) -> None:
    cfg = Config(str(ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(ROOT / "migrations"))
    cfg.attributes["url"] = url
    cfg.attributes["app_password"] = app_password
    cfg.attributes["configure_logger"] = False
    (command.downgrade if down else command.upgrade)(cfg, revision)


@pytest.fixture(scope="session")
def db_urls() -> dict[str, str]:
    if os.environ.get("AL_TEST_DATABASE_URL"):
        urls = {
            "AL_DATABASE_URL": os.environ["AL_TEST_DATABASE_URL"],
            "AL_DATABASE_MIGRATION_URL": os.environ["AL_TEST_DATABASE_MIGRATION_URL"],
        }
        _migrate(urls["AL_DATABASE_MIGRATION_URL"])
        return urls
    urls = _start_test_db()
    _migrate(urls["AL_DATABASE_MIGRATION_URL"])
    subprocess.run(["bash", str(ROOT / "scripts/test-db.sh"), "app-login"], check=True, capture_output=True)
    return urls


@pytest.fixture(scope="session")
def settings(db_urls: dict[str, str]) -> Settings:
    return Settings(
        env="test",
        auth_mode="dev",
        jwt_secret=TEST_JWT_SECRET,
        log_json=False,
        log_level="WARNING",
        database_url=db_urls["AL_DATABASE_URL"],
        database_migration_url=db_urls["AL_DATABASE_MIGRATION_URL"],
        toolgate_url="http://toolgate.test",
        toolgate_token="change-me",
        redis_url="redis://fake",
        sse_block_ms=100,
        db_pool_size=5,
    )


@pytest.fixture(scope="session")
async def redis() -> AsyncIterator[FakeAsyncRedis]:
    r = FakeAsyncRedis(decode_responses=True)
    yield r
    await r.aclose()


@pytest.fixture(scope="session")
async def app(settings: Settings, redis: FakeAsyncRedis) -> AsyncIterator[FastAPI]:
    application = create_app(settings, redis=redis, toolgate_transport=httpx.MockTransport(fake_toolgate_handler))
    async with LifespanManager(application):
        yield application


@pytest.fixture
async def client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api.test") as c:
        yield c


Login = Callable[..., Awaitable[dict[str, Any]]]


@pytest.fixture
def login(client: httpx.AsyncClient) -> Login:
    """``await login(role="builder", tenant=...)`` -> {"headers", "tenant_id", "user_id", "tenant"}."""

    async def _login(role: str = "owner", tenant: str | None = None, email: str | None = None) -> dict[str, Any]:
        tenant = tenant or f"t-{uuid.uuid4().hex[:10]}"
        email = email or f"{role}-{uuid.uuid4().hex[:6]}@example.com"
        r = await client.post("/v1/auth/dev-token", json={"tenant_name": tenant, "email": email, "role": role})
        assert r.status_code == 200, r.text
        body = r.json()
        return {
            "headers": {"Authorization": f"Bearer {body['access_token']}"},
            "tenant_id": body["tenant_id"],
            "user_id": body["user_id"],
            "tenant": tenant,
        }

    return _login


def flow_body(name: str = "Incident flow", *, valid: bool = True) -> dict[str, Any]:
    nodes = [
        {"id": "t", "type": "trigger", "position": {"x": 0, "y": 0}, "data": {"label": "Start"}},
        {"id": "a", "type": "agent", "position": {"x": 1, "y": 0}, "data": {"label": "Triage", "refId": "x"}},
        {"id": "o", "type": "output", "position": {"x": 2, "y": 0}, "data": {"label": "Done"}},
    ]
    edges = [{"id": "e1", "source": "t", "target": "a"}, {"id": "e2", "source": "a", "target": "o"}]
    if not valid:
        edges.append({"id": "e3", "source": "a", "target": "ghost"})
    return {"name": name, "description": "test", "nodes": nodes, "edges": edges}


async def published_flow(client: httpx.AsyncClient, headers: dict[str, str]) -> str:
    r = await client.post("/v1/flows", json=flow_body(), headers=headers)
    assert r.status_code == 201, r.text
    fid = r.json()["id"]
    r = await client.post(f"/v1/flows/{fid}/publish", headers=headers)
    assert r.status_code == 200, r.text
    return str(fid)


async def run_in_thread(fn: Callable[[], Any]) -> Any:
    return await asyncio.to_thread(fn)
