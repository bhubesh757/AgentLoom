"""Model routing per task, tenant MCP servers (connectors) and the persistent event log.

Revision ID: 0003
Revises: 0002
Create Date: 2026-12-22

* ``agents.task_kind`` + ``agents.model_routes`` (core/llm/routing.py).
* ``mcp_servers``: external MCP servers per tenant; secrets stay out of the database (``auth_env``).
* ``run_events``: searchable operations log (LLM / tool / MCP calls, run status) across runs.

Both new tables get the same tenant RLS as 0001. ``run_events`` is append-only for the app role.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0003"
down_revision: str | None = "0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

APP_ROLE = "agentloom_app"
TENANT_PREDICATE = "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid"
NEW_TENANT_TABLES = ["mcp_servers", "run_events"]


def _in(col: str, values: tuple[str, ...]) -> str:
    return f"{col} IN (" + ", ".join(f"'{v}'" for v in values) + ")"


STATEMENTS = [
    "ALTER TABLE agents ADD COLUMN task_kind varchar(20)",
    "ALTER TABLE agents ADD COLUMN model_routes jsonb NOT NULL DEFAULT '{}'::jsonb",
    "ALTER TABLE agents ADD CONSTRAINT ck_agents_task_kind CHECK (task_kind IS NULL OR "
    + _in("task_kind", ("chat", "plan", "code", "summarize", "extract", "classify", "route"))
    + ")",
    f"""
    CREATE TABLE mcp_servers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      name varchar(64) NOT NULL,
      url varchar(500) NOT NULL,
      transport varchar(20) NOT NULL DEFAULT 'streamable_http',
      connector varchar(40),
      auth_env varchar(100),
      enabled boolean NOT NULL DEFAULT true,
      tool_allowlist jsonb NOT NULL DEFAULT '[]'::jsonb,
      tools jsonb NOT NULL DEFAULT '[]'::jsonb,
      status varchar(10) NOT NULL DEFAULT 'unknown',
      last_error text,
      last_checked_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_mcp_servers_tenant_name UNIQUE (tenant_id, name),
      CONSTRAINT ck_mcp_servers_transport CHECK ({_in("transport", ("streamable_http", "sse"))}),
      CONSTRAINT ck_mcp_servers_status CHECK ({_in("status", ("unknown", "ok", "error"))})
    )
    """,
    f"""
    CREATE TABLE run_events (
      id bigserial PRIMARY KEY,
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      run_id uuid REFERENCES runs(id) ON DELETE CASCADE,
      at timestamptz NOT NULL DEFAULT now(),
      level varchar(8) NOT NULL DEFAULT 'info',
      kind varchar(40) NOT NULL,
      source varchar(200) NOT NULL DEFAULT '',
      message text NOT NULL DEFAULT '',
      data jsonb NOT NULL DEFAULT '{{}}'::jsonb,
      CONSTRAINT ck_run_events_level CHECK ({_in("level", ("debug", "info", "warn", "error"))})
    )
    """,
    "CREATE INDEX ix_run_events_tenant_at ON run_events (tenant_id, at DESC)",
    "CREATE INDEX ix_run_events_run ON run_events (run_id)",
]


def upgrade() -> None:
    for stmt in STATEMENTS:
        op.execute(stmt)
    for t in NEW_TENANT_TABLES:
        op.execute(f"ALTER TABLE {t} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {t} FORCE ROW LEVEL SECURITY")
        op.execute(f"CREATE POLICY tenant_isolation ON {t} USING ({TENANT_PREDICATE}) WITH CHECK ({TENANT_PREDICATE})")
    op.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_servers TO {APP_ROLE}")
    op.execute(f"GRANT SELECT, INSERT ON run_events TO {APP_ROLE}")  # append-only for the app
    op.execute(f"GRANT USAGE ON SEQUENCE run_events_id_seq TO {APP_ROLE}")


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS run_events")
    op.execute("DROP TABLE IF EXISTS mcp_servers")
    op.execute("ALTER TABLE agents DROP CONSTRAINT IF EXISTS ck_agents_task_kind")
    op.execute("ALTER TABLE agents DROP COLUMN IF EXISTS model_routes")
    op.execute("ALTER TABLE agents DROP COLUMN IF EXISTS task_kind")
