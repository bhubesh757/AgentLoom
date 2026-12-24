-- Extra databases: Langfuse + GlitchTip (compose profile "full"), Keycloak (deploy/vps), and pgvector.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE DATABASE langfuse OWNER agentloom;
CREATE DATABASE glitchtip OWNER agentloom;
CREATE DATABASE keycloak OWNER agentloom;   -- used by Keycloak on the single-VPS deploy (deploy/vps)
