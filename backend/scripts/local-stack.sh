#!/usr/bin/env bash
# Full AgentLoom backend natively (no Docker): Postgres 16, redis/valkey, toolgate (Rust), migrations,
# api, engine worker and MCP server. Scratch (data, logs, pids, cargo target) lives in $STACK_DIR.
#
#   scripts/local-stack.sh start    # fresh database every start; prints URLs and a dev token
#   scripts/local-stack.sh smoke    # Incident-style flow: run -> approval -> approve -> succeeded
#   scripts/local-stack.sh status | stop | logs
#
# Ports (override with env): API_PORT 8080, MCP_PORT 8081, TOOLGATE_PORT 8090, WORKER_PORT 9100,
# PG_PORT 55440, REDIS_PORT 56379. Placeholders only, no real secrets.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STACK_DIR="${STACK_DIR:-/tmp/agentloom-local}"
API_PORT="${API_PORT:-8080}" MCP_PORT="${MCP_PORT:-8081}" TOOLGATE_PORT="${TOOLGATE_PORT:-8090}"
WORKER_PORT="${WORKER_PORT:-9100}" PG_PORT="${PG_PORT:-55440}" REDIS_PORT="${REDIS_PORT:-56379}"
export UV_PROJECT_ENVIRONMENT="${UV_PROJECT_ENVIRONMENT:-/tmp/agentloom/venv}"
export PYTHONPYCACHEPREFIX="${PYTHONPYCACHEPREFIX:-$STACK_DIR/pycache}"
TOOLGATE_BIN="${TOOLGATE_BIN:-$STACK_DIR/target/release/toolgate}"
mkdir -p "$STACK_DIR"

app_env() {
  cat <<EOF
AL_ENV=local
AL_LOG_JSON=false
AL_AUTH_MODE=dev
AL_JWT_SECRET=change-me-dev-only-secret-at-least-32-bytes
AL_DATABASE_URL=$(pg_url app)
AL_REDIS_URL=redis://127.0.0.1:$REDIS_PORT/0
AL_TOOLGATE_URL=http://127.0.0.1:$TOOLGATE_PORT
AL_TOOLGATE_TOKEN=change-me
AL_INTERNAL_TOKEN=change-me-internal
AL_CORS_ORIGINS=http://localhost:5173,http://127.0.0.1:5173,http://localhost:8088
AL_LLM_DEFAULT_PROVIDER=mock
AL_LLM_FALLBACK_PROVIDERS=mock
AL_WORKER_METRICS_PORT=$WORKER_PORT
AL_CHECKPOINTER=postgres
EOF
}

pg_url() {  # owner | app
  if [ "$1" = owner ]; then echo "postgresql+asyncpg://agentloom_owner:owner-test-only@127.0.0.1:$PG_PORT/agentloom"
  else echo "postgresql+asyncpg://agentloom_app:app-test-only@127.0.0.1:$PG_PORT/agentloom"; fi
}

pgenv() { PGTEST_DIR="$STACK_DIR/pg" PGTEST_PORT="$PG_PORT" PGTEST_DB=agentloom "$@"; }

wait_http() {  # url seconds
  for _ in $(seq 1 $(( $2 * 10 ))); do curl -fsS -o /dev/null "$1" 2>/dev/null && return 0; sleep 0.1; done
  echo "timed out waiting for $1 (see $STACK_DIR/*.log)" >&2; return 1
}

spawn() {  # name command...
  local name=$1; shift
  # shellcheck disable=SC2046
  (cd "$ROOT" && exec env $(app_env | xargs) "$@") >"$STACK_DIR/$name.log" 2>&1 </dev/null &
  echo $! >"$STACK_DIR/$name.pid"
}

start() {
  command -v redis-server >/dev/null || { echo "redis-server (or valkey-server) not found" >&2; exit 1; }
  (cd "$ROOT" && uv sync --frozen >/dev/null)
  if [ ! -x "$TOOLGATE_BIN" ]; then
    echo "building toolgate (first time, ~2 min)..."
    (cd "$ROOT/services/toolgate" && CARGO_TARGET_DIR="$STACK_DIR/target" cargo build --release -q)
  fi
  echo "postgres :$PG_PORT"; pgenv bash "$ROOT/scripts/test-db.sh" start >/dev/null
  (cd "$ROOT" && AL_DATABASE_MIGRATION_URL="$(pg_url owner)" uv run --frozen alembic upgrade head >/dev/null)
  pgenv bash "$ROOT/scripts/test-db.sh" app-login >/dev/null
  echo "redis :$REDIS_PORT"
  redis-server --port "$REDIS_PORT" --bind 127.0.0.1 --save "" --appendonly no --daemonize yes \
    --pidfile "$STACK_DIR/redis.pid" --logfile "$STACK_DIR/redis.log" --dir "$STACK_DIR"
  echo "toolgate :$TOOLGATE_PORT"
  TG_PORT="$TOOLGATE_PORT" TG_SERVICE_TOKEN=change-me TG_LOG_FORMAT=json "$TOOLGATE_BIN" \
    >"$STACK_DIR/toolgate.log" 2>&1 </dev/null &
  echo $! >"$STACK_DIR/toolgate.pid"
  wait_http "http://127.0.0.1:$TOOLGATE_PORT/readyz" 15
  echo "api :$API_PORT"
  spawn api uv run --frozen uvicorn agentloom.api.main:app --host 127.0.0.1 --port "$API_PORT"
  echo "worker :$WORKER_PORT (metrics)"
  spawn worker uv run --frozen python -m agentloom.worker
  echo "mcp :$MCP_PORT"
  spawn mcp uv run --frozen uvicorn agentloom.mcp_server.main:app --host 127.0.0.1 --port "$MCP_PORT"
  wait_http "http://127.0.0.1:$API_PORT/readyz" 30
  wait_http "http://127.0.0.1:$WORKER_PORT/healthz" 30
  wait_http "http://127.0.0.1:$MCP_PORT/healthz" 30
  echo
  echo "API      http://127.0.0.1:$API_PORT   (docs: /docs)"
  echo "MCP      http://127.0.0.1:$MCP_PORT/mcp  (Bearer al_<api key>)"
  echo "toolgate http://127.0.0.1:$TOOLGATE_PORT  worker http://127.0.0.1:$WORKER_PORT/metrics"
  echo "front end: VITE_API_URL=http://127.0.0.1:$API_PORT VITE_AUTH_MODE=dev"
}

stop() {
  for n in mcp worker api toolgate; do
    if [ -f "$STACK_DIR/$n.pid" ]; then
      pid=$(cat "$STACK_DIR/$n.pid")
      pkill -TERM -P "$pid" 2>/dev/null || true; kill -TERM "$pid" 2>/dev/null || true
      rm -f "$STACK_DIR/$n.pid"
    fi
  done
  [ -f "$STACK_DIR/redis.pid" ] && kill "$(cat "$STACK_DIR/redis.pid")" 2>/dev/null || true
  pgenv bash "$ROOT/scripts/test-db.sh" stop || true
  echo "stopped"
}

status() {
  for u in "api http://127.0.0.1:$API_PORT/healthz" "worker http://127.0.0.1:$WORKER_PORT/healthz" \
           "mcp http://127.0.0.1:$MCP_PORT/healthz" "toolgate http://127.0.0.1:$TOOLGATE_PORT/healthz"; do
    set -- $u; printf '%-9s ' "$1"; curl -fsS "$2" 2>/dev/null || printf 'DOWN'; echo
  done
}

smoke() {
  local A="http://127.0.0.1:$API_PORT" J='content-type: application/json'
  tok() { curl -fsS -XPOST "$A/v1/auth/dev-token" -H "$J" -d "{\"tenant_name\":\"smoke\",\"email\":\"$1@smoke.test\",\"role\":\"$1\"}" | jq -r .access_token; }
  local OWNER APPROVER; OWNER="Authorization: Bearer $(tok owner)"; APPROVER="Authorization: Bearer $(tok approver)"
  local FLOW; FLOW=$(curl -fsS -XPOST "$A/v1/flows" -H "$OWNER" -H "$J" -d '{"name":"smoke","nodes":[
    {"id":"t","type":"trigger","data":{"label":"Alert"}},
    {"id":"g","type":"guardrail","data":{"label":"Guard","refId":"gr-injection"}},
    {"id":"c","type":"condition","data":{"label":"High?","config":{"expression":"severity == '"'"'high'"'"'"}}},
    {"id":"r","type":"tool","data":{"label":"Rollback","refId":"devops-deploy-rollback","config":{"input":{"environment":"staging","dryRun":true}}}},
    {"id":"o","type":"output","data":{"label":"Out"}}],
    "edges":[{"id":"1","source":"t","target":"g"},{"id":"2","source":"g","target":"c"},
    {"id":"3","source":"c","target":"r","sourceHandle":"true"},{"id":"4","source":"c","target":"o","sourceHandle":"false"},
    {"id":"5","source":"r","target":"o"}]}' | jq -r .id)
  curl -fsS -XPOST "$A/v1/flows/$FLOW/publish" -H "$OWNER" >/dev/null
  local RUN; RUN=$(curl -fsS -XPOST "$A/v1/runs" -H "$OWNER" -H "$J" \
    -d "{\"flowId\":\"$FLOW\",\"input\":{\"service\":\"checkout-api\",\"severity\":\"critical\"}}" | jq -r .id)
  echo "run $RUN"
  local S=""; for _ in $(seq 1 100); do S=$(curl -fsS "$A/v1/runs/$RUN" -H "$OWNER" | jq -r .status); [ "$S" = waiting_approval ] && break; sleep 0.1; done
  echo "status: $S"
  local APPR; APPR=$(curl -fsS "$A/v1/approvals" -H "$OWNER" | jq -r ".items[] | select(.runId==\"$RUN\") | .id")
  curl -fsS -XPOST "$A/v1/approvals/$APPR/decision" -H "$APPROVER" -H "$J" -d '{"decision":"approve"}' >/dev/null
  for _ in $(seq 1 100); do S=$(curl -fsS "$A/v1/runs/$RUN" -H "$OWNER" | jq -r .status); [ "$S" = succeeded ] && break; sleep 0.1; done
  echo "status: $S"
  curl -fsS "$A/v1/runs/$RUN/steps" -H "$OWNER" | jq -c '[.[] | {seq, nodeId, status}]'
  [ "$S" = succeeded ]
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  smoke) smoke ;;
  logs) tail -n 40 "$STACK_DIR"/{api,worker,mcp,toolgate}.log ;;
  env) app_env ;;
  *) echo "usage: $0 start|stop|status|smoke|logs|env" >&2; exit 2 ;;
esac
