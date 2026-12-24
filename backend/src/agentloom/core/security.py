"""Authentication and role checks.

Credentials (``Authorization: Bearer ...``):

* ``al_...`` API key -> sha256 lookup through the SECURITY DEFINER function
  ``agentloom_resolve_api_key`` (works before a tenant is known). The key acts with its creator's role.
* JWT, ``AL_AUTH_MODE=dev``  -> HS256 signed by ``AL_JWT_SECRET`` (issued by ``/v1/auth/dev-token``).
* JWT, ``AL_AUTH_MODE=oidc`` -> RS256/ES256 verified against the issuer's JWKS (cached, refreshed on
  unknown ``kid``). Keycloak (CONTRACTS v2 E): tenant from claim ``AL_OIDC_TENANT_CLAIM`` (default
  ``tenant_id``, a user-attribute protocol mapper), role = highest AgentLoom role in
  ``realm_access.roles`` (or an explicit ``al_role`` claim). The user row is provisioned on first login
  if the tenant exists, and its role follows the IdP on every login.

Roles: viewer < builder; approver is separate; admin/owner pass every check.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import secrets
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import httpx
import jwt
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError

from agentloom.core.db import system_session, tenant_session
from agentloom.core.errors import Forbidden, Unauthorized
from agentloom.core.models import USER_ROLES, User
from agentloom.core.settings import Settings

Role = Literal["owner", "admin", "builder", "approver", "viewer"]
API_KEY_PREFIX = "al_"
DEV_ISSUER = "agentloom-dev"
DEV_AUDIENCE = "agentloom-api"
SUPER_ROLES: frozenset[str] = frozenset({"owner", "admin"})

# Which roles satisfy a required capability (admin/owner are added automatically).
CAPABILITIES: dict[str, frozenset[str]] = {
    "read": frozenset(USER_ROLES),
    "write": frozenset({"builder"}),
    "approve": frozenset({"approver"}),
    "admin": frozenset(),
}


@dataclass(frozen=True, slots=True)
class Principal:
    tenant_id: uuid.UUID
    user_id: uuid.UUID
    role: str
    email: str | None
    auth: Literal["dev", "oidc", "api_key"]
    # Every AgentLoom role the identity provider granted (OIDC); ``role`` is the highest of them.
    roles: frozenset[str] = frozenset()

    @property
    def actor(self) -> str:
        return f"user:{self.user_id}" if self.auth != "api_key" else f"api_key-user:{self.user_id}"

    def can(self, capability: str) -> bool:
        allowed = CAPABILITIES.get(capability, frozenset())
        return any(r in SUPER_ROLES or r in allowed for r in {self.role, *self.roles})

    def require(self, capability: str) -> None:
        if not self.can(capability):
            raise Forbidden(f"Role '{self.role}' may not perform '{capability}' actions.")


# ---------------------------------------------------------------- API keys
def new_api_key() -> tuple[str, str, str]:
    """Return ``(plaintext, prefix, sha256_hex)``. Show the plaintext once; store only the hash."""
    raw = API_KEY_PREFIX + secrets.token_urlsafe(32)
    return raw, raw[:10], hash_api_key(raw)


def hash_api_key(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


async def resolve_api_key(raw: str) -> Principal:
    async with system_session() as db:
        row = (await db.execute(text("SELECT * FROM agentloom_resolve_api_key(:h)"), {"h": hash_api_key(raw)})).first()
    if row is None:
        raise Unauthorized("Invalid or revoked API key.")
    return Principal(tenant_id=row.tenant_id, user_id=row.user_id, role=row.role, email=row.email, auth="api_key")


# ---------------------------------------------------------------- dev tokens
def issue_dev_token(
    settings: Settings, *, tenant_id: uuid.UUID, user_id: uuid.UUID, role: str, email: str
) -> tuple[str, int]:
    ttl = settings.jwt_ttl_minutes * 60
    now = datetime.now(UTC)
    claims = {
        "iss": DEV_ISSUER,
        "aud": DEV_AUDIENCE,
        "sub": str(user_id),
        "tid": str(tenant_id),
        "role": role,
        "email": email,
        "iat": now,
        "nbf": now,
        "exp": now + timedelta(seconds=ttl),
        "jti": uuid.uuid4().hex,
    }
    return jwt.encode(claims, settings.jwt_secret.get_secret_value(), algorithm="HS256"), ttl


def _verify_dev_token(settings: Settings, token: str) -> Principal:
    try:
        claims = jwt.decode(
            token,
            settings.jwt_secret.get_secret_value(),
            algorithms=["HS256"],
            audience=DEV_AUDIENCE,
            issuer=DEV_ISSUER,
            options={"require": ["exp", "sub", "iss", "aud"]},
            leeway=30,
        )
        role = claims["role"]
        if role not in USER_ROLES:
            raise Unauthorized("Token has an unknown role.")
        return Principal(
            tenant_id=uuid.UUID(claims["tid"]),
            user_id=uuid.UUID(claims["sub"]),
            role=role,
            email=claims.get("email"),
            auth="dev",
        )
    except (jwt.PyJWTError, KeyError, ValueError) as exc:
        raise Unauthorized("Invalid or expired token.") from exc


# ---------------------------------------------------------------- OIDC
class JWKSCache:
    """Caches the issuer's JWKS; refetches at most every ``min_refresh_s`` on an unknown ``kid``."""

    def __init__(self, url: str, ttl_s: float = 3600.0, min_refresh_s: float = 30.0) -> None:
        self.url, self.ttl_s, self.min_refresh_s = url, ttl_s, min_refresh_s
        self._keys: dict[str, jwt.PyJWK] = {}
        self._fetched = 0.0
        self._lock = asyncio.Lock()

    async def _refresh(self) -> None:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(self.url)
            resp.raise_for_status()
            jwks = resp.json()
        keys = {}
        for k in jwks.get("keys", []):
            if k.get("use", "sig") == "sig" and "kid" in k:
                keys[k["kid"]] = jwt.PyJWK(k)
        self._keys, self._fetched = keys, time.monotonic()

    async def get(self, kid: str) -> jwt.PyJWK:
        age = time.monotonic() - self._fetched
        if kid not in self._keys or age > self.ttl_s:
            async with self._lock:
                age = time.monotonic() - self._fetched
                if (kid not in self._keys and age > self.min_refresh_s) or age > self.ttl_s:
                    try:
                        await self._refresh()
                    except httpx.HTTPError as exc:
                        if not self._keys:
                            raise Unauthorized("Identity provider keys are unavailable.") from exc
        if kid not in self._keys:
            raise Unauthorized("Token signed with an unknown key.")
        return self._keys[kid]


class OIDCVerifier:
    def __init__(self, settings: Settings) -> None:
        if not (settings.oidc_jwks_url and settings.oidc_issuer and settings.oidc_audience):
            raise ValueError("OIDC mode needs AL_OIDC_ISSUER, AL_OIDC_AUDIENCE and AL_OIDC_JWKS_URL")
        self.settings = settings
        self.jwks = JWKSCache(settings.oidc_jwks_url)

    async def verify(self, token: str) -> dict[str, Any]:
        try:
            header = jwt.get_unverified_header(token)
        except jwt.PyJWTError as exc:
            raise Unauthorized("Malformed token.") from exc
        alg = header.get("alg")
        if alg not in ("RS256", "ES256", "PS256"):
            raise Unauthorized("Unsupported token algorithm.")
        key = await self.jwks.get(str(header.get("kid", "")))
        try:
            claims: dict[str, Any] = jwt.decode(
                token,
                key.key,
                algorithms=[alg],
                audience=self.settings.oidc_audience,
                issuer=self.settings.oidc_issuer,
                options={"require": ["exp", "sub", "iss", "aud"]},
                leeway=30,
            )
        except jwt.PyJWTError as exc:
            raise Unauthorized("Invalid or expired token.") from exc
        return claims

    def tenant_of(self, claims: dict[str, Any]) -> uuid.UUID:
        """Tenant from ``AL_OIDC_TENANT_CLAIM`` (Keycloak user-attribute mapper; default ``tenant_id``),
        falling back to the v1 claim ``al_tenant``. A multivalued attribute (a list) uses its first value."""
        raw = claim_path(claims, self.settings.oidc_tenant_claim)
        if raw in (None, "", []):
            raw = claims.get("al_tenant")
        if isinstance(raw, list):
            raw = raw[0] if raw else None
        try:
            return uuid.UUID(str(raw))
        except (TypeError, ValueError) as exc:
            raise Forbidden("Token has no AgentLoom tenant.") from exc

    def roles_of(self, claims: dict[str, Any]) -> frozenset[str]:
        """Every AgentLoom role in the token (a builder may also be an approver)."""
        explicit = claims.get(self.settings.oidc_role_claim)
        found: set[str] = {explicit} if isinstance(explicit, str) else set()
        for path in (self.settings.oidc_roles_claim, f"resource_access.{self.settings.oidc_audience}.roles"):
            roles = claim_path(claims, path)
            if isinstance(roles, list):
                found.update(str(r) for r in roles)
        return frozenset(found & set(USER_ROLES))

    def role_of(self, claims: dict[str, Any]) -> str:
        """An explicit ``AL_OIDC_ROLE_CLAIM`` (v1 ``al_role``) wins; else the highest AgentLoom role found in
        ``AL_OIDC_ROLES_CLAIM`` (Keycloak ``realm_access.roles``) or the client roles
        ``resource_access.<audience>.roles``; else ``viewer``."""
        explicit = claims.get(self.settings.oidc_role_claim)
        if isinstance(explicit, str) and explicit in USER_ROLES:
            return explicit
        found: set[str] = set()
        for path in (self.settings.oidc_roles_claim, f"resource_access.{self.settings.oidc_audience}.roles"):
            roles = claim_path(claims, path)
            if isinstance(roles, list):
                found.update(str(r) for r in roles)
        return next((r for r in USER_ROLES if r in found), "viewer")

    async def principal(self, token: str) -> Principal:
        claims = await self.verify(token)
        s = self.settings
        tenant_id = self.tenant_of(claims)
        role = self.role_of(claims)
        roles = self.roles_of(claims) if not isinstance(claims.get(s.oidc_role_claim), str) else frozenset()
        external_id = f"{s.oidc_issuer}|{claims['sub']}"
        email = str(claims.get("email") or f"{claims['sub']}@unknown")
        try:
            async with tenant_session(tenant_id) as db:
                known = (await db.execute(text("SELECT 1 FROM tenants WHERE id = :t"), {"t": tenant_id})).first()
                if known is None:  # only provision users into tenants that exist
                    raise Forbidden("Unknown AgentLoom tenant.")
                user = (await db.execute(select(User).where(User.external_id == external_id))).scalar_one_or_none()
                if user is None:
                    user = User(tenant_id=tenant_id, external_id=external_id, email=email, role=role)
                    db.add(user)
                    await db.flush()
                elif user.role != role or user.email != email:
                    user.role, user.email = role, email
                user_id = user.id
        except IntegrityError as exc:  # the same IdP user already belongs to another tenant (RLS hides it)
            raise Forbidden("This sign-in belongs to another AgentLoom workspace; ask an admin to move it.") from exc
        return Principal(tenant_id=tenant_id, user_id=user_id, role=role, email=email, auth="oidc", roles=roles)


def claim_path(claims: dict[str, Any], path: str) -> Any:
    """Read a dotted claim path (``realm_access.roles``). A literal key with dots wins (Keycloak mappers
    can emit ``"tenant.id"``-style names)."""
    if path in claims:
        return claims[path]
    cur: Any = claims
    for part in path.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


class Authenticator:
    """Turns an ``Authorization`` header into a :class:`Principal` (raises 401/403)."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.oidc = OIDCVerifier(settings) if settings.auth_mode == "oidc" else None

    async def authenticate(self, authorization: str | None) -> Principal:
        if not authorization:
            raise Unauthorized("Missing Authorization header.", headers={"WWW-Authenticate": "Bearer"})
        scheme, _, cred = authorization.partition(" ")
        cred = cred.strip()
        if not hmac.compare_digest(scheme.lower(), "bearer") or not cred:
            raise Unauthorized("Use 'Authorization: Bearer <token>'.", headers={"WWW-Authenticate": "Bearer"})
        if cred.startswith(API_KEY_PREFIX):
            return await resolve_api_key(cred)
        if self.oidc is not None:
            return await self.oidc.principal(cred)
        return _verify_dev_token(self.settings, cred)
