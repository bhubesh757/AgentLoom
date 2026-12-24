"""External MCP servers (connectors) a tenant registers for ``mcp`` flow nodes.

Hosts must be on ``AL_MCP_ALLOWLIST``. Tokens are never stored: ``authEnv`` names an
``AL_MCP_TOKEN_*`` secret mounted on the worker (and on the API, for the check endpoint).
``POST /{id}/check`` runs ``tools/list`` and caches the answer on the row.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Request, Response
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from agentloom.api.deps import Admin, AppSettings, Reader, Writer
from agentloom.core import audit
from agentloom.core.db import tenant_session
from agentloom.core.errors import Conflict, NotFound, ValidationFailed
from agentloom.core.models import McpServer
from agentloom.core.schemas import McpServerIn, McpServerOut, McpServerPatch
from agentloom.engine.mcp_client import token_from_env

router = APIRouter(prefix="/v1/mcp-servers", tags=["mcp-servers"])


def _check_host(url: str, allowlist: list[str]) -> None:
    host = (urlparse(url).hostname or "").lower()
    if host not in {h.lower() for h in allowlist}:
        raise ValidationFailed(f"MCP host '{host}' is not on the allowlist (AL_MCP_ALLOWLIST).", extra={"host": host})


async def _get(db: AsyncSession, server_id: uuid.UUID, *, lock: bool = False) -> McpServer:
    row = await db.get(McpServer, server_id, with_for_update=lock)
    if row is None:
        raise NotFound("MCP server not found.")
    return row


@router.get("", response_model=list[McpServerOut], summary="List registered MCP servers")
async def list_servers(principal: Reader) -> list[McpServerOut]:
    async with tenant_session(principal.tenant_id) as db:
        rows = (await db.execute(select(McpServer).order_by(McpServer.name).limit(200))).scalars().all()
        return [McpServerOut.model_validate(r) for r in rows]


@router.get("/{server_id}", response_model=McpServerOut, summary="Get an MCP server")
async def get_server(server_id: uuid.UUID, principal: Reader) -> McpServerOut:
    async with tenant_session(principal.tenant_id) as db:
        return McpServerOut.model_validate(await _get(db, server_id))


@router.post("", status_code=201, response_model=McpServerOut, summary="Register an MCP server")
async def create_server(body: McpServerIn, principal: Admin, settings: AppSettings) -> McpServerOut:
    _check_host(body.url, settings.mcp_allowlist)
    try:
        async with tenant_session(principal.tenant_id) as db:
            row = McpServer(tenant_id=principal.tenant_id, **body.model_dump(by_alias=False))
            db.add(row)
            await db.flush()
            await db.refresh(row)
            await audit.record(
                db,
                tenant_id=principal.tenant_id,
                actor=principal.actor,
                action="mcp_server.create",
                target_type="mcp_server",
                target_id=row.id,
                data={"name": body.name, "url": body.url},
            )
            out = McpServerOut.model_validate(row)
    except IntegrityError as exc:
        raise Conflict(f"An MCP server named '{body.name}' already exists.") from exc
    return out


@router.patch("/{server_id}", response_model=McpServerOut, summary="Update an MCP server")
async def patch_server(
    server_id: uuid.UUID, body: McpServerPatch, principal: Admin, settings: AppSettings
) -> McpServerOut:
    changes = body.model_dump(exclude_unset=True, by_alias=False)
    if changes.get("url"):
        _check_host(changes["url"], settings.mcp_allowlist)
    for key in ("transport", "enabled", "tool_allowlist", "url"):
        if key in changes and changes[key] is None:
            del changes[key]  # not nullable
    async with tenant_session(principal.tenant_id) as db:
        row = await _get(db, server_id, lock=True)
        for key, val in changes.items():
            setattr(row, key, val)
        if changes:
            if "url" in changes or "auth_env" in changes:
                row.status, row.tools, row.last_error = "unknown", [], None
            row.updated_at = datetime.now(UTC)
            await audit.record(
                db,
                tenant_id=principal.tenant_id,
                actor=principal.actor,
                action="mcp_server.update",
                target_type="mcp_server",
                target_id=row.id,
                data={"fields": sorted(changes)},
            )
        await db.flush()
        await db.refresh(row)
        return McpServerOut.model_validate(row)


@router.delete("/{server_id}", status_code=204, summary="Remove an MCP server")
async def delete_server(server_id: uuid.UUID, principal: Admin) -> Response:
    async with tenant_session(principal.tenant_id) as db:
        row = await _get(db, server_id, lock=True)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="mcp_server.delete",
            target_type="mcp_server",
            target_id=row.id,
            data={"name": row.name},
        )
        await db.delete(row)
    return Response(status_code=204)


@router.post("/{server_id}/check", response_model=McpServerOut, summary="Connect, list tools and store the result")
async def check_server(
    server_id: uuid.UUID, request: Request, principal: Writer, settings: AppSettings
) -> McpServerOut:
    async with tenant_session(principal.tenant_id) as db:
        row = await _get(db, server_id)
        url, auth_env = row.url, row.auth_env
    _check_host(url, settings.mcp_allowlist)  # the allowlist may have shrunk since registration
    tools: list[dict[str, Any]] = []
    error: str | None = None
    try:
        tools = await request.app.state.mcp_list(url, settings.mcp_timeout_s, token=token_from_env(auth_env))
    except Exception as exc:  # unreachable, bad token, not an MCP server: store it, the call itself succeeded
        error = f"{type(exc).__name__}: {exc}"[:1000]
    async with tenant_session(principal.tenant_id) as db:
        row = await _get(db, server_id, lock=True)
        row.status = "error" if error else "ok"
        row.last_error = error
        if error is None:
            row.tools = tools
        row.last_checked_at = datetime.now(UTC)
        await db.flush()
        await db.refresh(row)
        return McpServerOut.model_validate(row)
