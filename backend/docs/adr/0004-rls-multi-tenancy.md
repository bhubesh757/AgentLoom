# ADR 0004: Postgres Row-Level Security for multi-tenancy

- Status: accepted (2026-12-22)
- Context: many tenants share one database. A missing `WHERE tenant_id = ...` in one query must not leak another tenant's data.
- Decision: every tenant table has `tenant_id` and an RLS policy `tenant_id = current_setting('app.tenant_id', true)::uuid` with `FORCE ROW LEVEL SECURITY`. The app connects as `agentloom_app` (not the owner, `NOBYPASSRLS`) and runs `SET LOCAL app.tenant_id` in each transaction. Only Alembic uses the owner role.
- Consequences: + defence in depth: app bugs cannot cross tenants; works with PgBouncer transaction pooling because the setting is transaction-local. - every code path must open a transaction and set the tenant (tests cover "no tenant set = zero rows"); cross-tenant admin jobs need the owner role and an audit entry. Big tenants can later move to their own database (sharding by tenant) without changing queries.
