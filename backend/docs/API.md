# AgentLoom API (service `api`, port 8080)

FastAPI app `agentloom.api.main:app`. OpenAPI at `/openapi.json` (Swagger UI at `/docs` in local/test only).

## Conventions
- **Auth**: `Authorization: Bearer <token>`. A token is a dev JWT (`AL_AUTH_MODE=dev`), an OIDC JWT (`oidc`: RS256/ES256 via JWKS, tenant from claim `al_tenant`, role from `al_role`), or an API key `al_...` (acts with its creator's role).
- **Roles**: viewer = read; builder = write agents/flows/api keys, start/cancel runs; approver = decide approvals; admin/owner = everything.
- **JSON is camelCase** (`systemPrompt`, `subAgents`, `flowId`, `createdAt`), same as the front end. Input also accepts snake_case. `dev-token` request/response use the snake_case names from the contract.
- **Errors**: RFC 7807 `application/problem+json`: `type, title, status, detail, instance, request_id` (+ `errors` on 422).
- **Request id**: `X-Request-ID` is echoed or generated, and appears in logs and problem bodies.
- **Pagination**: `?limit=` (default 50, max 200) and `?cursor=`; responses are `{items, nextCursor}` (newest first).
- **Idempotency**: `Idempotency-Key` on `POST /v1/runs`. Same key + same body returns the same run (`Idempotent-Replayed: true`); same key + different body returns 409.

## Endpoints
| Method | Path | Role | Notes |
|---|---|---|---|
| GET | `/healthz` | none | process up |
| GET | `/readyz` | none | db + redis + toolgate; 503 with `checks` when one fails |
| GET | `/metrics` | none | Prometheus (`al_http_*`, `al_runs_total`, `al_llm_*` ...) |
| POST | `/v1/auth/dev-token` | none | `{tenant_name, email, role}` -> `{access_token, expires_in, tenant_id, user_id}`; 404 unless dev mode |
| GET | `/v1/me` | any | current principal |
| GET/POST | `/v1/agents` | read / write | list (paginated) / create |
| GET/PATCH/DELETE | `/v1/agents/{id}` | read / write | PATCH bumps `version`; DELETE is a soft delete |
| POST | `/v1/agents/generate` | write | `{description, role?, provider?, model?}` -> drafted AgentSpec (not saved) |
| GET/POST | `/v1/flows` | read / write | `{name, description, nodes, edges}` (front-end `Flow` shape), created as draft |
| GET/PATCH/DELETE | `/v1/flows/{id}` | read / write | changing nodes/edges sets status back to `draft` |
| POST | `/v1/flows/{id}/publish` | write | validates: one trigger, >=1 output, real edge ends, no orphans, acyclic, condition handles `true`/`false`; 422 lists `errors[]` |
| POST | `/v1/runs` | write | `{flowId or agentId, input}` -> 202 `{id, status:"queued"}`; flow must be published |
| GET | `/v1/runs?status=` | read | paginated |
| GET | `/v1/runs/{id}` | read | |
| GET | `/v1/runs/{id}/steps` | read | ordered by `seq` |
| GET | `/v1/runs/{id}/events` | read | SSE from Redis `al:events:{id}`; `Last-Event-ID` resumes; ends after a `done` event |
| POST | `/v1/runs/{id}/cancel` | write | 409 if already finished; writes outbox `runs.cancel` |
| GET | `/v1/approvals?status=pending` | read | default status `pending` |
| POST | `/v1/approvals/{id}/decision` | approve | `{decision: approve or reject, reason}`; writes outbox `runs.resume`; 409 if decided or expired |
| GET | `/v1/tools` | read | toolgate catalog, cached 60 s; 503 if toolgate is down and nothing is cached |
| GET/POST | `/v1/api-keys` | read / write | the plaintext key is returned once |
| DELETE | `/v1/api-keys/{id}` | write | creator or admin; revokes |
| GET | `/v1/models` | read | providers with circuit-breaker state, and the per-task routing table |
| POST | `/v1/models/route` | read | `{agentId}` or an inline agent (`provider, model, taskKind, name, description, tags`) plus optional `task` -> `{task, provider, model, source}` |
| GET/POST | `/v1/mcp-servers` | read / admin | `{name, url, transport?, connector?, authEnv?, enabled?, toolAllowlist?}`; host must be on `AL_MCP_ALLOWLIST` (422); duplicate name 409 |
| GET/PATCH/DELETE | `/v1/mcp-servers/{id}` | read / admin | changing `url` or `authEnv` resets `status` and cached `tools` |
| POST | `/v1/mcp-servers/{id}/check` | write | runs `tools/list` from the API pod; stores `status: ok or error`, `tools`, `lastError` |
| GET | `/v1/events` | read | operations log, newest first: `runId`, `level` (minimum), `kind` (exact, or prefix ending in `.`), `since`, `q`, `cursor`, `limit` |

### Model routing (migration 0003)
Agents carry `taskKind` (`chat, plan, code, summarize, extract, classify, route`) and `modelRoutes` (`{task: {provider, model}}`).
For each LLM call the engine uses, in order: the agent's `modelRoutes[task]`; the agent's own `provider`/`model` unless either is `auto`;
the tenant table from `AL_LLM_ROUTES` (`plan=anthropic:claude-opus-5-6,route=openai:gpt-4.1-mini`) over built-in tiers for
`AL_LLM_DEFAULT_PROVIDER`. A supervisor routes with task `route` and writes its answer with its own task. A choice whose provider
has no key in this deployment falls back to the table, then to the default provider (source `fallback`).
Without `taskKind`, the task is guessed from the agent's name, tags and description (super agents: `plan`).

### MCP servers and secrets
Tokens are never stored. `authEnv` must match `AL_MCP_TOKEN_[A-Z0-9_]+` and names a secret mounted on the worker (and the API,
for `/check`). An `mcp` flow node's `config.server` is a URL or a registered server's name; by name it adds the bearer token
and enforces `toolAllowlist` (a tool outside it blocks the step).

### Operations log
`run_events` is append-only for the app role. Kinds: `llm.call`, `llm.error`, `tool.call`, `mcp.call`, `step.error`,
`step.blocked`, `run.status`. Writing a log row never fails a run.

## Example (dev mode)
```bash
TOKEN=$(curl -s -XPOST localhost:8080/v1/auth/dev-token -H 'content-type: application/json' \
  -d '{"tenant_name":"acme","email":"me@acme.test","role":"owner"}' | jq -r .access_token)
H="Authorization: Bearer $TOKEN"

FLOW=$(curl -s -XPOST localhost:8080/v1/flows -H "$H" -H 'content-type: application/json' -d '{
  "name":"hello","nodes":[{"id":"t","type":"trigger","data":{"label":"Start"}},
                          {"id":"o","type":"output","data":{"label":"Done"}}],
  "edges":[{"id":"e1","source":"t","target":"o"}]}' | jq -r .id)
curl -s -XPOST localhost:8080/v1/flows/$FLOW/publish -H "$H"

RUN=$(curl -s -XPOST localhost:8080/v1/runs -H "$H" -H 'Idempotency-Key: demo-1' \
  -H 'content-type: application/json' -d "{\"flowId\":\"$FLOW\",\"input\":{\"text\":\"hi\"}}" | jq -r .id)
curl -N localhost:8080/v1/runs/$RUN/events -H "$H"     # SSE: status/step/approval/done
```

## Local run and tests
```bash
make sync                       # uv sync --frozen (venv in /tmp/agentloom/venv)
make test                       # unit + integration; starts Postgres 16 on :55433 under /tmp/pyapi/pg
# macOS with Postgres.app: PG_BIN=/Applications/Postgres.app/Contents/Versions/latest/bin make test
eval "$(bash scripts/test-db.sh url | sed 's/^/export /')"; make migrate
AL_REDIS_URL=redis://localhost:6379/0 make run-api
```
