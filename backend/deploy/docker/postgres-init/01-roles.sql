-- Local compose / VPS only. In Kubernetes the owner role comes from CloudNativePG (initdb owner) or the
-- managed database, and the app role is created by the first migration.
-- The role starts NOLOGIN with no password: the migrate service then runs
-- ALTER ROLE agentloom_app LOGIN PASSWORD <AL_APP_DB_PASSWORD> (migrations/env.py), so no default password exists.
-- agentloom (owner, runs Alembic) is created by POSTGRES_USER.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentloom_app') THEN
    CREATE ROLE agentloom_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
GRANT CONNECT ON DATABASE agentloom TO agentloom_app;
GRANT USAGE ON SCHEMA public TO agentloom_app;
ALTER DEFAULT PRIVILEGES FOR ROLE agentloom IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agentloom_app;
ALTER DEFAULT PRIVILEGES FOR ROLE agentloom IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO agentloom_app;
