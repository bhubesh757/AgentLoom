"""SQLAlchemy 2.x ORM for every table in CONTRACTS section 4.

Notes for other teammates:

* All tenant tables have RLS. Only touch them inside :func:`agentloom.core.db.tenant_session`.
* Enum-like columns are ``text`` + CHECK constraints (migration-friendly); the allowed values are
  exported as tuples (``RUN_STATUSES`` etc.).
* The schema itself is created by the Alembic migration ``0001`` (it adds RLS, grants and
  SECURITY DEFINER helpers that ``metadata.create_all`` cannot express). Keep both in sync.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    ARRAY,
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    Double,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    MetaData,
    Numeric,
    PrimaryKeyConstraint,
    String,
    Table,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

NAMING = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}

USER_ROLES = ("owner", "admin", "builder", "approver", "viewer")
AGENT_ROLES = ("super", "sub", "solo")
FLOW_STATUSES = ("draft", "published")
RUN_STATUSES = (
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
)
RUN_TERMINAL = ("succeeded", "failed", "blocked", "cancelled", "timed_out", "budget_exceeded")
RUN_LANES = ("fast", "flow", "batch")
TOOL_CALL_STATUSES = ("started", "ok", "error")
STEP_STATUSES = ("ok", "error", "blocked", "skipped", "waiting")
APPROVAL_STATUSES = ("pending", "approved", "rejected", "expired")
TENANT_TABLES = (
    "users",
    "api_keys",
    "agents",
    "flows",
    "runs",
    "run_steps",
    "approvals",
    "outbox",
    "audit_log",
    "knowledge_chunks",
    "webhook_triggers",
    "tool_calls",
    "mcp_servers",
    "run_events",
)
TASK_KINDS = ("chat", "plan", "code", "summarize", "extract", "classify", "route")
MCP_TRANSPORTS = ("streamable_http", "sse")
MCP_STATUSES = ("unknown", "ok", "error")
EVENT_LEVELS = ("debug", "info", "warn", "error")


def _in(col: str, values: tuple[str, ...]) -> str:
    return f"{col} IN (" + ", ".join(f"'{v}'" for v in values) + ")"


class Base(DeclarativeBase):
    metadata = MetaData(naming_convention=NAMING)
    type_annotation_map = {dict[str, Any]: JSONB, list[Any]: JSONB}


def _uuid_pk() -> Mapped[uuid.UUID]:
    return mapped_column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))


def _tenant_fk() -> Mapped[uuid.UUID]:
    return mapped_column(UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False)


def _created() -> Mapped[datetime]:
    return mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())


class Tenant(Base):
    __tablename__ = "tenants"
    id: Mapped[uuid.UUID] = _uuid_pk()
    name: Mapped[str] = mapped_column(String(200), nullable=False, unique=True)
    plan: Mapped[str] = mapped_column(String(50), nullable=False, server_default="free")
    created_at: Mapped[datetime] = _created()


class User(Base):
    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint(_in("role", USER_ROLES), name="role"),
        UniqueConstraint("tenant_id", "email", name="uq_users_tenant_email"),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    external_id: Mapped[str] = mapped_column(String(300), nullable=False, unique=True)
    email: Mapped[str] = mapped_column(String(320), nullable=False)
    role: Mapped[str] = mapped_column(String(20), nullable=False, server_default="viewer")
    created_at: Mapped[datetime] = _created()


class ApiKey(Base):
    __tablename__ = "api_keys"
    __table_args__ = (Index("ix_api_keys_tenant", "tenant_id"),)
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    prefix: Mapped[str] = mapped_column(String(16), nullable=False)
    key_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    created_by: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"), nullable=False)
    created_at: Mapped[datetime] = _created()
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Agent(Base):
    __tablename__ = "agents"
    __table_args__ = (
        CheckConstraint(_in("role", AGENT_ROLES), name="role"),
        CheckConstraint("temperature >= 0 AND temperature <= 2", name="temperature"),
        CheckConstraint("task_kind IS NULL OR " + _in("task_kind", TASK_KINDS), name="task_kind"),
        Index(
            "ix_agents_tenant_created",
            "tenant_id",
            text("created_at DESC"),
            text("id DESC"),
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    role: Mapped[str] = mapped_column(String(10), nullable=False, server_default="solo")
    description: Mapped[str] = mapped_column(Text, nullable=False, server_default="")
    provider: Mapped[str] = mapped_column(String(40), nullable=False, server_default="mock")
    model: Mapped[str] = mapped_column(String(120), nullable=False, server_default="mock-1")
    system_prompt: Mapped[str] = mapped_column(Text, nullable=False, server_default="")
    temperature: Mapped[float] = mapped_column(Double, nullable=False, server_default="0.2")
    tools: Mapped[list[Any]] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    sub_agents: Mapped[list[Any]] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    guardrails: Mapped[list[Any]] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    memory: Mapped[str] = mapped_column(String(20), nullable=False, server_default="none")
    context: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    output_schema: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    tags: Mapped[list[Any]] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    # Model routing (migration 0003): what this agent does, and per-task model overrides.
    task_kind: Mapped[str | None] = mapped_column(String(20))
    model_routes: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = _created()
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Flow(Base):
    __tablename__ = "flows"
    __table_args__ = (
        CheckConstraint(_in("status", FLOW_STATUSES), name="status"),
        Index(
            "ix_flows_tenant_created",
            "tenant_id",
            text("created_at DESC"),
            text("id DESC"),
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, server_default="")
    definition: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, server_default=text("""'{"nodes": [], "edges": []}'::jsonb""")
    )
    status: Mapped[str] = mapped_column(String(12), nullable=False, server_default="draft")
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = _created()
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Run(Base):
    __tablename__ = "runs"
    __table_args__ = (
        CheckConstraint(_in("status", RUN_STATUSES), name="status"),
        CheckConstraint("(flow_id IS NULL) <> (agent_id IS NULL)", name="target"),
        UniqueConstraint("tenant_id", "idempotency_key", name="uq_runs_tenant_idempotency_key"),
        Index("ix_runs_tenant_created", "tenant_id", text("created_at DESC"), text("id DESC")),
        Index("ix_runs_tenant_status_created", "tenant_id", "status", text("created_at DESC")),
        Index("ix_runs_flow", "flow_id", postgresql_where=text("flow_id IS NOT NULL")),
        Index("ix_runs_agent", "agent_id", postgresql_where=text("agent_id IS NOT NULL")),
        Index("ix_runs_provider_retry", "next_attempt_at", postgresql_where=text("status = 'waiting_provider'")),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    flow_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("flows.id"))
    agent_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("agents.id"))
    flow_version: Mapped[int | None] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20), nullable=False, server_default="queued")
    input: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    output: Mapped[Any | None] = mapped_column(JSONB)
    error: Mapped[str | None] = mapped_column(Text)
    tokens_in: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    tokens_out: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    cost_usd: Mapped[Decimal] = mapped_column(Numeric(12, 6), nullable=False, server_default="0")
    idempotency_key: Mapped[str | None] = mapped_column(String(200))
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    created_at: Mapped[datetime] = _created()
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # --- engine columns (migration 0002)
    lane: Mapped[str] = mapped_column(String(10), nullable=False, server_default="flow")
    definition: Mapped[dict[str, Any] | None] = mapped_column(JSONB)  # flow snapshot taken at first claim
    lease_owner: Mapped[str | None] = mapped_column(String(200))
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    provider_attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    active_ms: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="0")


class RunStep(Base):
    __tablename__ = "run_steps"
    __table_args__ = (
        CheckConstraint(_in("status", STEP_STATUSES), name="status"),
        UniqueConstraint("run_id", "seq", name="uq_run_steps_run_seq"),
        Index("ix_run_steps_tenant", "tenant_id"),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    run_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("runs.id", ondelete="CASCADE"), nullable=False
    )
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    node_id: Mapped[str] = mapped_column(String(200), nullable=False)
    node_type: Mapped[str] = mapped_column(String(40), nullable=False)
    label: Mapped[str] = mapped_column(String(300), nullable=False, server_default="")
    status: Mapped[str] = mapped_column(String(10), nullable=False)
    input: Mapped[Any | None] = mapped_column(JSONB)
    output: Mapped[Any | None] = mapped_column(JSONB)
    note: Mapped[str | None] = mapped_column(Text)
    latency_ms: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    started_at: Mapped[datetime] = _created()
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Approval(Base):
    __tablename__ = "approvals"
    __table_args__ = (
        CheckConstraint(_in("status", APPROVAL_STATUSES), name="status"),
        Index("ix_approvals_tenant_status_created", "tenant_id", "status", text("created_at DESC")),
        Index("ix_approvals_pending_expiry", "expires_at", postgresql_where=text("status = 'pending'")),
        Index("ix_approvals_run", "run_id"),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    run_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("runs.id", ondelete="CASCADE"), nullable=False
    )
    node_id: Mapped[str] = mapped_column(String(200), nullable=False)
    tool_id: Mapped[str | None] = mapped_column(String(200))
    args: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    risk: Mapped[str] = mapped_column(String(10), nullable=False, server_default="high")
    message: Mapped[str] = mapped_column(Text, nullable=False, server_default="")
    status: Mapped[str] = mapped_column(String(10), nullable=False, server_default="pending")
    decided_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reason: Mapped[str | None] = mapped_column(Text)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    created_at: Mapped[datetime] = _created()


class Outbox(Base):
    __tablename__ = "outbox"
    __table_args__ = (Index("ix_outbox_unpublished", "id", postgresql_where=text("published_at IS NULL")),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    topic: Mapped[str] = mapped_column(String(100), nullable=False)
    key: Mapped[str] = mapped_column(String(200), nullable=False)
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    created_at: Mapped[datetime] = _created()
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")


class AuditLog(Base):
    __tablename__ = "audit_log"
    __table_args__ = (Index("ix_audit_log_tenant_at", "tenant_id", text("at DESC")),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    actor: Mapped[str] = mapped_column(String(300), nullable=False)
    action: Mapped[str] = mapped_column(String(100), nullable=False)
    target_type: Mapped[str] = mapped_column(String(50), nullable=False)
    target_id: Mapped[str | None] = mapped_column(String(200))
    data: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())


class KnowledgeChunk(Base):
    """``embedding`` is ``vector(1536)`` when pgvector exists, else ``double precision[]``.

    The ORM maps the array form; with pgvector use raw SQL (``embedding <=> :q``) for search.
    """

    __tablename__ = "knowledge_chunks"
    __table_args__ = (Index("ix_knowledge_chunks_tenant_source", "tenant_id", "source"),)
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    source: Mapped[str] = mapped_column(String(500), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    embedding: Mapped[list[float] | None] = mapped_column(ARRAY(Double))
    created_at: Mapped[datetime] = _created()


class WebhookTrigger(Base):
    """Inbound webhook for a flow (``POST /hooks/{id}`` on the Rust ingress). ``secret`` is the HMAC key.

    The secret is stored as-is (it must be readable to verify signatures) and protected by RLS; only the
    SECURITY DEFINER ``agentloom_trigger_lookup`` reads it across tenants, for the internal endpoint.
    """

    __tablename__ = "webhook_triggers"
    __table_args__ = (
        CheckConstraint("dedupe_window_s >= 0 AND dedupe_window_s <= 86400", name="dedupe_window"),
        Index("ix_webhook_triggers_tenant", "tenant_id"),
        Index("ix_webhook_triggers_flow", "flow_id"),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    flow_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("flows.id", ondelete="CASCADE"), nullable=False
    )
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    secret: Mapped[str] = mapped_column(String(200), nullable=False)
    dedupe_window_s: Mapped[int] = mapped_column(Integer, nullable=False, server_default="900")
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    created_at: Mapped[datetime] = _created()


class ToolCall(Base):
    """Ledger of side-effecting tool calls: one row per idempotency key ``<run_id>:<node key>``.

    Written ``started`` (own transaction) before toolgate is called and ``ok``/``error`` after, so a
    crashed and redelivered run reuses the recorded result instead of calling the tool again.
    """

    __tablename__ = "tool_calls"
    __table_args__ = (
        CheckConstraint(_in("status", TOOL_CALL_STATUSES), name="status"),
        UniqueConstraint("idempotency_key", name="uq_tool_calls_idempotency_key"),
        Index("ix_tool_calls_run", "run_id"),
        Index("ix_tool_calls_tenant", "tenant_id"),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    run_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("runs.id", ondelete="CASCADE"), nullable=False
    )
    node_key: Mapped[str] = mapped_column(String(300), nullable=False)
    idempotency_key: Mapped[str] = mapped_column(String(400), nullable=False)
    tool_id: Mapped[str] = mapped_column(String(200), nullable=False)
    args_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    args: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    status: Mapped[str] = mapped_column(String(10), nullable=False, server_default="started")
    result: Mapped[Any | None] = mapped_column(JSONB)
    approval_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    created_at: Mapped[datetime] = _created()
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class McpServer(Base):
    """An external MCP server a tenant connected (directly or through a connector preset).

    Secrets are never stored: ``auth_env`` names an environment variable / mounted secret on the
    worker that holds the bearer token. ``tools`` caches the last ``tools/list`` answer.
    """

    __tablename__ = "mcp_servers"
    __table_args__ = (
        CheckConstraint(_in("transport", MCP_TRANSPORTS), name="transport"),
        CheckConstraint(_in("status", MCP_STATUSES), name="status"),
        UniqueConstraint("tenant_id", "name", name="uq_mcp_servers_tenant_name"),
    )
    id: Mapped[uuid.UUID] = _uuid_pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    url: Mapped[str] = mapped_column(String(500), nullable=False)
    transport: Mapped[str] = mapped_column(String(20), nullable=False, server_default="streamable_http")
    connector: Mapped[str | None] = mapped_column(String(40))
    auth_env: Mapped[str | None] = mapped_column(String(100))
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    tool_allowlist: Mapped[list[Any]] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    tools: Mapped[list[Any]] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    status: Mapped[str] = mapped_column(String(10), nullable=False, server_default="unknown")
    last_error: Mapped[str | None] = mapped_column(Text)
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = _created()


class RunEvent(Base):
    """Persistent operations log (EventOps): LLM calls, tool and MCP calls, run status, guardrails.

    Redis streams carry the live view of one run; this table is the searchable history across runs.
    """

    __tablename__ = "run_events"
    __table_args__ = (
        CheckConstraint(_in("level", EVENT_LEVELS), name="level"),
        Index("ix_run_events_tenant_at", "tenant_id", text("at DESC")),
        Index("ix_run_events_run", "run_id"),
    )
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    run_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("runs.id", ondelete="CASCADE"))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    level: Mapped[str] = mapped_column(String(8), nullable=False, server_default="info")
    kind: Mapped[str] = mapped_column(String(40), nullable=False)
    source: Mapped[str] = mapped_column(String(200), nullable=False, server_default="")
    message: Mapped[str] = mapped_column(Text, nullable=False, server_default="")
    data: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))


# --- LangGraph checkpointer tables (langgraph-checkpoint-postgres AsyncPostgresSaver, schema v9).
# Created by migration 0002 (the app role cannot run ``saver.setup()``); declared here only so the
# models-vs-migration check knows them. No RLS: thread_id is the run uuid, read only by the engine.
CHECKPOINT_TABLES = ("checkpoint_migrations", "checkpoints", "checkpoint_blobs", "checkpoint_writes")

Table("checkpoint_migrations", Base.metadata, Column("v", Integer, primary_key=True))
Table(
    "checkpoints",
    Base.metadata,
    Column("thread_id", Text, nullable=False),
    Column("checkpoint_ns", Text, nullable=False, server_default=""),
    Column("checkpoint_id", Text, nullable=False),
    Column("parent_checkpoint_id", Text),
    Column("type", Text),
    Column("checkpoint", JSONB, nullable=False),
    Column("metadata", JSONB, nullable=False, server_default=text("'{}'::jsonb")),
    PrimaryKeyConstraint("thread_id", "checkpoint_ns", "checkpoint_id"),
    Index("checkpoints_thread_id_idx", "thread_id"),
)
Table(
    "checkpoint_blobs",
    Base.metadata,
    Column("thread_id", Text, nullable=False),
    Column("checkpoint_ns", Text, nullable=False, server_default=""),
    Column("channel", Text, nullable=False),
    Column("version", Text, nullable=False),
    Column("type", Text, nullable=False),
    Column("blob", LargeBinary),
    PrimaryKeyConstraint("thread_id", "checkpoint_ns", "channel", "version"),
    Index("checkpoint_blobs_thread_id_idx", "thread_id"),
)
Table(
    "checkpoint_writes",
    Base.metadata,
    Column("thread_id", Text, nullable=False),
    Column("checkpoint_ns", Text, nullable=False, server_default=""),
    Column("checkpoint_id", Text, nullable=False),
    Column("task_id", Text, nullable=False),
    Column("idx", Integer, nullable=False),
    Column("channel", Text, nullable=False),
    Column("type", Text),
    Column("blob", LargeBinary, nullable=False),
    Column("task_path", Text, nullable=False, server_default=""),
    PrimaryKeyConstraint("thread_id", "checkpoint_ns", "checkpoint_id", "task_id", "idx"),
    Index("checkpoint_writes_thread_id_idx", "thread_id"),
)
