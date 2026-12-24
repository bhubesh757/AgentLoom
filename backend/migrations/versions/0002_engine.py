"""Engine schema: wider run states, engine columns on runs, webhook triggers, tool-call ledger,
LangGraph checkpoint tables and the SECURITY DEFINER helpers the worker and ingress need.

Revision ID: 0002
Revises: 0001
Create Date: 2026-12-22

* ``runs.status`` gains ``waiting_provider``, ``timed_out`` and ``budget_exceeded`` (CONTRACTS v2 B).
* ``runs`` gains ``lane``, ``definition`` (flow snapshot), ``lease_owner``/``lease_expires_at`` (one worker
  per run), ``next_attempt_at``/``provider_attempts`` (waiting_provider backoff) and ``active_ms``
  (governor wall clock, human waiting time excluded).
* ``webhook_triggers`` (v2 E) and ``tool_calls`` (idempotency ledger) with the same RLS as 0001.
* LangGraph ``AsyncPostgresSaver`` tables, created here because the app role has no CREATE privilege
  and so cannot run ``saver.setup()``. The DDL is the final shape of langgraph-checkpoint-postgres
  migrations 0-9 (copied, not imported, so a library upgrade cannot change a past migration);
  ``checkpoint_migrations`` is filled with 0-9 so ``setup()`` would be a no-op.

Downgrade maps the new run states back to v1 ones (waiting_provider -> queued, timed_out and
budget_exceeded -> failed) before restoring the old CHECK constraint.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0002"
down_revision: str | None = "0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

APP_ROLE = "agentloom_app"
TENANT_PREDICATE = "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid"
NEW_TENANT_TABLES = ["webhook_triggers", "tool_calls"]
V1_STATUSES = ("queued", "running", "waiting_approval", "succeeded", "failed", "blocked", "cancelled")
V2_STATUSES = (*V1_STATUSES[:3], "waiting_provider", *V1_STATUSES[3:], "timed_out", "budget_exceeded")
CHECKPOINT_SCHEMA_VERSIONS = 10  # len(langgraph.checkpoint.postgres.base.MIGRATIONS) for 3.x

FUNCTIONS = [
    "agentloom_trigger_lookup(uuid)",
    "agentloom_expire_approvals_enqueue(integer)",
    "agentloom_approvals_stats()",
    "agentloom_due_provider_retries(integer)",
]


def _sql(script: str) -> None:
    """Run a multi-statement script one statement at a time (asyncpg rejects batches)."""
    parts, buf, in_dollar = [], [], False
    for i, ch in enumerate(script):
        if script.startswith("$$", i):
            in_dollar = not in_dollar if i == 0 or script[i - 1] != "$" else in_dollar
        if ch == ";" and not in_dollar:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf))
    for stmt in parts:
        if stmt.strip():
            op.execute(stmt)


def _in(col: str, values: tuple[str, ...]) -> str:
    return f"{col} IN (" + ", ".join(f"'{v}'" for v in values) + ")"


def upgrade() -> None:
    # ---- runs: wider states + engine columns
    op.execute("ALTER TABLE runs DROP CONSTRAINT ck_runs_status")
    op.execute(f"ALTER TABLE runs ADD CONSTRAINT ck_runs_status CHECK ({_in('status', V2_STATUSES)})")
    _sql(f"""
    ALTER TABLE runs ADD COLUMN lane varchar(10) NOT NULL DEFAULT 'flow';
    ALTER TABLE runs ADD CONSTRAINT ck_runs_lane CHECK ({_in("lane", ("fast", "flow", "batch"))});
    ALTER TABLE runs ADD COLUMN definition jsonb;
    ALTER TABLE runs ADD COLUMN lease_owner varchar(200);
    ALTER TABLE runs ADD COLUMN lease_expires_at timestamptz;
    ALTER TABLE runs ADD COLUMN next_attempt_at timestamptz;
    ALTER TABLE runs ADD COLUMN provider_attempts integer NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN active_ms bigint NOT NULL DEFAULT 0;
    CREATE INDEX ix_runs_provider_retry ON runs (next_attempt_at) WHERE status = 'waiting_provider';
    """)

    # ---- webhook triggers + tool-call ledger
    _sql(f"""
    CREATE TABLE webhook_triggers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      flow_id uuid NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
      name varchar(200) NOT NULL,
      secret varchar(200) NOT NULL,
      dedupe_window_s integer NOT NULL DEFAULT 900,
      enabled boolean NOT NULL DEFAULT true,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_webhook_triggers_dedupe_window CHECK (dedupe_window_s >= 0 AND dedupe_window_s <= 86400)
    );
    CREATE INDEX ix_webhook_triggers_tenant ON webhook_triggers (tenant_id);
    CREATE INDEX ix_webhook_triggers_flow ON webhook_triggers (flow_id);

    CREATE TABLE tool_calls (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      node_key varchar(300) NOT NULL,
      idempotency_key varchar(400) NOT NULL,
      tool_id varchar(200) NOT NULL,
      args_hash varchar(64) NOT NULL,
      args jsonb NOT NULL DEFAULT '{{}}'::jsonb,
      status varchar(10) NOT NULL DEFAULT 'started',
      result jsonb,
      approval_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      CONSTRAINT uq_tool_calls_idempotency_key UNIQUE (idempotency_key),
      CONSTRAINT ck_tool_calls_status CHECK ({_in("status", ("started", "ok", "error"))})
    );
    CREATE INDEX ix_tool_calls_run ON tool_calls (run_id);
    CREATE INDEX ix_tool_calls_tenant ON tool_calls (tenant_id);
    """)
    for t in NEW_TENANT_TABLES:
        op.execute(f"ALTER TABLE {t} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {t} FORCE ROW LEVEL SECURITY")
        op.execute(f"CREATE POLICY tenant_isolation ON {t} USING ({TENANT_PREDICATE}) WITH CHECK ({TENANT_PREDICATE})")
    # the SECURITY DEFINER helpers below read these across tenants
    for t in ("webhook_triggers", "runs"):
        op.execute(f"CREATE POLICY owner_maintenance ON {t} TO CURRENT_USER USING (true) WITH CHECK (true)")
    op.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_triggers, tool_calls TO {APP_ROLE}")

    # ---- LangGraph checkpointer (AsyncPostgresSaver) tables, final shape of its migrations 0-9
    _sql("""
    CREATE TABLE IF NOT EXISTS checkpoint_migrations (v integer PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS checkpoints (
      thread_id text NOT NULL,
      checkpoint_ns text NOT NULL DEFAULT '',
      checkpoint_id text NOT NULL,
      parent_checkpoint_id text,
      type text,
      checkpoint jsonb NOT NULL,
      metadata jsonb NOT NULL DEFAULT '{}',
      PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
    );
    CREATE TABLE IF NOT EXISTS checkpoint_blobs (
      thread_id text NOT NULL,
      checkpoint_ns text NOT NULL DEFAULT '',
      channel text NOT NULL,
      version text NOT NULL,
      type text NOT NULL,
      blob bytea,
      PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
    );
    CREATE TABLE IF NOT EXISTS checkpoint_writes (
      thread_id text NOT NULL,
      checkpoint_ns text NOT NULL DEFAULT '',
      checkpoint_id text NOT NULL,
      task_id text NOT NULL,
      idx integer NOT NULL,
      channel text NOT NULL,
      type text,
      blob bytea NOT NULL,
      task_path text NOT NULL DEFAULT '',
      PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
    );
    CREATE INDEX IF NOT EXISTS checkpoints_thread_id_idx ON checkpoints (thread_id);
    CREATE INDEX IF NOT EXISTS checkpoint_blobs_thread_id_idx ON checkpoint_blobs (thread_id);
    CREATE INDEX IF NOT EXISTS checkpoint_writes_thread_id_idx ON checkpoint_writes (thread_id)
    """)
    op.execute(
        "INSERT INTO checkpoint_migrations (v) SELECT generate_series(0, "
        f"{CHECKPOINT_SCHEMA_VERSIONS - 1}) ON CONFLICT DO NOTHING"
    )
    op.execute(f"GRANT SELECT ON checkpoint_migrations TO {APP_ROLE}")
    op.execute(
        f"GRANT SELECT, INSERT, UPDATE, DELETE ON checkpoints, checkpoint_blobs, checkpoint_writes TO {APP_ROLE}"
    )

    # ---- SECURITY DEFINER helpers (cross-tenant work for the worker and the internal API)
    _sql("""
    CREATE FUNCTION agentloom_trigger_lookup(p_id uuid)
    RETURNS TABLE (id uuid, tenant_id uuid, flow_id uuid, secret text, dedupe_window_s integer, enabled boolean)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      SELECT w.id, w.tenant_id, w.flow_id, w.secret::text, w.dedupe_window_s, w.enabled
      FROM webhook_triggers w WHERE w.id = p_id
    $$;

    CREATE FUNCTION agentloom_expire_approvals_enqueue(p_limit integer DEFAULT 500)
    RETURNS TABLE (approval_id uuid, tenant_id uuid, run_id uuid)
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      WITH due AS (
        SELECT a.id FROM approvals a WHERE a.status = 'pending' AND a.expires_at < now()
        ORDER BY a.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED
      ), upd AS (
        UPDATE approvals a SET status = 'expired', decided_at = now(), reason = 'expired'
        FROM due WHERE a.id = due.id
        RETURNING a.id, a.tenant_id, a.run_id
      ), ins AS (
        INSERT INTO outbox (tenant_id, topic, key, payload)
        SELECT upd.tenant_id, 'runs.resume', upd.run_id::text,
               jsonb_build_object('run_id', upd.run_id::text, 'tenant_id', upd.tenant_id::text,
                                  'approval_id', upd.id::text, 'decision', 'expired')
        FROM upd
        RETURNING 1
      )
      SELECT upd.id, upd.tenant_id, upd.run_id FROM upd
    $$;

    CREATE FUNCTION agentloom_approvals_stats()
    RETURNS TABLE (pending bigint, oldest_age_s double precision)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      SELECT count(*), COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::double precision
      FROM approvals WHERE status = 'pending'
    $$;

    CREATE FUNCTION agentloom_due_provider_retries(p_limit integer DEFAULT 100)
    RETURNS TABLE (run_id uuid, tenant_id uuid)
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      WITH due AS (
        SELECT r.id FROM runs r
        WHERE r.status = 'waiting_provider' AND r.next_attempt_at IS NOT NULL AND r.next_attempt_at <= now()
        ORDER BY r.next_attempt_at LIMIT p_limit FOR UPDATE SKIP LOCKED
      ), upd AS (
        UPDATE runs r SET next_attempt_at = NULL FROM due WHERE r.id = due.id
        RETURNING r.id, r.tenant_id, r.lane
      ), ins AS (
        INSERT INTO outbox (tenant_id, topic, key, payload)
        SELECT upd.tenant_id, 'runs.start', upd.id::text,
               jsonb_build_object('run_id', upd.id::text, 'tenant_id', upd.tenant_id::text,
                                  'lane', upd.lane, 'retry', true)
        FROM upd
        RETURNING 1
      )
      SELECT upd.id, upd.tenant_id FROM upd
    $$
    """)
    for fn in FUNCTIONS:
        op.execute(f"REVOKE ALL ON FUNCTION {fn} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION {fn} TO {APP_ROLE}")


def downgrade() -> None:
    for fn in reversed(FUNCTIONS):
        op.execute(f"DROP FUNCTION IF EXISTS {fn}")
    for t in ("checkpoint_writes", "checkpoint_blobs", "checkpoints", "checkpoint_migrations"):
        op.execute(f"DROP TABLE IF EXISTS {t}")
    op.execute("DROP TABLE IF EXISTS tool_calls")
    op.execute("DROP TABLE IF EXISTS webhook_triggers")
    # map the new states back while the owner policy still lets this role see every tenant's runs
    op.execute("ALTER TABLE runs DROP CONSTRAINT ck_runs_status")
    op.execute("UPDATE runs SET status = 'queued' WHERE status = 'waiting_provider'")
    op.execute("UPDATE runs SET status = 'failed' WHERE status IN ('timed_out', 'budget_exceeded')")
    op.execute(f"ALTER TABLE runs ADD CONSTRAINT ck_runs_status CHECK ({_in('status', V1_STATUSES)})")
    op.execute("DROP POLICY IF EXISTS owner_maintenance ON runs")
    op.execute("DROP INDEX IF EXISTS ix_runs_provider_retry")
    for col in ("active_ms", "provider_attempts", "next_attempt_at", "lease_expires_at", "lease_owner", "definition"):
        op.execute(f"ALTER TABLE runs DROP COLUMN IF EXISTS {col}")
    op.execute("ALTER TABLE runs DROP CONSTRAINT IF EXISTS ck_runs_lane")
    op.execute("ALTER TABLE runs DROP COLUMN IF EXISTS lane")
