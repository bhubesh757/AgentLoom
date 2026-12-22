"""Agents CRUD (soft delete, optimistic version bump) and chat-created agent drafts."""

from __future__ import annotations

import json
import logging
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Query, Request, Response
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from agentloom.api.deps import LLMDep, Reader, ToolgateDep, Writer
from agentloom.api.pagination import DEFAULT_LIMIT, MAX_LIMIT, page_of, paginate
from agentloom.core import audit
from agentloom.core.db import tenant_session
from agentloom.core.errors import NotFound, ServiceUnavailable, UpstreamError, ValidationFailed
from agentloom.core.llm import AGENTSPEC_MARKER, ChatMessage, LLMError, LLMRequest
from agentloom.core.llm.registry import DEFAULT_MODELS
from agentloom.core.models import Agent
from agentloom.core.schemas import AgentDraft, AgentGenerateIn, AgentIn, AgentOut, AgentPatch, Page
from agentloom.core.toolgate_client import ToolgateUnavailable

router = APIRouter(prefix="/v1/agents", tags=["agents"])
log = logging.getLogger("agentloom.agents")


def _to_out(a: Agent) -> AgentOut:
    return AgentOut.model_validate(a)


async def _get_live(db: AsyncSession, agent_id: uuid.UUID, *, lock: bool = False) -> Agent:
    stmt = select(Agent).where(Agent.id == agent_id, Agent.deleted_at.is_(None))
    if lock:
        stmt = stmt.with_for_update()
    agent = (await db.execute(stmt)).scalar_one_or_none()
    if agent is None:
        raise NotFound(f"Agent {agent_id} not found.")
    return agent


async def _check_sub_agents(
    db: AsyncSession, role: str, sub_agents: list[uuid.UUID], self_id: uuid.UUID | None
) -> None:
    if sub_agents and role != "super":
        raise ValidationFailed("Only agents with role 'super' can have subAgents.")
    if self_id is not None and self_id in sub_agents:
        raise ValidationFailed("An agent cannot be its own sub agent.")
    if sub_agents:
        found = set(
            (await db.execute(select(Agent.id).where(Agent.id.in_(sub_agents), Agent.deleted_at.is_(None)))).scalars()
        )
        missing = [str(s) for s in sub_agents if s not in found]
        if missing:
            raise ValidationFailed("Unknown sub agents.", extra={"missing": missing})


def _columns(data: dict[str, Any]) -> dict[str, Any]:
    if "model_routes" in data and data["model_routes"] is None:
        data["model_routes"] = {}
    if "sub_agents" in data:
        data["sub_agents"] = [str(s) for s in data["sub_agents"]]
    if "context" in data and data["context"] is not None:
        data["context"] = {
            "maxTokens": data["context"]["max_tokens"],
            "strategy": data["context"]["strategy"],
            "knowledge": data["context"]["knowledge"],
        }
    return data


@router.get("", response_model=Page[AgentOut], summary="List agents")
async def list_agents(
    principal: Reader,
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    cursor: str | None = None,
) -> Page[AgentOut]:
    async with tenant_session(principal.tenant_id) as db:
        stmt = paginate(select(Agent).where(Agent.deleted_at.is_(None)), Agent, cursor, limit)
        rows, nxt = page_of(list((await db.execute(stmt)).scalars()), limit)
        return Page[AgentOut](items=[_to_out(a) for a in rows], next_cursor=nxt)


@router.post("", status_code=201, response_model=AgentOut, summary="Create an agent")
async def create_agent(body: AgentIn, principal: Writer) -> AgentOut:
    async with tenant_session(principal.tenant_id) as db:
        await _check_sub_agents(db, body.role, body.sub_agents, None)
        agent = Agent(tenant_id=principal.tenant_id, **_columns(body.model_dump(by_alias=False)))
        db.add(agent)
        await db.flush()
        await db.refresh(agent)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="agent.create",
            target_type="agent",
            target_id=agent.id,
            data={"name": agent.name},
        )
        return _to_out(agent)


@router.get("/{agent_id}", response_model=AgentOut, summary="Get an agent")
async def get_agent(agent_id: uuid.UUID, principal: Reader) -> AgentOut:
    async with tenant_session(principal.tenant_id) as db:
        return _to_out(await _get_live(db, agent_id))


@router.patch("/{agent_id}", response_model=AgentOut, summary="Update an agent (version + 1)")
async def patch_agent(agent_id: uuid.UUID, body: AgentPatch, principal: Writer) -> AgentOut:
    changes = body.model_dump(exclude_unset=True, by_alias=False)
    async with tenant_session(principal.tenant_id) as db:
        agent = await _get_live(db, agent_id, lock=True)
        role = changes.get("role") or agent.role
        subs = changes["sub_agents"] if "sub_agents" in changes else [uuid.UUID(s) for s in agent.sub_agents]
        await _check_sub_agents(db, role, subs or [], agent.id)
        for key, val in _columns(changes).items():
            setattr(agent, key, val)
        if changes:
            agent.version += 1
            agent.updated_at = datetime.now(UTC)
            await audit.record(
                db,
                tenant_id=principal.tenant_id,
                actor=principal.actor,
                action="agent.update",
                target_type="agent",
                target_id=agent.id,
                data={"fields": sorted(changes)},
            )
        await db.flush()
        return _to_out(agent)


@router.delete("/{agent_id}", status_code=204, summary="Soft-delete an agent")
async def delete_agent(agent_id: uuid.UUID, principal: Writer) -> Response:
    async with tenant_session(principal.tenant_id) as db:
        agent = await _get_live(db, agent_id, lock=True)
        agent.deleted_at = datetime.now(UTC)
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="agent.delete",
            target_type="agent",
            target_id=agent.id,
        )
    return Response(status_code=204)


GENERATE_SYSTEM = """{marker}
You design AI agents for the AgentLoom platform. role: {role}
Reply with ONE JSON object with keys: name, role, description, provider, model, systemPrompt, temperature (0-2),
tools (ids from the catalog below only), subAgents ([]), guardrails, memory (none|conversation|long-term),
context {{maxTokens, strategy (full|summarize|sliding-window|rag), knowledge: []}}, tags.
Available tools:
{catalog}"""


@router.post("/generate", response_model=AgentDraft, summary="Draft an agent from a description (not saved)")
async def generate_agent(
    body: AgentGenerateIn, request: Request, _: Writer, llm: LLMDep, toolgate: ToolgateDep
) -> AgentDraft:
    try:
        tools = await request.app.state.tool_cache.get(toolgate)
    except ToolgateUnavailable:
        tools = []  # still useful without tools; the caller can add them later
    known = {t.id for t in tools}
    catalog = "\n".join(f"- {t.id}: {t.description[:160]}" for t in tools[:150]) or "- (none available)"
    provider = body.provider or llm.default
    req = LLMRequest(
        provider=provider,
        model=body.model or DEFAULT_MODELS.get(provider, "mock-1"),
        messages=[
            ChatMessage(
                role="system", content=GENERATE_SYSTEM.format(marker=AGENTSPEC_MARKER, role=body.role, catalog=catalog)
            ),
            ChatMessage(role="user", content=body.description),
        ],
        temperature=0.2,
        max_tokens=1500,
        json=True,
    )
    last_error = "no reply"
    for _attempt in range(2):
        try:
            resp = await llm.complete(req)
        except LLMError as exc:
            raise ServiceUnavailable("No language model is available to draft the agent.") from exc
        try:
            data = json.loads(resp.text)
            draft = AgentDraft.model_validate({**data, "role": body.role, "subAgents": []})
        except (ValueError, ValidationError) as exc:
            last_error = str(exc)[:300]
            log.warning("agent draft rejected", extra={"provider": resp.provider, "error": last_error})
            continue
        draft.tools = [t for t in draft.tools if t in known]
        return draft
    raise UpstreamError("The model did not return a valid agent.", extra={"error": last_error})
