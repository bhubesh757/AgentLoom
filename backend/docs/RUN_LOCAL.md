# Run AgentLoom locally (no Docker)

Needs: `uv`, Rust/cargo, Node 22, Postgres 16 binaries (`/usr/lib/postgresql/16/bin`, or set `PG_BIN`), `redis-server` (or `valkey-server`), `curl`, `jq`, `openssl`.
With Docker, use `compose.yaml` instead (see `docs/DEPLOY.md`).

## 1. Start everything
```bash
cd backend
bash scripts/dev-stack.sh start
```
Expected: one `ready` line per service and a block like
```
API_URL=http://localhost:18080
INGRESS_URL=http://localhost:18070
MCP_URL=http://localhost:18081/mcp
WEB_URL=http://localhost:14174
```
The first run builds the two Rust services and the web app (a few minutes). Data is throwaway: every fresh start of Postgres recreates the database.
Logs: `/tmp/agentloom-stack/logs/<service>.log`. Use `CONTRACT_PORTS=1` for the contract ports (8080, 8081, 8090, 8070, 9100, 8088).

## 2. Open the app
Open `WEB_URL`. The badge in the sidebar says **Connected**. Sign in with any workspace name, email and role (dev auth).
Build a flow, press **Run**: steps stream live from the ingress; a high-risk tool shows an approval card. **Runs** in the sidebar lists every run of the workspace and the approvals inbox (runs started by webhooks or MCP are approved there).
The same build runs as the offline demo when no API URL is set (badge **Demo**; set it in the badge's connection dialog).

## 3. Check it from the command line
```bash
bash scripts/smoke-stack.sh      # expect: "smoke: 21 passed, 0 failed"
```
It covers: dev token, agent, Incident Copilot style flow (trigger, agent, condition, `devops-deploy-rollback`, output), live SSE through the ingress, approve -> `succeeded`, reject -> `blocked`, `Last-Event-ID` resume, a signed webhook (and its replay) through the ingress, and the MCP server (`tools/list`, `list_flows`, `start_run`) with an API key.

## 4. Send a webhook yourself
```bash
. /tmp/agentloom-stack/stack.env
# create a trigger on a published flow (as owner/builder): returns {id, url_path, secret}
curl -s -XPOST $API_URL/v1/flows/$FLOW/triggers -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"alerts"}'
BODY='{"service":"checkout-api","severity":"high"}'; TS=$(date +%s)
SIG="sha256=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)"
curl -s -XPOST $INGRESS_URL/hooks/$TRIGGER_ID -H "X-AgentLoom-Timestamp: $TS" -H "X-AgentLoom-Signature: $SIG" -d "$BODY"
# -> 202 {"run_id": "...", "deduplicated": false}
```

## 5. Tests
```bash
make test lint typecheck                                     # Python (own throwaway Postgres on :55433)
CARGO_TARGET_DIR=/tmp/fs/target cargo test --manifest-path services/toolgate/Cargo.toml
CARGO_TARGET_DIR=/tmp/fs/target cargo test --manifest-path services/ingress/Cargo.toml   # needs redis-server on PATH
# web: work in a scratch copy, never leave node_modules in the repo
mkdir -p /tmp/web/app && tar -C web --exclude=node_modules --exclude=dist -cf - . | tar -C /tmp/web/app -xf -
cd /tmp/web/app && npm ci && npm test && npm run lint && npm run typecheck && npm run build
npx playwright test                                          # offline demo suite
npx playwright test -c playwright.backend.config.ts          # against dev-stack.sh
```

## 6. Stop
```bash
bash scripts/dev-stack.sh stop
```

## 7. Live suite with a real model (200+ cases)
`tests_live/` runs 204 cases over HTTP against a running stack: 119 platform checks plus 85 cases that create agents
(single, flow and supervisor) on a real model and grade the answers. Every model case also checks `/v1/events` to
prove the answer came from that model (no silent mock fallback) and that it is not an echo of the prompt.
It is outside `tests/`, so normal CI never makes paid calls.

```bash
# git-ignored, mode 600; you write the key yourself
cat > .env.llm <<'ENV'
AL_ANTHROPIC_API_KEY=...
AL_LLM_FALLBACK_PROVIDERS=
AL_MCP_ALLOWLIST=mcp.example.test
ENV
# no Docker/Rust on this machine? SKIP_RUST=1 TOOLGATE_STUB=1 (tool-less agents only; dev only)
AL_LLM_ENV_FILE=$PWD/.env.llm SKIP_WEB=1 CONTRACT_PORTS=1 bash scripts/dev-stack.sh start
AL_LIVE_API_URL=http://localhost:8080 AL_LIVE_PROVIDER=anthropic AL_LIVE_MODEL=claude-opus-5-6 uv run pytest tests_live -q
```
On the mock model (`AL_LIVE_PROVIDER=mock AL_LIVE_MODEL=mock-1`) the 119 platform cases pass and all 85 model cases fail
by design: they can only pass with real model output.
