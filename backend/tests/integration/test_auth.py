import httpx
import pytest
from asgi_lifespan import LifespanManager
from fakeredis import FakeAsyncRedis

from agentloom.api.main import create_app


async def test_dev_token_and_me(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder", email="Builder@Example.com")
    r = await client.get("/v1/me", headers=who["headers"])
    assert r.status_code == 200
    assert r.json() == {
        "tenantId": who["tenant_id"],
        "userId": who["user_id"],
        "role": "builder",
        "email": "builder@example.com",
        "auth": "dev",
    }


async def test_same_tenant_name_joins_same_tenant(login) -> None:  # type: ignore[no-untyped-def]
    a = await login("owner")
    b = await login("viewer", tenant=a["tenant"])
    assert a["tenant_id"] == b["tenant_id"]
    assert a["user_id"] != b["user_id"]


@pytest.mark.parametrize("header", [None, "Bearer junk", "Token abc", "Bearer al_unknownkey"])
async def test_bad_token_is_401_problem(client, header) -> None:  # type: ignore[no-untyped-def]
    headers = {"Authorization": header} if header else {}
    r = await client.get("/v1/agents", headers=headers)
    assert r.status_code == 401
    assert r.headers["content-type"].startswith("application/problem+json")
    body = r.json()
    assert body["status"] == 401
    assert body["type"].endswith("/unauthorized")
    assert body["request_id"] == r.headers["x-request-id"]


async def test_dev_token_validation_errors(client) -> None:  # type: ignore[no-untyped-def]
    r = await client.post("/v1/auth/dev-token", json={"tenant_name": "", "email": "nope", "role": "god"})
    assert r.status_code == 422
    body = r.json()
    assert body["type"].endswith("/validation")
    assert {e["loc"][-1] for e in body["errors"]} == {"tenant_name", "email", "role"}


async def test_dev_token_is_404_in_oidc_mode(settings, redis) -> None:  # type: ignore[no-untyped-def]
    oidc = settings.model_copy(
        update={
            "auth_mode": "oidc",
            "oidc_issuer": "https://idp.test",
            "oidc_audience": "agentloom",
            "oidc_jwks_url": "https://idp.test/jwks",
        }
    )
    app = create_app(oidc, redis=FakeAsyncRedis(decode_responses=True))
    async with (
        LifespanManager(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://x") as c,
    ):
        r = await c.post("/v1/auth/dev-token", json={"tenant_name": "t", "email": "a@b.co", "role": "owner"})
    assert r.status_code == 404


async def test_api_key_lifecycle(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    r = await client.post("/v1/api-keys", json={"name": "ci"}, headers=who["headers"])
    assert r.status_code == 201
    created = r.json()
    assert created["key"].startswith("al_")
    key_headers = {"Authorization": f"Bearer {created['key']}"}
    me = (await client.get("/v1/me", headers=key_headers)).json()
    assert (me["tenantId"], me["role"], me["auth"]) == (who["tenant_id"], "builder", "api_key")
    listed = (await client.get("/v1/api-keys", headers=who["headers"])).json()
    assert [k["prefix"] for k in listed] == [created["prefix"]]
    assert "key" not in listed[0]
    assert (await client.delete(f"/v1/api-keys/{created['id']}", headers=who["headers"])).status_code == 204
    assert (await client.get("/v1/me", headers=key_headers)).status_code == 401


async def test_role_denials(client, login) -> None:  # type: ignore[no-untyped-def]
    viewer = await login("viewer")
    r = await client.post("/v1/agents", json={"name": "x"}, headers=viewer["headers"])
    assert r.status_code == 403
    assert r.json()["type"].endswith("/forbidden")
    assert (await client.get("/v1/agents", headers=viewer["headers"])).status_code == 200
    builder = await login("builder")
    r = await client.post(
        f"/v1/approvals/{'0' * 8}-0000-0000-0000-{'0' * 12}/decision",
        json={"decision": "approve"},
        headers=builder["headers"],
    )
    assert r.status_code == 403
