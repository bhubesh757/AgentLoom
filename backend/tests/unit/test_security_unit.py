import uuid
from datetime import UTC, datetime, timedelta

import jwt
import pytest

from agentloom.core.errors import Forbidden, Unauthorized
from agentloom.core.security import (
    DEV_AUDIENCE,
    DEV_ISSUER,
    Authenticator,
    Principal,
    hash_api_key,
    issue_dev_token,
    new_api_key,
)
from tests.conftest import TEST_JWT_SECRET


def test_api_key_format_and_hash() -> None:
    raw, prefix, digest = new_api_key()
    assert raw.startswith("al_")
    assert raw.startswith(prefix)
    assert len(digest) == 64
    assert digest == hash_api_key(raw)
    assert raw not in digest


async def test_dev_token_round_trip(make_settings) -> None:  # type: ignore[no-untyped-def]
    settings = make_settings()
    tid, uid = uuid.uuid4(), uuid.uuid4()
    token, ttl = issue_dev_token(settings, tenant_id=tid, user_id=uid, role="builder", email="a@b.co")
    p = await Authenticator(settings).authenticate(f"Bearer {token}")
    assert (p.tenant_id, p.user_id, p.role, p.auth) == (tid, uid, "builder", "dev")
    assert ttl > 0


@pytest.mark.parametrize("header", [None, "", "Basic abc", "Bearer ", "Bearer not-a-jwt"])
async def test_bad_credentials_are_401(make_settings, header) -> None:  # type: ignore[no-untyped-def]
    with pytest.raises(Unauthorized):
        await Authenticator(make_settings()).authenticate(header)


async def test_expired_and_wrong_alg_tokens_rejected(make_settings) -> None:  # type: ignore[no-untyped-def]
    base = {"iss": DEV_ISSUER, "aud": DEV_AUDIENCE, "sub": str(uuid.uuid4()), "tid": str(uuid.uuid4()), "role": "owner"}
    expired = jwt.encode({**base, "exp": datetime.now(UTC) - timedelta(hours=1)}, TEST_JWT_SECRET, algorithm="HS256")
    other_key = jwt.encode({**base, "exp": datetime.now(UTC) + timedelta(hours=1)}, "x" * 40, algorithm="HS256")
    none_alg = jwt.encode({**base, "exp": datetime.now(UTC) + timedelta(hours=1)}, None, algorithm="none")
    auth = Authenticator(make_settings())
    for token in (expired, other_key, none_alg):
        with pytest.raises(Unauthorized):
            await auth.authenticate(f"Bearer {token}")


@pytest.mark.parametrize(
    ("role", "read", "write", "approve", "admin"),
    [
        ("viewer", True, False, False, False),
        ("builder", True, True, False, False),
        ("approver", True, False, True, False),
        ("admin", True, True, True, True),
        ("owner", True, True, True, True),
    ],
)
def test_role_capabilities(role: str, read: bool, write: bool, approve: bool, admin: bool) -> None:
    p = Principal(tenant_id=uuid.uuid4(), user_id=uuid.uuid4(), role=role, email=None, auth="dev")
    assert (p.can("read"), p.can("write"), p.can("approve"), p.can("admin")) == (read, write, approve, admin)
    if not write:
        with pytest.raises(Forbidden):
            p.require("write")
