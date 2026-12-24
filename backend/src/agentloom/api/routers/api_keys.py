"""API keys: created once (plaintext shown once), stored as sha256, revoked by DELETE."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Response
from sqlalchemy import select

from agentloom.api.deps import Reader, Writer
from agentloom.core import audit
from agentloom.core.db import tenant_session
from agentloom.core.errors import Forbidden, NotFound
from agentloom.core.models import ApiKey
from agentloom.core.schemas import ApiKeyCreated, ApiKeyIn, ApiKeyOut
from agentloom.core.security import SUPER_ROLES, new_api_key

router = APIRouter(prefix="/v1/api-keys", tags=["api-keys"])


@router.get("", response_model=list[ApiKeyOut], summary="List API keys (no secrets)")
async def list_keys(principal: Reader) -> list[ApiKeyOut]:
    async with tenant_session(principal.tenant_id) as db:
        rows = (await db.execute(select(ApiKey).order_by(ApiKey.created_at.desc()).limit(200))).scalars().all()
        return [ApiKeyOut.model_validate(r) for r in rows]


@router.post("", status_code=201, response_model=ApiKeyCreated, summary="Create an API key (shown once)")
async def create_key(body: ApiKeyIn, principal: Writer) -> ApiKeyCreated:
    raw, prefix, digest = new_api_key()
    async with tenant_session(principal.tenant_id) as db:
        key = ApiKey(
            tenant_id=principal.tenant_id, name=body.name, prefix=prefix, key_hash=digest, created_by=principal.user_id
        )
        db.add(key)
        await db.flush()
        await db.refresh(key)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="api_key.create",
            target_type="api_key",
            target_id=key.id,
            data={"name": body.name, "prefix": prefix},
        )
        out = ApiKeyCreated.model_validate({**ApiKeyOut.model_validate(key).model_dump(), "key": raw})
    return out


@router.delete("/{key_id}", status_code=204, summary="Revoke an API key")
async def revoke_key(key_id: uuid.UUID, principal: Writer) -> Response:
    async with tenant_session(principal.tenant_id) as db:
        key = await db.get(ApiKey, key_id, with_for_update=True)
        if key is None:
            raise NotFound("API key not found.")
        if key.created_by != principal.user_id and principal.role not in SUPER_ROLES:
            raise Forbidden("Only the creator or an admin can revoke this key.")
        if key.revoked_at is None:
            key.revoked_at = datetime.now(UTC)
            await audit.record(
                db,
                tenant_id=principal.tenant_id,
                actor=principal.actor,
                action="api_key.revoke",
                target_type="api_key",
                target_id=key.id,
            )
    return Response(status_code=204)
