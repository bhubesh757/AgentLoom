"""Pydantic request/response schemas for the REST API.

JSON on the wire is camelCase to match the front end (``systemPrompt``, ``subAgents``,
``createdAt``); input also accepts snake_case. ORM models live in :mod:`agentloom.core.models`.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator
from pydantic.alias_generators import to_camel

NodeType = Literal[
    "trigger",
    "agent",
    "superAgent",
    "tool",
    "llm",
    "guardrail",
    "condition",
    "mcp",
    "transform",
    "humanApproval",
    "output",
]
UserRole = Literal["owner", "admin", "builder", "approver", "viewer"]
AgentRole = Literal["super", "sub", "solo"]
RunStatus = Literal[
    "queued",
    "running",
    "waiting_approval",
    "waiting_provider",
    "succeeded",
    "failed",
    "blocked",
    "cancelled",
    "timed_out",
    "budget_exceeded",
]
ApprovalStatus = Literal["pending", "approved", "rejected", "expired"]
TaskKind = Literal["chat", "plan", "code", "summarize", "extract", "classify", "route"]  # core/llm/routing.py


class APIModel(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel, populate_by_name=True, from_attributes=True, extra="forbid", serialize_by_alias=True
    )


class OutModel(APIModel):
    model_config = ConfigDict(
        alias_generator=to_camel, populate_by_name=True, from_attributes=True, extra="ignore", serialize_by_alias=True
    )


class Page[T](BaseModel):
    model_config = ConfigDict(serialize_by_alias=True, populate_by_name=True)
    items: list[T]
    next_cursor: str | None = Field(default=None, serialization_alias="nextCursor")


# ---------------------------------------------------------------- auth
class DevTokenIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tenant_name: str = Field(min_length=1, max_length=200)
    email: str = Field(pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$", max_length=320)
    role: UserRole = "owner"


class DevTokenOut(BaseModel):
    access_token: str
    token_type: Literal["bearer"] = "bearer"  # noqa: S105
    expires_in: int
    tenant_id: uuid.UUID
    user_id: uuid.UUID


class MeOut(OutModel):
    tenant_id: uuid.UUID
    user_id: uuid.UUID
    role: str
    email: str | None
    auth: str


class ApiKeyIn(APIModel):
    name: str = Field(min_length=1, max_length=200)


class ApiKeyOut(OutModel):
    id: uuid.UUID
    name: str
    prefix: str
    created_at: datetime
    revoked_at: datetime | None = None


class ApiKeyCreated(ApiKeyOut):
    key: str


# ---------------------------------------------------------------- agents
class AgentContext(APIModel):
    max_tokens: int = Field(default=8000, ge=256, le=1_000_000)
    strategy: Literal["full", "summarize", "sliding-window", "rag"] = "sliding-window"
    knowledge: list[str] = Field(default_factory=list, max_length=100)


class ModelRoute(APIModel):
    provider: str = Field(min_length=1, max_length=40)
    model: str = Field(min_length=1, max_length=120)


class _AgentFields(APIModel):
    name: str = Field(min_length=1, max_length=200)
    role: AgentRole = "solo"
    description: str = Field(default="", max_length=4000)
    provider: str = Field(default="mock", max_length=40)
    model: str = Field(default="mock-1", max_length=120)
    system_prompt: str = Field(default="", max_length=50_000)
    temperature: float = Field(default=0.2, ge=0, le=2)
    tools: list[str] = Field(default_factory=list, max_length=200)
    sub_agents: list[uuid.UUID] = Field(default_factory=list, max_length=50)
    guardrails: list[str] = Field(default_factory=list, max_length=50)
    memory: Literal["none", "conversation", "long-term"] = "none"
    context: AgentContext = Field(default_factory=AgentContext)
    output_schema: dict[str, Any] | None = None
    tags: list[str] = Field(default_factory=list, max_length=50)
    # Model routing: provider/model "auto" picks per task; model_routes overrides single tasks.
    task_kind: TaskKind | None = None
    model_routes: dict[TaskKind, ModelRoute] = Field(default_factory=dict)


class AgentIn(_AgentFields):
    pass


class AgentPatch(APIModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    role: AgentRole | None = None
    description: str | None = Field(default=None, max_length=4000)
    provider: str | None = Field(default=None, max_length=40)
    model: str | None = Field(default=None, max_length=120)
    system_prompt: str | None = Field(default=None, max_length=50_000)
    temperature: float | None = Field(default=None, ge=0, le=2)
    tools: list[str] | None = Field(default=None, max_length=200)
    sub_agents: list[uuid.UUID] | None = Field(default=None, max_length=50)
    guardrails: list[str] | None = Field(default=None, max_length=50)
    memory: Literal["none", "conversation", "long-term"] | None = None
    context: AgentContext | None = None
    output_schema: dict[str, Any] | None = None
    tags: list[str] | None = Field(default=None, max_length=50)
    task_kind: TaskKind | None = None
    model_routes: dict[TaskKind, ModelRoute] | None = None


class AgentOut(_AgentFields):
    model_config = ConfigDict(
        alias_generator=to_camel, populate_by_name=True, from_attributes=True, extra="ignore", serialize_by_alias=True
    )
    id: uuid.UUID
    version: int
    created_at: datetime
    updated_at: datetime


class AgentGenerateIn(APIModel):
    description: str = Field(min_length=3, max_length=4000)
    role: Literal["solo", "super"] = "solo"
    provider: str | None = None
    model: str | None = None


class AgentDraft(_AgentFields):
    """An LLM-drafted agent; validated but not saved."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore", serialize_by_alias=True)


# ---------------------------------------------------------------- flows
class Position(BaseModel):
    x: float = 0
    y: float = 0


class FlowNodeData(APIModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="allow", serialize_by_alias=True)
    label: str = Field(default="", max_length=300)
    ref_id: str | None = None
    config: dict[str, Any] | None = None


class FlowNode(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: str = Field(min_length=1, max_length=200)
    type: NodeType
    position: Position = Field(default_factory=Position)
    data: FlowNodeData = Field(default_factory=FlowNodeData)


class FlowEdge(BaseModel):
    model_config = ConfigDict(extra="allow", populate_by_name=True, serialize_by_alias=True)
    id: str = Field(min_length=1, max_length=200)
    source: str
    target: str
    label: str | None = None
    source_handle: str | None = Field(default=None, alias="sourceHandle")


class FlowDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid")
    nodes: list[FlowNode] = Field(default_factory=list, max_length=500)
    edges: list[FlowEdge] = Field(default_factory=list, max_length=2000)


class FlowIn(APIModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=4000)
    nodes: list[FlowNode] = Field(default_factory=list, max_length=500)
    edges: list[FlowEdge] = Field(default_factory=list, max_length=2000)


class FlowPatch(APIModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=4000)
    nodes: list[FlowNode] | None = Field(default=None, max_length=500)
    edges: list[FlowEdge] | None = Field(default=None, max_length=2000)


class FlowOut(OutModel):
    id: uuid.UUID
    name: str
    description: str
    nodes: list[FlowNode]
    edges: list[FlowEdge]
    status: Literal["draft", "published"]
    version: int
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------- runs
class RunIn(APIModel):
    flow_id: uuid.UUID | None = None
    agent_id: uuid.UUID | None = None
    input: dict[str, Any] = Field(default_factory=dict)

    @field_validator("input")
    @classmethod
    def _input_size(cls, v: dict[str, Any]) -> dict[str, Any]:
        import json

        if len(json.dumps(v, default=str)) > 256_000:
            raise ValueError("input must be at most 256 kB of JSON")
        return v


class RunAccepted(OutModel):
    id: uuid.UUID
    status: RunStatus


class RunOut(OutModel):
    id: uuid.UUID
    flow_id: uuid.UUID | None
    agent_id: uuid.UUID | None
    flow_version: int | None
    status: RunStatus
    input: dict[str, Any]
    output: Any | None
    error: str | None
    tokens_in: int
    tokens_out: int
    cost_usd: Decimal
    created_by: uuid.UUID | None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class RunStepOut(OutModel):
    id: uuid.UUID
    seq: int
    node_id: str
    node_type: str
    label: str
    status: str
    input: Any | None
    output: Any | None
    note: str | None
    latency_ms: int
    started_at: datetime
    finished_at: datetime | None


# ---------------------------------------------------------------- approvals
class ApprovalOut(OutModel):
    id: uuid.UUID
    run_id: uuid.UUID
    node_id: str
    tool_id: str | None
    args: dict[str, Any]
    risk: str
    message: str
    status: ApprovalStatus
    decided_by: uuid.UUID | None
    decided_at: datetime | None
    reason: str | None
    expires_at: datetime
    created_at: datetime


class DecisionIn(APIModel):
    decision: Literal["approve", "reject"]
    reason: str | None = Field(default=None, max_length=2000)


# ---------------------------------------------------------------- tools
class ToolOut(OutModel):
    id: str
    name: str
    description: str
    category: str
    risk: str
    mode: str
    input_schema: dict[str, Any]


# ---------------------------------------------------------------- models (routing)
class ProviderHealthOut(OutModel):
    provider: str
    default_model: str
    breaker: str
    failures: int
    is_default: bool
    is_fallback: bool


class RouteOut(OutModel):
    task: str
    provider: str
    model: str
    help: str


class ModelsOut(OutModel):
    providers: list[ProviderHealthOut]
    routes: list[RouteOut]


class RoutePreviewIn(APIModel):
    agent_id: uuid.UUID | None = None
    provider: str | None = Field(default=None, max_length=40)
    model: str | None = Field(default=None, max_length=120)
    task_kind: TaskKind | None = None
    name: str = Field(default="", max_length=200)
    description: str = Field(default="", max_length=4000)
    tags: list[str] = Field(default_factory=list, max_length=50)
    task: TaskKind | None = None


class RoutePreviewOut(OutModel):
    task: str
    provider: str
    model: str
    source: str


# ---------------------------------------------------------------- MCP servers
McpTransport = Literal["streamable_http", "sse"]
AUTH_ENV_RE = r"^AL_MCP_TOKEN_[A-Z0-9_]{1,80}$"  # same rule as engine/mcp_client.py


class McpServerIn(APIModel):
    name: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9_-]*$")
    url: str = Field(min_length=8, max_length=500, pattern=r"^https?://")
    transport: McpTransport = "streamable_http"
    connector: str | None = Field(default=None, max_length=40)
    auth_env: str | None = Field(default=None, pattern=AUTH_ENV_RE)
    enabled: bool = True
    tool_allowlist: list[str] = Field(default_factory=list, max_length=200)


class McpServerPatch(APIModel):
    url: str | None = Field(default=None, min_length=8, max_length=500, pattern=r"^https?://")
    transport: McpTransport | None = None
    connector: str | None = Field(default=None, max_length=40)
    auth_env: str | None = Field(default=None, pattern=AUTH_ENV_RE)
    enabled: bool | None = None
    tool_allowlist: list[str] | None = Field(default=None, max_length=200)


class McpServerOut(OutModel):
    id: uuid.UUID
    name: str
    url: str
    transport: str
    connector: str | None
    auth_env: str | None
    enabled: bool
    tool_allowlist: list[str]
    tools: list[dict[str, Any]]
    status: str
    last_error: str | None
    last_checked_at: datetime | None
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------- operations log
EventLevel = Literal["debug", "info", "warn", "error"]


class RunEventOut(OutModel):
    id: int
    run_id: uuid.UUID | None
    at: datetime
    level: str
    kind: str
    source: str
    message: str
    data: dict[str, Any]
