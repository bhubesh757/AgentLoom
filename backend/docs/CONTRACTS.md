# AgentLoom backend — team contract (v1, 2026-12-22)

Every service and every teammate builds to this file. If you need to change it, append the change and the reason to `docs/team/DISCUSSION.md` under your role, and keep backwards compatibility where you can.

## 1. Services, ports, languages

| Service | Lang | Port | Entry | Purpose |
|---|---|---|---|---|
| api | Python 3.12, FastAPI | 8080 | `agentloom.api.main:app` | REST + SSE for the web app; auth; CRUD; starts runs |
| engine-worker | Python, LangGraph | 9100 (metrics only) | `python -m agentloom.worker` | Outbox relay + Redis Streams consumer that executes runs |
| mcp | Python, `mcp` SDK (FastMCP, streamable HTTP) | 8081, path `/mcp` | `agentloom.mcp_server.main:app` | AgentLoom exposed as an MCP server to Claude/IDEs |
| toolgate | Rust (axum, tokio) | 8090 | binary `toolgate` | Hot path: every tool call + guardrail check goes here. Policy, rate limits, SSRF-safe HTTP, PII redaction, native tools |
| postgres 16 | | 5432 | | system of record, RLS per tenant |
| redis 7 | | 6379 | | Streams `al:runs`, `al:events:{run_id}`; rate-limit spill; cache |

Python is one package `agentloom` (src layout, `uv`, `pyproject.toml` at backend root) with subpackages `core`, `api`, `engine`, `worker`, `mcp_server`. One image, different commands. Rust lives in `services/toolgate/` (own Cargo workspace, own Dockerfile).

## 2. Repo layout (backend/)
```
pyproject.toml uv.lock alembic.ini
src/agentloom/{core,api,engine,worker,mcp_server}/
migrations/            alembic (async env, versions/)
tests/{unit,integration,contract}/
services/toolgate/     Rust crate
deploy/docker/         Dockerfile.python, docker-compose.yml, .env.example
deploy/helm/agentloom/ Helm chart (all services)
deploy/argocd/         AppProject + Applications (staging, prod)
deploy/terraform/      modules (network, eks, rds, redis, observability) + envs/{staging,prod}
observability/         grafana dashboards, prometheus rules, SLOs, otel-collector config
.github/workflows/     ci.yml, security.yml, release.yml, deploy.yml
docs/                  ARCHITECTURE.md, adr/, runbooks/, team/
```

## 3. Environment variables
Python (prefix `AL_`, pydantic-settings): `AL_ENV` (local|test|staging|prod), `AL_DATABASE_URL` (postgresql+asyncpg://...), `AL_DATABASE_MIGRATION_URL` (owner role, used only by Alembic), `AL_REDIS_URL`, `AL_TOOLGATE_URL` (http://toolgate:8090), `AL_TOOLGATE_TOKEN`, `AL_AUTH_MODE` (dev|oidc), `AL_JWT_SECRET` (dev only), `AL_OIDC_ISSUER`, `AL_OIDC_AUDIENCE`, `AL_OIDC_JWKS_URL`, `AL_CORS_ORIGINS`, `AL_LLM_DEFAULT_PROVIDER` (mock), `AL_OPENAI_API_KEY`, `AL_ANTHROPIC_API_KEY`, `AL_OTEL_EXPORTER_OTLP_ENDPOINT`, `AL_SENTRY_DSN`, `AL_LANGFUSE_HOST`, `AL_LANGFUSE_PUBLIC_KEY`, `AL_LANGFUSE_SECRET_KEY`, `AL_RUN_MAX_STEPS` (200), `AL_RUN_MAX_COST_USD` (5.0), `AL_APPROVAL_TTL_MINUTES` (60).
Rust (prefix `TG_`): `TG_PORT` (8090), `TG_SERVICE_TOKEN`, `TG_RATE_LIMIT_PER_MIN` (600 per tenant), `TG_HTTP_ALLOWLIST` (comma list of hostnames, empty = deny all outbound), `TG_MAX_ARGS_BYTES` (65536), `TG_TOOL_TIMEOUT_MS` (10000), `TG_LOG_FORMAT` (json), `TG_OTEL_EXPORTER_OTLP_ENDPOINT`.
No real secrets anywhere. Placeholders only (`change-me`).

## 4. Data model (Postgres 16, all ids uuid, timestamps timestamptz)
Tenant tables carry `tenant_id` and have RLS: `USING (tenant_id = current_setting('app.tenant_id', true)::uuid)` with `FORCE ROW LEVEL SECURITY`. The app connects as non-owner role `agentloom_app`; every request/job does `SET LOCAL app.tenant_id = '<uuid>'` inside its transaction.
- `tenants(id, name, plan, created_at)` (no RLS; only the owner role writes)
- `users(id, tenant_id, external_id unique, email, role ∈ owner|admin|builder|approver|viewer, created_at)`
- `api_keys(id, tenant_id, name, prefix, key_hash sha256, created_by, created_at, revoked_at)`
- `agents(id, tenant_id, name, role ∈ super|sub|solo, description, provider, model, system_prompt, temperature, tools jsonb[str], sub_agents jsonb[uuid], guardrails jsonb[str], memory, context jsonb, output_schema jsonb null, tags jsonb, version int, created_at, updated_at, deleted_at)`
- `flows(id, tenant_id, name, description, definition jsonb {nodes, edges} — same shape as front-end `Flow`, status ∈ draft|published, version int, created_at, updated_at, deleted_at)`
- `runs(id, tenant_id, flow_id null, agent_id null, flow_version, status ∈ queued|running|waiting_approval|succeeded|failed|blocked|cancelled, input jsonb, output jsonb, error text, tokens_in, tokens_out, cost_usd numeric(12,6), idempotency_key, created_by, created_at, started_at, finished_at, UNIQUE(tenant_id, idempotency_key))`
- `run_steps(id, tenant_id, run_id, seq, node_id, node_type, label, status ∈ ok|error|blocked|skipped|waiting, input jsonb, output jsonb, note, latency_ms, started_at, finished_at, UNIQUE(run_id, seq))`
- `approvals(id, tenant_id, run_id, node_id, tool_id null, args jsonb, risk, message, status ∈ pending|approved|rejected|expired, decided_by, decided_at, reason, expires_at, created_at)`
- `outbox(id bigserial, tenant_id, topic, key, payload jsonb, created_at, published_at null, attempts int)` (index on published_at IS NULL)
- `audit_log(id bigserial, tenant_id, actor, action, target_type, target_id, data jsonb, at)`
- `knowledge_chunks(id, tenant_id, source, content, embedding)` — `vector(1536)` if the pgvector extension is available, else `double precision[]`; migration checks `pg_available_extensions`.

## 5. REST API (api service). JSON, errors as RFC 7807 `application/problem+json` with `type,title,status,detail,instance,request_id`
Headers: `Authorization: Bearer <jwt|api key al_...>`, `X-Request-ID` (echoed/generated), `Idempotency-Key` on POST /v1/runs.
- `GET /healthz` (process up), `GET /readyz` (db + redis + toolgate), `GET /metrics` (Prometheus)
- `POST /v1/auth/dev-token {tenant_name, email, role}` → `{access_token}` — only when `AL_AUTH_MODE=dev`, 404 otherwise
- `GET|POST /v1/agents`, `GET|PATCH|DELETE /v1/agents/{id}`; `POST /v1/agents/generate {description}` (chat-created agent: LLM drafts an AgentSpec, returned not saved)
- `GET|POST /v1/flows`, `GET|PATCH|DELETE /v1/flows/{id}`, `POST /v1/flows/{id}/publish` (validates: exactly one trigger, ≥1 output, edges point to real nodes, no orphan non-trigger nodes, acyclic)
- `POST /v1/runs {flow_id|agent_id, input}` → 202 `{id,status:"queued"}`; same Idempotency-Key returns the same run
- `GET /v1/runs?status=&limit=&cursor=`, `GET /v1/runs/{id}`, `GET /v1/runs/{id}/steps`, `GET /v1/runs/{id}/events` (SSE, from Redis stream `al:events:{run_id}`, supports `Last-Event-ID`), `POST /v1/runs/{id}/cancel`
- `GET /v1/approvals?status=pending`, `POST /v1/approvals/{id}/decision {decision: approve|reject, reason}` (roles approver/admin/owner only; re-enqueues the run)
- `GET /v1/tools` (catalog proxied from toolgate, cached 60 s)
- `POST /v1/api-keys {name}` → returns key once; `DELETE /v1/api-keys/{id}`
Roles: viewer = read; builder = write agents/flows, start runs; approver = decide approvals; admin/owner = everything.
Pagination: cursor = opaque base64 of (created_at,id); default limit 50, max 200.

## 6. Run lifecycle (outbox + streams)
1. API: in ONE transaction insert `runs(status=queued)` + `outbox(topic='runs.start', payload={run_id, tenant_id})` + audit row.
2. Worker relay: `SELECT ... FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED` → `XADD al:runs` → set published_at. At-least-once.
3. Worker consumer: `XREADGROUP GROUP engine <consumer> al:runs`; engine is idempotent per (run_id, seq); claims stale messages with `XAUTOCLAIM` after 60 s; poison messages (attempts > 5) → run failed + `al:runs:dlq`.
4. Engine compiles the flow definition into a LangGraph `StateGraph` (one node per flow node, conditional edges for `condition` nodes via `sourceHandle` 'true'/'false'), checkpointer keyed `thread_id=run_id`. Each step writes `run_steps` and `XADD al:events:{run_id}` `{type: step|status|approval|done, ...}` (MAXLEN ~1000, TTL 24 h).
5. `humanApproval` nodes and high-risk tools → LangGraph `interrupt()`, approval row, run `waiting_approval`. Decision → outbox `runs.resume {run_id, approval_id, decision}` → engine resumes with `Command(resume=...)`. Reject → run `blocked`. Expired (TTL) → `blocked`.
6. Budgets: max steps, max cost, per-node timeout; cancel flag checked between steps.
Node types (same as front end): trigger, agent, superAgent, tool, llm, guardrail, condition, mcp, transform, humanApproval, output. Condition language = front end `evalCondition` (`a == 'x' && b > 3 || c contains 'y'`, no eval).

## 7. LLM layer
`agentloom.core.llm`: `LLMProvider` protocol `async complete(req: LLMRequest) -> LLMResponse` (fields as front-end `LLMRequest/LLMResponse` + `usage`, `cost_usd`). Providers: `mock` (deterministic, default, used by all tests), `openai`, `anthropic` (httpx, retries with backoff, timeouts), registry with fallback chain and circuit breaker. Langfuse trace when keys set, no-op otherwise.

## 8. toolgate HTTP API (Rust). Auth: `Authorization: Bearer $TG_SERVICE_TOKEN` on /v1/*. Propagates `X-Request-ID` and W3C `traceparent`.
- `GET /healthz`, `GET /readyz`, `GET /metrics`
- `GET /v1/tools` → `[{id, name, description, category, risk, mode: "native"|"simulated", input_schema}]` — ids are kebab-case matching the front-end catalog where they overlap (e.g. `text-word-count`, `math-evaluate`, `hash-sha256`).
- `POST /v1/execute {tenant_id, run_id, tool_id, args, approval_id?}` →
  `200 {status:"ok", output, redactions:[...], latency_ms}` | `200 {status:"needs_approval", risk, reason}` (high risk and no approval_id) | `403 {status:"denied", reason}` (policy/allowlist/SSRF) | `404` unknown tool | `413` args too big | `429` rate limited (header Retry-After) | `504` tool timeout | `422` bad args (validated against input_schema).
- `POST /v1/guardrails/check {text, direction: "input"|"output", policies: [kind...]}` → `{allowed, findings:[{kind, action, message, span?}], redacted_text}`. Kinds: pii-redaction (email, phone, credit card w/ Luhn, IBAN-ish, AWS keys), secret-leak (API key patterns, private keys), prompt-injection (heuristic score), max-length, topic-block (config list).

## 9. MCP server (agentloom as server)
Streamable HTTP at `/mcp`, auth = `Authorization: Bearer al_<api key>` mapped to tenant. Tools: `list_agents`, `list_flows`, `start_run {flow_id|agent_id, input}`, `get_run {run_id}`, `list_pending_approvals`. No tool decides approvals (human only). Engine `mcp` nodes act as an MCP client to external servers (config: `server_url`, `tool`), allowlisted per tenant.

## 10. Observability
OpenTelemetry traces (FastAPI, httpx, SQLAlchemy, redis; Rust via tracing-opentelemetry) to OTLP; Prometheus metrics: `al_http_requests_total{route,method,status}`, `al_http_request_duration_seconds`, `al_runs_total{status}`, `al_run_duration_seconds`, `al_run_steps_total{node_type,status}`, `al_approvals_pending`, `al_outbox_lag_seconds`, `al_queue_depth`, `al_llm_tokens_total{provider,direction}`, `al_llm_cost_usd_total`, `tg_execute_total{tool,status}`, `tg_execute_duration_seconds`, `tg_guardrail_findings_total{kind}`, `tg_rate_limited_total`. JSON logs with request_id, tenant_id, run_id, trace_id. Sentry optional.
SLOs: API availability 99.9 % (non-5xx on /v1), API p95 < 300 ms (excluding SSE), run start latency p95 < 5 s (queued→running), toolgate p99 < 50 ms for native tools, outbox lag < 10 s.

---
# Contract v2 additions (2026-12-22, after Bhubesh: "use all opensource", approved the AI system design, "connect the frontend and backend")

Source of truth for platform choices: the approved AI system design (Claude Doc "AgentLoom AI system design for approval", diagrams in /mnt/project-files/agentic-platform/ai-design/). Keep names consistent with it.

## A. Everything open source and self-hosted (approved swaps)
k3s on own servers (+ MetalLB, Longhorn) instead of EKS/Render · Envoy Gateway + Coraza WAF + cert-manager/Let's Encrypt instead of Cloudflare · MinIO instead of S3/R2 · **Keycloak** (OIDC) instead of Clerk/Auth0 · self-hosted Prometheus/Alertmanager/Grafana/Loki/Tempo + OTel Collector · self-hosted **Langfuse** · **GlitchTip** (Sentry-protocol, so `AL_SENTRY_DSN` points at GlitchTip) · **Harbor** registry instead of GHCR · **OpenBao** + External Secrets instead of AWS Secrets Manager/Vault · **OpenTofu + Ansible** instead of Terraform/AWS · **Valkey** instead of Redis (same protocol; env stays `AL_REDIS_URL`) · **CloudNativePG** Postgres 16 with pgvector, PgBouncer · Kyverno (signed, non-root images only) · Velero backups to off-site MinIO · KEDA · Argo CD + Argo Rollouts · gVisor for code sandbox · default LLMs = **vLLM or Ollama** (OpenAI-compatible API) with open-weight models; paid APIs optional per tenant; embeddings via Text Embeddings Inference (TEI). CI stays GitHub Actions while code is on GitHub (Forgejo Actions/Woodpecker noted as the self-host path).

## B. Run states (approved design F2)
`queued | running | waiting_approval | waiting_provider | succeeded | failed | blocked | cancelled | timed_out | budget_exceeded`. Engine dev adds migration `0002` widening the check constraint. Governor defaults (tenant-overridable later): 8 supervisor turns, 3 re-asks per agent, 60k tokens, USD 0.50 per run, 15 minutes wall clock, stop on the same tool call (same tool + same args) twice. Approval TTL 15 min → step denied, run `blocked` (never auto-approve).

## C. LLM gateway
Add provider `openai_compatible` (base URL + optional key; used for vLLM and Ollama: `AL_LLM_BASE_URL`, `AL_LLM_MODEL`). Default provider in prod values = `openai_compatible` pointing at in-cluster Ollama/vLLM; tests = `mock`. Retry rules: wait on 429 (Retry-After), retry once then fail over on 5xx, never retry 400/401/safety refusal; all providers down → run `waiting_provider` and re-queued with backoff.

## D. Rust ingress service (new, `services/ingress/`, port 8070) — approved "Rust for the ingress"
- `POST /hooks/{trigger_id}`: look up trigger (cached 60 s) via API internal endpoint; verify `X-AgentLoom-Signature: sha256=<hex HMAC of raw body with trigger secret>` and `X-AgentLoom-Timestamp` (reject > 5 min skew); body ≤ 256 KiB; dedupe key = `X-AgentLoom-Delivery` header if present else sha256(body) within the trigger's `dedupe_window_s` (default 900) using Valkey `SET NX EX`; repeat → 200 with the first run id; per-tenant token bucket in Valkey (`TG`-style, global across pods) → 429; then calls API `POST /internal/v1/triggers/{trigger_id}/fire` with `{payload, dedupe_key}` and the service token; returns `202 {run_id, deduplicated:false}`.
- `GET /v1/runs/{run_id}/events` (SSE fan-out): authorize once by calling API `GET /v1/runs/{run_id}` forwarding the caller's `Authorization` header (200 → allowed, else same status); then stream from Valkey stream `al:events:{run_id}` with `XREAD BLOCK`, honour `Last-Event-ID`, heartbeat comment every 15 s, end after a `done` event. One Valkey reader per run shared by all subscribers (broadcast channel). The API's own SSE endpoint stays as a fallback.
- `/healthz`, `/readyz` (Valkey + API reachable), `/metrics` (`ing_requests_total{route,status}`, `ing_webhook_dedup_total`, `ing_sse_connections`, `ing_request_duration_seconds`). Env `ING_*`: `ING_PORT`, `ING_API_URL`, `ING_SERVICE_TOKEN`, `ING_REDIS_URL`, `ING_RATE_LIMIT_PER_MIN` (120 per tenant), `ING_MAX_BODY_BYTES`.

## E. API additions (owned by the Python engine dev in wave 2)
- Table `webhook_triggers(id, tenant_id, flow_id, name, secret_hash? — store secret encrypted or as plain HMAC key under RLS; dedupe_window_s, enabled, created_at)` (migration 0002).
- `POST /v1/flows/{id}/triggers {name, dedupe_window_s?}` → returns `{id, url_path:"/hooks/{id}", secret}` (secret shown once); `GET /v1/flows/{id}/triggers`; `DELETE /v1/triggers/{id}`.
- Internal (service token `AL_INTERNAL_TOKEN`, not exposed by the gateway): `GET /internal/v1/triggers/{id}` → `{id, tenant_id, flow_id, secret, dedupe_window_s, enabled}`; `POST /internal/v1/triggers/{id}/fire {payload, dedupe_key}` → creates run with `idempotency_key = "hook:" + dedupe_key` (same → same run) and returns `{run_id, deduplicated}`.
- Keycloak: OIDC mode reads tenant from claim `tenant_id` (Keycloak user attribute mapped by a protocol mapper) and role from `realm_access.roles` (first of owner|admin|builder|approver|viewer). Unknown user on first login is provisioned (users row) if the tenant exists.

## F. Front end (`web/` in this monorepo = copy of /mnt/project-files/agentic-platform/source/)
`VITE_API_URL` (empty = offline demo mode, today's behaviour), `VITE_INGRESS_URL` (SSE fan-out; falls back to API SSE), `VITE_AUTH_MODE` (dev|oidc), `VITE_OIDC_ISSUER` (Keycloak realm URL), `VITE_OIDC_CLIENT_ID` (`agentloom-web`, public client, PKCE). Served by nginx (non-root) in its own image; on k8s behind Envoy Gateway at `/`, API at `/api` (strip prefix) or a separate host — DevOps picks and documents.

## G. Ports
web 8088 (nginx), ingress 8070, api 8080, mcp 8081, toolgate 8090, worker metrics/health 9100, keycloak 8180 (compose).
