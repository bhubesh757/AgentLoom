"""FastAPI dependencies: settings, principal (auth), redis, toolgate, LLM registry."""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Header, Request
from redis.asyncio import Redis

from agentloom.core.llm import LLMRegistry
from agentloom.core.logging import tenant_id_var
from agentloom.core.security import Authenticator, Principal
from agentloom.core.settings import Settings
from agentloom.core.toolgate_client import ToolgateClient


def get_app_settings(request: Request) -> Settings:
    settings: Settings = request.app.state.settings
    return settings


def get_redis(request: Request) -> Redis:
    redis: Redis = request.app.state.redis
    return redis


def get_toolgate(request: Request) -> ToolgateClient:
    client: ToolgateClient = request.app.state.toolgate
    return client


def get_llm(request: Request) -> LLMRegistry:
    llm: LLMRegistry = request.app.state.llm
    return llm


async def get_principal(request: Request, authorization: Annotated[str | None, Header()] = None) -> Principal:
    auth: Authenticator = request.app.state.authenticator
    principal = await auth.authenticate(authorization)
    tenant_id_var.set(str(principal.tenant_id))
    return principal


def require(capability: str):  # type: ignore[no-untyped-def]
    """Dependency factory: ``Depends(require("write"))`` returns the principal or raises 403."""

    async def _dep(principal: Annotated[Principal, Depends(get_principal)]) -> Principal:
        principal.require(capability)
        return principal

    return _dep


CurrentUser = Annotated[Principal, Depends(get_principal)]
Reader = Annotated[Principal, Depends(require("read"))]
Writer = Annotated[Principal, Depends(require("write"))]
Approver = Annotated[Principal, Depends(require("approve"))]
Admin = Annotated[Principal, Depends(require("admin"))]
AppSettings = Annotated[Settings, Depends(get_app_settings)]
RedisDep = Annotated[Redis, Depends(get_redis)]
ToolgateDep = Annotated[ToolgateClient, Depends(get_toolgate)]
LLMDep = Annotated[LLMRegistry, Depends(get_llm)]
