#!/usr/bin/env bash
# CI only: create the non-owner app role in the service container (same as 01-roles.sql for compose).
set -euo pipefail
psql -h "${PGHOST:-localhost}" -U agentloom -d "${PGDATABASE:-agentloom_test}" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentloom_app') THEN
    CREATE ROLE agentloom_app LOGIN PASSWORD 'change-me' NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO agentloom_app;
ALTER DEFAULT PRIVILEGES FOR ROLE agentloom IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agentloom_app;
ALTER DEFAULT PRIVILEGES FOR ROLE agentloom IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO agentloom_app;
SQL
