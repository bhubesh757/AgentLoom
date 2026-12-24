"""Dev token issuing (AL_AUTH_MODE=dev only) and the current principal."""

from __future__ import annotations

from fastapi import APIRouter
from sqlalchemy import text

from agentloom.api.deps import AppSettings, CurrentUser
from agentloom.core.db import system_session
from agentloom.core.errors import NotFound
from agentloom.core.schemas import DevTokenIn, DevTokenOut, MeOut
from agentloom.core.security import issue_dev_token

router = APIRouter(prefix="/v1", tags=["auth"])


@router.post("/auth/dev-token", response_model=DevTokenOut, summary="Issue a dev JWT (dev mode only)")
async def dev_token(body: DevTokenIn, settings: AppSettings) -> DevTokenOut:
    if settings.auth_mode != "dev" or settings.env in ("staging", "prod"):
        raise NotFound("Not found.")
    async with system_session() as db:
        row = (
            await db.execute(
                text("SELECT * FROM agentloom_dev_bootstrap(:t, :e, :r)"),
                {"t": body.tenant_name, "e": body.email, "r": body.role},
            )
        ).one()
    token, ttl = issue_dev_token(
        settings, tenant_id=row.tenant_id, user_id=row.user_id, role=row.role, email=body.email.lower()
    )
    return DevTokenOut(access_token=token, expires_in=ttl, tenant_id=row.tenant_id, user_id=row.user_id)


@router.get("/me", response_model=MeOut, summary="Who am I")
async def me(principal: CurrentUser) -> MeOut:
    return MeOut(
        tenant_id=principal.tenant_id,
        user_id=principal.user_id,
        role=principal.role,
        email=principal.email,
        auth=principal.auth,
    )
