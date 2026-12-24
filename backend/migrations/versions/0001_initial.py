"""Initial schema: tables, indexes, RLS (FORCE), app role grants, SECURITY DEFINER helpers.

Revision ID: 0001
Revises:
Create Date: 2026-12-22

Run as the schema owner (AL_DATABASE_MIGRATION_URL). The owner needs CREATEROLE the first time so
the NOLOGIN role ``agentloom_app`` can be created; ops then grant it LOGIN + a password (or an IAM
mapping) outside the migration.

RLS predicate: ``tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid``. The
``NULLIF`` matters: after a ``SET LOCAL`` the setting reverts to '' (not NULL) on a pooled
connection, and ``''::uuid`` would raise instead of matching nothing.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

APP_ROLE = "agentloom_app"
TENANT_PREDICATE = "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid"
TENANT_TABLES = [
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
]
# Tables the SECURITY DEFINER helpers (owned by the migration role) read across tenants.
OWNER_BYPASS_TABLES = ["users", "api_keys", "outbox", "approvals"]


def _sql(script: str) -> None:
    """Run a multi-statement script one statement at a time (asyncpg rejects batches).

    Splits on ';' outside ``$$`` bodies; the scripts here have no ';' inside string literals.
    """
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
    op.execute("CREATE EXTENSION IF NOT EXISTS pgcrypto")  # gen_random_uuid() is core in PG13+, harmless
    op.execute(f"""
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{APP_ROLE}') THEN
            CREATE ROLE {APP_ROLE} NOLOGIN;
          END IF;
        END $$;
    """)

    op.execute("""
    CREATE TABLE tenants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(200) NOT NULL,
      plan varchar(50) NOT NULL DEFAULT 'free',
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_tenants_name UNIQUE (name)
    );
    """)
    _sql(f"""
    CREATE TABLE users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      external_id varchar(300) NOT NULL,
      email varchar(320) NOT NULL,
      role varchar(20) NOT NULL DEFAULT 'viewer',
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_users_external_id UNIQUE (external_id),
      CONSTRAINT uq_users_tenant_email UNIQUE (tenant_id, email),
      CONSTRAINT ck_users_role CHECK ({_in("role", ("owner", "admin", "builder", "approver", "viewer"))})
    );
    CREATE TABLE api_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      name varchar(200) NOT NULL,
      prefix varchar(16) NOT NULL,
      key_hash varchar(64) NOT NULL,
      created_by uuid NOT NULL REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz,
      CONSTRAINT uq_api_keys_key_hash UNIQUE (key_hash)
    );
    CREATE INDEX ix_api_keys_tenant ON api_keys (tenant_id);

    CREATE TABLE agents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      name varchar(200) NOT NULL,
      role varchar(10) NOT NULL DEFAULT 'solo',
      description text NOT NULL DEFAULT '',
      provider varchar(40) NOT NULL DEFAULT 'mock',
      model varchar(120) NOT NULL DEFAULT 'mock-1',
      system_prompt text NOT NULL DEFAULT '',
      temperature double precision NOT NULL DEFAULT 0.2,
      tools jsonb NOT NULL DEFAULT '[]'::jsonb,
      sub_agents jsonb NOT NULL DEFAULT '[]'::jsonb,
      guardrails jsonb NOT NULL DEFAULT '[]'::jsonb,
      memory varchar(20) NOT NULL DEFAULT 'none',
      context jsonb NOT NULL DEFAULT '{{}}'::jsonb,
      output_schema jsonb,
      tags jsonb NOT NULL DEFAULT '[]'::jsonb,
      version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      CONSTRAINT ck_agents_role CHECK ({_in("role", ("super", "sub", "solo"))}),
      CONSTRAINT ck_agents_temperature CHECK (temperature >= 0 AND temperature <= 2)
    );
    CREATE INDEX ix_agents_tenant_created ON agents (tenant_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

    CREATE TABLE flows (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      name varchar(200) NOT NULL,
      description text NOT NULL DEFAULT '',
      definition jsonb NOT NULL DEFAULT '{{"nodes": [], "edges": []}}'::jsonb,
      status varchar(12) NOT NULL DEFAULT 'draft',
      version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      CONSTRAINT ck_flows_status CHECK ({_in("status", ("draft", "published"))})
    );
    CREATE INDEX ix_flows_tenant_created ON flows (tenant_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

    CREATE TABLE runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      flow_id uuid REFERENCES flows(id),
      agent_id uuid REFERENCES agents(id),
      flow_version integer,
      status varchar(20) NOT NULL DEFAULT 'queued',
      input jsonb NOT NULL DEFAULT '{{}}'::jsonb,
      output jsonb,
      error text,
      tokens_in integer NOT NULL DEFAULT 0,
      tokens_out integer NOT NULL DEFAULT 0,
      cost_usd numeric(12,6) NOT NULL DEFAULT 0,
      idempotency_key varchar(200),
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      started_at timestamptz,
      finished_at timestamptz,
      CONSTRAINT uq_runs_tenant_idempotency_key UNIQUE (tenant_id, idempotency_key),
      CONSTRAINT ck_runs_status CHECK ({
        _in("status", ("queued", "running", "waiting_approval", "succeeded", "failed", "blocked", "cancelled"))
    }),
      CONSTRAINT ck_runs_target CHECK ((flow_id IS NULL) <> (agent_id IS NULL))
    );
    CREATE INDEX ix_runs_tenant_created ON runs (tenant_id, created_at DESC, id DESC);
    CREATE INDEX ix_runs_tenant_status_created ON runs (tenant_id, status, created_at DESC);
    CREATE INDEX ix_runs_flow ON runs (flow_id) WHERE flow_id IS NOT NULL;
    CREATE INDEX ix_runs_agent ON runs (agent_id) WHERE agent_id IS NOT NULL;

    CREATE TABLE run_steps (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      seq integer NOT NULL,
      node_id varchar(200) NOT NULL,
      node_type varchar(40) NOT NULL,
      label varchar(300) NOT NULL DEFAULT '',
      status varchar(10) NOT NULL,
      input jsonb,
      output jsonb,
      note text,
      latency_ms integer NOT NULL DEFAULT 0,
      started_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      CONSTRAINT uq_run_steps_run_seq UNIQUE (run_id, seq),
      CONSTRAINT ck_run_steps_status CHECK ({_in("status", ("ok", "error", "blocked", "skipped", "waiting"))})
    );
    CREATE INDEX ix_run_steps_tenant ON run_steps (tenant_id);

    CREATE TABLE approvals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      node_id varchar(200) NOT NULL,
      tool_id varchar(200),
      args jsonb NOT NULL DEFAULT '{{}}'::jsonb,
      risk varchar(10) NOT NULL DEFAULT 'high',
      message text NOT NULL DEFAULT '',
      status varchar(10) NOT NULL DEFAULT 'pending',
      decided_by uuid,
      decided_at timestamptz,
      reason text,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ck_approvals_status CHECK ({_in("status", ("pending", "approved", "rejected", "expired"))})
    );
    CREATE INDEX ix_approvals_tenant_status_created ON approvals (tenant_id, status, created_at DESC);
    CREATE INDEX ix_approvals_pending_expiry ON approvals (expires_at) WHERE status = 'pending';
    CREATE INDEX ix_approvals_run ON approvals (run_id);

    CREATE TABLE outbox (
      id bigserial PRIMARY KEY,
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      topic varchar(100) NOT NULL,
      key varchar(200) NOT NULL,
      payload jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      published_at timestamptz,
      attempts integer NOT NULL DEFAULT 0
    );
    CREATE INDEX ix_outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

    CREATE TABLE audit_log (
      id bigserial PRIMARY KEY,
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      actor varchar(300) NOT NULL,
      action varchar(100) NOT NULL,
      target_type varchar(50) NOT NULL,
      target_id varchar(200),
      data jsonb NOT NULL DEFAULT '{{}}'::jsonb,
      at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ix_audit_log_tenant_at ON audit_log (tenant_id, at DESC);
    """)

    # knowledge_chunks: vector(1536) when pgvector can be installed, else double precision[].
    op.execute("""
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        CREATE EXTENSION IF NOT EXISTS vector;
        EXECUTE 'CREATE TABLE knowledge_chunks (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
          source varchar(500) NOT NULL, content text NOT NULL, embedding vector(1536),
          created_at timestamptz NOT NULL DEFAULT now())';
        EXECUTE 'CREATE INDEX ix_knowledge_chunks_embedding ON knowledge_chunks USING hnsw (embedding vector_cosine_ops)';
      ELSE
        EXECUTE 'CREATE TABLE knowledge_chunks (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
          source varchar(500) NOT NULL, content text NOT NULL, embedding double precision[],
          created_at timestamptz NOT NULL DEFAULT now())';
      END IF;
      EXECUTE 'CREATE INDEX ix_knowledge_chunks_tenant_source ON knowledge_chunks (tenant_id, source)';
    END $$;
    """)

    # ---- Row Level Security
    for t in TENANT_TABLES:
        op.execute(f"ALTER TABLE {t} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {t} FORCE ROW LEVEL SECURITY")
        op.execute(f"CREATE POLICY tenant_isolation ON {t} USING ({TENANT_PREDICATE}) WITH CHECK ({TENANT_PREDICATE})")
    for t in OWNER_BYPASS_TABLES:
        op.execute(f"CREATE POLICY owner_maintenance ON {t} TO CURRENT_USER USING (true) WITH CHECK (true)")

    # ---- Grants for the app role (least privilege)
    op.execute(f"GRANT USAGE ON SCHEMA public TO {APP_ROLE}")
    op.execute(f"GRANT SELECT ON tenants TO {APP_ROLE}")
    op.execute(
        f"GRANT SELECT, INSERT, UPDATE, DELETE ON users, api_keys, agents, flows, runs, run_steps, "
        f"approvals, knowledge_chunks TO {APP_ROLE}"
    )
    op.execute(f"GRANT SELECT, INSERT ON outbox, audit_log TO {APP_ROLE}")  # audit is append-only
    op.execute(f"GRANT USAGE ON SEQUENCE outbox_id_seq, audit_log_id_seq TO {APP_ROLE}")

    # ---- SECURITY DEFINER helpers (cross-tenant work without giving the app role BYPASSRLS)
    _sql("""
    CREATE FUNCTION agentloom_resolve_api_key(p_hash text)
    RETURNS TABLE (tenant_id uuid, api_key_id uuid, user_id uuid, role text, email text)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      SELECT k.tenant_id, k.id, u.id, u.role::text, u.email::text
      FROM api_keys k JOIN users u ON u.id = k.created_by
      WHERE k.key_hash = p_hash AND k.revoked_at IS NULL
    $$;

    CREATE FUNCTION agentloom_dev_bootstrap(p_tenant text, p_email text, p_role text)
    RETURNS TABLE (tenant_id uuid, user_id uuid, role text)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    DECLARE t_id uuid; u_id uuid; u_role text;
    BEGIN
      INSERT INTO tenants (name) VALUES (p_tenant) ON CONFLICT (name) DO NOTHING;
      SELECT t.id INTO t_id FROM tenants t WHERE t.name = p_tenant;
      INSERT INTO users (tenant_id, external_id, email, role)
        VALUES (t_id, 'dev|' || t_id::text || '|' || lower(p_email), lower(p_email), p_role)
        ON CONFLICT (external_id) DO UPDATE SET role = EXCLUDED.role
        RETURNING users.id, users.role INTO u_id, u_role;
      RETURN QUERY SELECT t_id, u_id, u_role;
    END $$;

    CREATE FUNCTION agentloom_outbox_claim(p_limit integer)
    RETURNS TABLE (id bigint, tenant_id uuid, topic text, key text, payload jsonb, created_at timestamptz,
                   attempts integer)
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      WITH c AS (
        SELECT o.id FROM outbox o WHERE o.published_at IS NULL ORDER BY o.id
        LIMIT p_limit FOR UPDATE SKIP LOCKED
      )
      UPDATE outbox o SET attempts = o.attempts + 1 FROM c WHERE o.id = c.id
      RETURNING o.id, o.tenant_id, o.topic::text, o.key::text, o.payload, o.created_at, o.attempts
    $$;

    CREATE FUNCTION agentloom_outbox_mark_published(p_ids bigint[])
    RETURNS integer
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      WITH u AS (UPDATE outbox SET published_at = now() WHERE id = ANY(p_ids) AND published_at IS NULL RETURNING 1)
      SELECT count(*)::integer FROM u
    $$;

    CREATE FUNCTION agentloom_outbox_stats()
    RETURNS TABLE (pending bigint, oldest_age_s double precision)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      SELECT count(*), COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::double precision
      FROM outbox WHERE published_at IS NULL
    $$;

    CREATE FUNCTION agentloom_expire_approvals(p_limit integer DEFAULT 500)
    RETURNS TABLE (approval_id uuid, tenant_id uuid, run_id uuid)
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      WITH due AS (
        SELECT a.id FROM approvals a WHERE a.status = 'pending' AND a.expires_at < now()
        ORDER BY a.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED
      )
      UPDATE approvals a SET status = 'expired', decided_at = now(), reason = 'expired'
      FROM due WHERE a.id = due.id
      RETURNING a.id, a.tenant_id, a.run_id
    $$;

    CREATE FUNCTION agentloom_pending_approvals_count()
    RETURNS bigint
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
      SELECT count(*) FROM approvals WHERE status = 'pending'
    $$;
    """)
    fns = [
        "agentloom_resolve_api_key(text)",
        "agentloom_dev_bootstrap(text, text, text)",
        "agentloom_outbox_claim(integer)",
        "agentloom_outbox_mark_published(bigint[])",
        "agentloom_outbox_stats()",
        "agentloom_expire_approvals(integer)",
        "agentloom_pending_approvals_count()",
    ]
    for fn in fns:
        op.execute(f"REVOKE ALL ON FUNCTION {fn} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION {fn} TO {APP_ROLE}")


def downgrade() -> None:
    for fn in [
        "agentloom_pending_approvals_count()",
        "agentloom_expire_approvals(integer)",
        "agentloom_outbox_stats()",
        "agentloom_outbox_mark_published(bigint[])",
        "agentloom_outbox_claim(integer)",
        "agentloom_dev_bootstrap(text, text, text)",
        "agentloom_resolve_api_key(text)",
    ]:
        op.execute(f"DROP FUNCTION IF EXISTS {fn}")
    for t in [
        "knowledge_chunks",
        "audit_log",
        "outbox",
        "approvals",
        "run_steps",
        "runs",
        "flows",
        "agents",
        "api_keys",
        "users",
        "tenants",
    ]:
        op.execute(f"DROP TABLE IF EXISTS {t} CASCADE")
    # The role is left in place on purpose: other databases in the cluster may use it.
