"""Keycloak claim mapping (CONTRACTS v2 E): tenant from ``tenant_id``, role from ``realm_access.roles``,
first login provisions the user only when the tenant exists. Local RSA key + JWKS served by respx."""

from __future__ import annotations

import uuid

import httpx
import respx
from asgi_lifespan import LifespanManager
from fakeredis import FakeAsyncRedis

from agentloom.api.main import create_app
from tests import oidc_helpers as idp


def kc_token(tenant: object, roles: list[str], sub: str = "kc-user", **extra: object) -> str:
    """A Keycloak-shaped access token (no al_* claims)."""
    return idp.token(
        tenant="",
        role="",
        sub=sub,
        al_tenant=None,
        al_role=None,
        tenant_id=tenant,
        realm_access={"roles": ["offline_access", "uma_authorization", *roles]},
        **extra,
    )


async def test_keycloak_claims(settings, login) -> None:  # type: ignore[no-untyped-def]
    owner = await login("owner")
    tid = owner["tenant_id"]
    oidc = settings.model_copy(
        update={
            "auth_mode": "oidc",
            "oidc_issuer": idp.ISSUER,
            "oidc_audience": idp.AUDIENCE,
            "oidc_jwks_url": idp.JWKS_URL,
        }
    )
    app = create_app(oidc, redis=FakeAsyncRedis(decode_responses=True))
    cases = {
        "approver": kc_token(tid, ["approver", "viewer"], sub="ann"),
        "highest": kc_token(tid, ["viewer", "builder", "admin"], sub="bob"),
        "none": kc_token(tid, [], sub="cy"),
        "list_attr": kc_token([tid], ["builder"], sub="dee"),
        "client_role": kc_token(tid, [], sub="eve", resource_access={idp.AUDIENCE: {"roles": ["owner"]}}),
        "unknown_tenant": kc_token(str(uuid.uuid4()), ["admin"], sub="fay"),
        "no_tenant": kc_token(None, ["admin"], sub="gus"),
    }
    out = {}
    async with (
        LifespanManager(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api.test") as c,
    ):
        with respx.mock(assert_all_called=False) as m:
            m.get(idp.JWKS_URL).mock(return_value=httpx.Response(200, json=idp.jwks()))
            for name, tok in cases.items():
                out[name] = await c.get("/v1/me", headers={"Authorization": f"Bearer {tok}"})
    assert out["approver"].json()["role"] == "approver"
    assert out["approver"].json()["tenantId"] == tid
    assert out["highest"].json()["role"] == "admin"
    assert out["none"].json()["role"] == "viewer"
    assert out["list_attr"].json()["role"] == "builder"
    assert out["client_role"].json()["role"] == "owner"
    assert out["unknown_tenant"].status_code == 403
    assert out["no_tenant"].status_code == 403
