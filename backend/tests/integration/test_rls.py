"""Row Level Security is enforced for the non-owner app role, at the database level."""

import uuid

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError, ProgrammingError

from agentloom.core.db import system_session, tenant_session
from agentloom.core.models import Agent, Run
from tests.integration.conftest import published_flow


async def _seed(client, login):  # type: ignore[no-untyped-def]
    a, b = await login("owner"), await login("owner")
    for who in (a, b):
        r = await client.post("/v1/agents", json={"name": f"agent of {who['tenant']}"}, headers=who["headers"])
        assert r.status_code == 201
        fid = await published_flow(client, who["headers"])
        r = await client.post("/v1/runs", json={"flowId": fid, "input": {"q": 1}}, headers=who["headers"])
        assert r.status_code == 202
    return a, b


async def test_app_role_is_not_owner_and_has_no_bypass(app) -> None:  # type: ignore[no-untyped-def]
    async with system_session() as db:
        row = (
            await db.execute(
                text(
                    "SELECT current_user AS u, r.rolsuper, r.rolbypassrls "
                    "FROM pg_roles r WHERE r.rolname = current_user"
                )
            )
        ).one()
    assert row.u == "agentloom_app"
    assert row.rolsuper is False
    assert row.rolbypassrls is False


async def test_tenant_sees_only_its_own_rows(client, login) -> None:  # type: ignore[no-untyped-def]
    a, _b = await _seed(client, login)
    async with tenant_session(a["tenant_id"]) as db:
        agent_tenants = set((await db.execute(select(Agent.tenant_id))).scalars())
        run_tenants = set((await db.execute(select(Run.tenant_id))).scalars())
    assert agent_tenants == {uuid.UUID(a["tenant_id"])}
    assert run_tenants == {uuid.UUID(a["tenant_id"])}


async def test_no_tenant_set_sees_nothing(client, login) -> None:  # type: ignore[no-untyped-def]
    await _seed(client, login)
    async with system_session() as db:
        assert (await db.execute(select(func.count()).select_from(Agent))).scalar_one() == 0
        assert (await db.execute(select(func.count()).select_from(Run))).scalar_one() == 0


async def test_reused_pooled_connection_does_not_leak_tenant(client, login) -> None:  # type: ignore[no-untyped-def]
    a, _ = await _seed(client, login)
    for _ in range(3):  # after SET LOCAL ends the GUC is '' on the pooled connection; must not error or leak
        async with tenant_session(a["tenant_id"]) as db:
            await db.execute(select(Agent.id))
        async with system_session() as db:
            assert (await db.execute(select(func.count()).select_from(Agent))).scalar_one() == 0


async def test_cannot_write_into_another_tenant(client, login) -> None:  # type: ignore[no-untyped-def]
    a, b = await _seed(client, login)

    async def write_into_b() -> None:
        async with tenant_session(a["tenant_id"]) as db:
            db.add(Agent(tenant_id=uuid.UUID(b["tenant_id"]), name="sneaky"))
            await db.flush()

    with pytest.raises(DBAPIError, match="row-level security"):
        await write_into_b()


async def test_cross_tenant_update_affects_nothing(client, login) -> None:  # type: ignore[no-untyped-def]
    a, b = await _seed(client, login)
    async with tenant_session(a["tenant_id"]) as db:
        res = await db.execute(text("UPDATE agents SET name = 'pwned' WHERE tenant_id = :b"), {"b": b["tenant_id"]})
        assert res.rowcount == 0  # type: ignore[attr-defined]


async def test_app_role_cannot_write_tenants_or_rewrite_audit(client, login) -> None:  # type: ignore[no-untyped-def]
    a, _ = await _seed(client, login)
    with pytest.raises(ProgrammingError, match="permission denied"):
        async with system_session() as db:
            await db.execute(text("INSERT INTO tenants (name) VALUES ('x')"))
    with pytest.raises(ProgrammingError, match="permission denied"):
        async with tenant_session(a["tenant_id"]) as db:
            await db.execute(text("DELETE FROM audit_log"))


async def test_api_returns_404_for_other_tenants_resources(client, login) -> None:  # type: ignore[no-untyped-def]
    a, b = await login("owner"), await login("owner")
    r = await client.post("/v1/agents", json={"name": "secret agent"}, headers=b["headers"])
    agent_id = r.json()["id"]
    assert (await client.get(f"/v1/agents/{agent_id}", headers=a["headers"])).status_code == 404
    assert (await client.delete(f"/v1/agents/{agent_id}", headers=a["headers"])).status_code == 404
    listed = (await client.get("/v1/agents", headers=a["headers"])).json()["items"]
    assert agent_id not in {x["id"] for x in listed}
