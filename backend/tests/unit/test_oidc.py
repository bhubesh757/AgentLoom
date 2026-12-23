import time
import uuid

import httpx
import pytest
import respx

from agentloom.core.errors import Unauthorized
from agentloom.core.security import OIDCVerifier
from tests import oidc_helpers as idp


@pytest.fixture
def verifier(make_settings):  # type: ignore[no-untyped-def]
    return OIDCVerifier(
        make_settings(auth_mode="oidc", oidc_issuer=idp.ISSUER, oidc_audience=idp.AUDIENCE, oidc_jwks_url=idp.JWKS_URL)
    )


@respx.mock
async def test_valid_rs256_token(verifier) -> None:  # type: ignore[no-untyped-def]
    route = respx.get(idp.JWKS_URL).mock(return_value=httpx.Response(200, json=idp.jwks()))
    tid = uuid.uuid4()
    claims = await verifier.verify(idp.token(tenant=tid))
    assert claims["al_tenant"] == str(tid)
    await verifier.verify(idp.token(tenant=tid))
    assert route.call_count == 1  # JWKS cached


@respx.mock
@pytest.mark.parametrize(
    "overrides",
    [{"aud": "someone-else"}, {"iss": "https://evil.test"}, {"exp": int(time.time()) - 600}],
)
async def test_rejects_bad_claims(verifier, overrides) -> None:  # type: ignore[no-untyped-def]
    respx.get(idp.JWKS_URL).mock(return_value=httpx.Response(200, json=idp.jwks()))
    with pytest.raises(Unauthorized):
        await verifier.verify(idp.token(tenant=uuid.uuid4(), **overrides))


@respx.mock
async def test_unknown_kid_and_hs256_rejected(verifier) -> None:  # type: ignore[no-untyped-def]
    respx.get(idp.JWKS_URL).mock(return_value=httpx.Response(200, json=idp.jwks()))
    with pytest.raises(Unauthorized, match="unknown key"):
        await verifier.verify(idp.token(tenant=uuid.uuid4(), kid="rotated-away"))
    import jwt

    forged = jwt.encode(
        {"iss": idp.ISSUER, "aud": idp.AUDIENCE, "sub": "x", "exp": int(time.time()) + 60},
        "x" * 40,
        algorithm="HS256",
        headers={"kid": idp.KID},
    )
    with pytest.raises(Unauthorized, match="algorithm"):
        await verifier.verify(forged)


@respx.mock
async def test_idp_down_is_401_not_500(verifier) -> None:  # type: ignore[no-untyped-def]
    respx.get(idp.JWKS_URL).mock(return_value=httpx.Response(503))
    with pytest.raises(Unauthorized, match="unavailable"):
        await verifier.verify(idp.token(tenant=uuid.uuid4()))


def test_builder_who_is_also_approver_keeps_both(verifier) -> None:  # type: ignore[no-untyped-def]
    """Review R-8: realm roles ['builder', 'approver'] must allow writing and approving."""
    from agentloom.core.security import Principal

    claims = {"realm_access": {"roles": ["offline_access", "builder", "approver"]}}
    assert verifier.role_of(claims) == "builder"
    roles = verifier.roles_of(claims)
    assert roles == frozenset({"builder", "approver"})
    p = Principal(tenant_id=uuid.uuid4(), user_id=uuid.uuid4(), role="builder", email=None, auth="oidc", roles=roles)
    assert p.can("write")
    assert p.can("approve")
    assert not p.can("admin")
