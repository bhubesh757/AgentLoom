"""Shared building blocks used by every AgentLoom process (api, worker, mcp server).

Start here if you are writing the engine or worker:

* :mod:`agentloom.core.settings`  - ``get_settings()``; all ``AL_*`` env vars.
* :mod:`agentloom.core.db`        - async engine, ``tenant_session(tenant_id)`` (RLS scope),
  ``system_session()`` for cross-tenant maintenance via SECURITY DEFINER functions.
* :mod:`agentloom.core.models`    - SQLAlchemy ORM for every table in CONTRACTS section 4.
* :mod:`agentloom.core.outbox`    - ``enqueue()`` inside the caller's transaction; relay helpers
  ``claim_batch()`` / ``mark_published()``.
* :mod:`agentloom.core.events`    - Redis Streams names and ``publish_event()`` / ``read_events()``.
* :mod:`agentloom.core.toolgate_client` - typed httpx client for the Rust toolgate.
* :mod:`agentloom.core.llm`       - ``LLMRegistry`` with mock/openai/anthropic providers.
* :mod:`agentloom.core.telemetry` - Prometheus metrics (section 10) and OTel/Sentry setup.
* :mod:`agentloom.core.logging`   - JSON logs with request_id / tenant_id / run_id / trace_id.
"""
