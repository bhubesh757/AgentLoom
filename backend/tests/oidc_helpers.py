"""A throwaway RSA key pair + JWKS for OIDC tests (generated per run, never stored)."""

from __future__ import annotations

import json
import time
import uuid
from typing import Any

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

ISSUER, AUDIENCE, JWKS_URL = "https://idp.test", "agentloom", "https://idp.test/.well-known/jwks.json"
_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
KID = "test-kid-1"


def jwks() -> dict[str, Any]:
    pub = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(_KEY.public_key()))
    return {"keys": [{**pub, "kid": KID, "use": "sig", "alg": "RS256"}]}


def token(
    *, tenant: str | uuid.UUID, role: str = "builder", sub: str = "user-1", kid: str = KID, **overrides: Any
) -> str:
    now = int(time.time())
    claims = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": sub,
        "exp": now + 300,
        "iat": now,
        "email": f"{sub}@corp.test",
        "al_tenant": str(tenant),
        "al_role": role,
        **overrides,
    }
    return jwt.encode(claims, _KEY, algorithm="RS256", headers={"kid": kid})
