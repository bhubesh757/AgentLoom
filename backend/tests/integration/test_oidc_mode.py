import httpx
import respx
from asgi_lifespan import LifespanManager
from fakeredis import FakeAsyncRedis

from agentloom.api.main import create_app
from tests import oidc_helpers as idp


async def test_oidc_user_is_upserted_with_tenant_and_role(settings, login) -> None:  # type: ignore[no-untyped-def]
    tenant = await login("owner")  # creates the tenant row (dev bootstrap) to attach the OIDC user to
    oidc = settings.model_copy(
        update={
            "auth_mode": "oidc",
            "oidc_issuer": idp.ISSUER,
            "oidc_audience": idp.AUDIENCE,
            "oidc_jwks_url": idp.JWKS_URL,
        }
    )
    app = create_app(oidc, redis=FakeAsyncRedis(decode_responses=True))
    h1 = {"Authorization": f"Bearer {idp.token(tenant=tenant['tenant_id'], role='approver', sub='alice')}"}
    h2 = {"Authorization": f"Bearer {idp.token(tenant=tenant['tenant_id'], role='admin', sub='alice')}"}
    h3 = {"Authorization": f"Bearer {idp.token(tenant='', sub='bob')}"}
    async with (
        LifespanManager(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api.test") as c,
    ):
        with respx.mock(assert_all_called=False) as idp_mock:
            idp_mock.get(idp.JWKS_URL).mock(return_value=httpx.Response(200, json=idp.jwks()))
            first = await c.get("/v1/me", headers=h1)
            second = await c.get("/v1/me", headers=h2)
            no_tenant = await c.get("/v1/me", headers=h3)
    assert first.status_code == 200, first.text
    a, b = first.json(), second.json()
    assert (a["tenantId"], a["role"], a["auth"]) == (tenant["tenant_id"], "approver", "oidc")
    assert b["userId"] == a["userId"]
    assert b["role"] == "admin"  # IdP role wins on each login
    assert no_tenant.status_code == 403
