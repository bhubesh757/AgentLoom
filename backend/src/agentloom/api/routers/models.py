"""Model providers and per-task routing: what the engine will call, and why."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from agentloom.api.deps import LLMDep, Reader
from agentloom.core.db import tenant_session
from agentloom.core.errors import NotFound
from agentloom.core.models import Agent
from agentloom.core.schemas import ModelsOut, ProviderHealthOut, RouteOut, RoutePreviewIn, RoutePreviewOut

router = APIRouter(prefix="/v1/models", tags=["models"])


@router.get("", response_model=ModelsOut, summary="Providers (with circuit-breaker state) and the task routing table")
async def list_models(_: Reader, llm: LLMDep) -> ModelsOut:
    return ModelsOut(
        providers=[ProviderHealthOut.model_validate(p) for p in llm.health()],
        routes=[RouteOut.model_validate(r) for r in llm.router.describe()],
    )


@router.post("/route", response_model=RoutePreviewOut, summary="Preview which model an agent would use for a task")
async def preview_route(body: RoutePreviewIn, principal: Reader, llm: LLMDep) -> RoutePreviewOut:
    spec: dict[str, Any]
    if body.agent_id is not None:
        async with tenant_session(principal.tenant_id) as db:
            a = await db.get(Agent, body.agent_id)
            if a is None or a.deleted_at is not None:
                raise NotFound(f"Agent {body.agent_id} not found.")
            spec = {
                "name": a.name,
                "role": a.role,
                "description": a.description,
                "tags": list(a.tags or []),
                "provider": a.provider,
                "model": a.model,
                "task_kind": a.task_kind,
                "model_routes": dict(a.model_routes or {}),
            }
    else:
        spec = body.model_dump(exclude={"agent_id", "task"}, by_alias=False)
    choice, task, source = llm.route(spec, body.task)
    return RoutePreviewOut(task=task, provider=choice.provider, model=choice.model, source=source)
