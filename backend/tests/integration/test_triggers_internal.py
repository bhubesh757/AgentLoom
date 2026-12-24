"""Webhook triggers (public API) + internal endpoints for the Rust ingress (CONTRACTS v2 E)."""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator

import httpx
import pytest
from asgi_lifespan import LifespanManager
from fakeredis import FakeAsyncRedis
from pydantic import SecretStr
from sqlalchemy import select, text, update

from agentloom.api.main import create_app
from agentloom.core.db import tenant_session
from agentloom.core.models import Outbox, Run
from tests.integration.conftest import published_flow

INTERNAL = "internal-test-token-not-real"


@pytest.fixture(scope="module")
async def iclient(settings) -> AsyncIterator[httpx.AsyncClient]:  # type: ignore[no-untyped-def]
    app = create_app(
        settings.model_copy(update={"internal_token": SecretStr(INTERNAL)}), redis=FakeAsyncRedis(decode_responses=True)
    )
    async with (
        LifespanManager(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api.test") as c,
    ):
        yield c


SVC = {"Authorization": f"Bearer {INTERNAL}"}


async def test_trigger_crud_and_secret_shown_once(iclient, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    fid = await published_flow(iclient, who["headers"])
    r = await iclient.post(f"/v1/flows/{fid}/triggers", json={"name": "alertmanager"}, headers=who["headers"])
    assert r.status_code == 201, r.text
    created = r.json()
    assert created["secret"].startswith("whsec_")
    assert len(created["secret"]) > 40
    assert created["urlPath"] == f"/hooks/{created['id']}"
    assert created["dedupeWindowS"] == 900
    listed = (await iclient.get(f"/v1/flows/{fid}/triggers", headers=who["headers"])).json()
    assert [t["id"] for t in listed] == [created["id"]]
    assert "secret" not in listed[0]

    viewer = await login("viewer", tenant=who["tenant"])
    assert (
        await iclient.post(f"/v1/flows/{fid}/triggers", json={"name": "x"}, headers=viewer["headers"])
    ).status_code == 403
    other = await login("owner")  # another tenant: RLS hides the flow and the trigger
    assert (
        await iclient.post(f"/v1/flows/{fid}/triggers", json={"name": "x"}, headers=other["headers"])
    ).status_code == 404
    assert (await iclient.delete(f"/v1/triggers/{created['id']}", headers=other["headers"])).status_code == 404
    assert (await iclient.delete(f"/v1/triggers/{created['id']}", headers=who["headers"])).status_code == 204
    assert (await iclient.get(f"/internal/v1/triggers/{created['id']}", headers=SVC)).status_code == 404


async def test_internal_auth(iclient, client) -> None:  # type: ignore[no-untyped-def]
    tid = uuid.uuid4()
    assert (await iclient.get(f"/internal/v1/triggers/{tid}")).status_code == 401
    assert (
        await iclient.get(f"/internal/v1/triggers/{tid}", headers={"Authorization": "Bearer nope"})
    ).status_code == 401
    assert (await iclient.get(f"/internal/v1/triggers/{tid}", headers=SVC)).status_code == 404
    # the default app has no AL_INTERNAL_TOKEN: internal endpoints do not exist
    assert (await client.get(f"/internal/v1/triggers/{tid}", headers=SVC)).status_code == 404


async def test_fire_creates_run_and_dedupes(iclient, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    fid = await published_flow(iclient, who["headers"])
    trig = (
        await iclient.post(
            f"/v1/flows/{fid}/triggers", json={"name": "am", "dedupeWindowS": 60}, headers=who["headers"]
        )
    ).json()
    looked = (await iclient.get(f"/internal/v1/triggers/{trig['id']}", headers=SVC)).json()
    assert looked == {
        "id": trig["id"],
        "tenant_id": who["tenant_id"],
        "flow_id": fid,
        "secret": trig["secret"],
        "dedupe_window_s": 60,
        "enabled": True,
    }
    body = {"payload": {"alertname": "HighErrorRate", "severity": "critical"}, "dedupe_key": "delivery-1"}
    first = await iclient.post(f"/internal/v1/triggers/{trig['id']}/fire", json=body, headers=SVC)
    again = await iclient.post(f"/internal/v1/triggers/{trig['id']}/fire", json=body, headers=SVC)
    assert first.status_code == 200, first.text
    assert first.json()["deduplicated"] is False
    assert again.json() == {"run_id": first.json()["run_id"], "deduplicated": True}
    run_id = uuid.UUID(first.json()["run_id"])
    tenant = uuid.UUID(who["tenant_id"])
    async with tenant_session(tenant) as db:
        run = await db.get(Run, run_id)
        assert run is not None
        assert run.input == body["payload"]
        assert run.status == "queued"
        assert run.lane == "flow"
        n = (await db.execute(select(Outbox).where(Outbox.key == str(run_id)))).scalars().all()
        assert len(n) == 1
        assert n[0].topic == "runs.start"
        # after the dedupe window the same key starts a new run
        await db.execute(update(Run).where(Run.id == run_id).values(created_at=text("now() - interval '2 minutes'")))
    later = (await iclient.post(f"/internal/v1/triggers/{trig['id']}/fire", json=body, headers=SVC)).json()
    assert later["deduplicated"] is False
    assert later["run_id"] != str(run_id)
    # a list payload is wrapped; bad dedupe keys are rejected
    r = await iclient.post(
        f"/internal/v1/triggers/{trig['id']}/fire", json={"payload": [1, 2], "dedupe_key": "d-2"}, headers=SVC
    )
    async with tenant_session(tenant) as db:
        run2 = await db.get(Run, uuid.UUID(r.json()["run_id"]))
        assert run2 is not None
        assert run2.input == {"payload": [1, 2]}
    bad = await iclient.post(
        f"/internal/v1/triggers/{trig['id']}/fire", json={"payload": {}, "dedupe_key": "has space"}, headers=SVC
    )
    assert bad.status_code == 422


async def test_fire_needs_published_flow(iclient, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    fid = await published_flow(iclient, who["headers"])
    trig = (await iclient.post(f"/v1/flows/{fid}/triggers", json={"name": "x"}, headers=who["headers"])).json()
    await iclient.patch(f"/v1/flows/{fid}", json={"nodes": [], "edges": []}, headers=who["headers"])  # -> draft
    r = await iclient.post(
        f"/internal/v1/triggers/{trig['id']}/fire", json={"payload": {}, "dedupe_key": "k"}, headers=SVC
    )
    assert r.status_code == 409
