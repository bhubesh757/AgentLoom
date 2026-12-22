-- Local dev only: extra databases for the "full" compose profile (Langfuse, GlitchTip) and pgvector.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE DATABASE langfuse OWNER agentloom;
CREATE DATABASE glitchtip OWNER agentloom;
