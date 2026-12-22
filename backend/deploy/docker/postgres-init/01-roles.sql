-- Local dev only. In staging/prod the owner role comes from CloudNativePG (initdb owner) and the
-- app role is created by the first migration (see docs/DEPLOY.md).
-- agentloom (owner, runs Alembic) is created by POSTGRES_USER.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentloom_app') THEN
    CREATE ROLE agentloom_app LOGIN PASSWORD 'change-me' NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
GRANT CONNECT ON DATABASE agentloom TO agentloom_app;
GRANT USAGE ON SCHEMA public TO agentloom_app;
ALTER DEFAULT PRIVILEGES FOR ROLE agentloom IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agentloom_app;
ALTER DEFAULT PRIVILEGES FOR ROLE agentloom IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO agentloom_app;
