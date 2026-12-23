#!/usr/bin/env bash
# Run the whole AgentLoom stack natively (no Docker) for local development and the web e2e tests:
#   Postgres 16 + Valkey/Redis + migrations + toolgate (Rust) + api + worker + ingress (Rust) + mcp + web (vite preview).
#
#   scripts/dev-stack.sh start    # (alias: up) start everything (idempotent), prints URLs; writes $STACK_DIR/stack.env
#                                 # (a fresh Postgres start recreates the dev database: data is throwaway)
#   scripts/dev-stack.sh stop     # (alias: down) stop everything this script started
#   scripts/dev-stack.sh status   # health of each service
#   scripts/dev-stack.sh env      # print the stack.env (source it in tests)
#
# Scratch (venv, cargo target, node_modules, data, logs) goes to $STACK_DIR (default /tmp/agentloom-stack).
# Ports avoid the defaults so it can run beside other work. Every secret is a local placeholder.
# Options: SKIP_WEB=1 (no web build/preview), SKIP_RUST=1 (no toolgate/ingress; tools + ingress SSE unavailable),
#          TOOLGATE_STUB=1 with SKIP_RUST=1 (scripts/toolgate-stub.py: empty tool catalog so tool-less agents run),
#          TOOLGATE_BIN / INGRESS_BIN = use prebuilt binaries instead of cargo build,
#          CONTRACT_PORTS=1 (use the contract ports 8080/8081/8090/8070/9100/8088 instead of the offset defaults),
#          UV_PROJECT_ENVIRONMENT / CARGO_TARGET_DIR (reuse an existing venv / cargo target dir).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STACK_DIR="${STACK_DIR:-/tmp/agentloom-stack}"
if [ "${CONTRACT_PORTS:-0}" = 1 ]; then
  : "${API_PORT:=8080}" "${MCP_PORT:=8081}" "${TG_PORT:=8090}" "${ING_PORT:=8070}" "${WORKER_METRICS_PORT:=9100}" "${WEB_PORT:=8088}"
fi
PG_PORT="${PG_PORT:-55470}"
REDIS_PORT="${REDIS_PORT:-56370}"
API_PORT="${API_PORT:-18080}"
MCP_PORT="${MCP_PORT:-18081}"
TG_PORT="${TG_PORT:-18090}"
ING_PORT="${ING_PORT:-18070}"
WORKER_METRICS_PORT="${WORKER_METRICS_PORT:-19100}"
WEB_PORT="${WEB_PORT:-14174}"
HOST=127.0.0.1
WEB_ORIGIN="http://localhost:$WEB_PORT"

LOGS="$STACK_DIR/logs"; PIDS="$STACK_DIR/pids"
VENV="${UV_PROJECT_ENVIRONMENT:-$STACK_DIR/venv}"
export UV_PROJECT_ENVIRONMENT="$VENV" PYTHONPYCACHEPREFIX="$STACK_DIR/pycache" CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$STACK_DIR/target}"

# Local-only placeholders (not secrets).
SERVICE_TOKEN="dev-stack-service-token-change-me"
INTERNAL_TOKEN="dev-stack-internal-token-change-me"
JWT_SECRET="dev-stack-jwt-secret-change-me-at-least-32-bytes"
OWNER_PW="owner-test-only"; APP_PW="app-test-only"; DB=agentloom_dev
DB_URL="postgresql+asyncpg://agentloom_app:$APP_PW@$HOST:$PG_PORT/$DB"
MIG_URL="postgresql+asyncpg://agentloom_owner:$OWNER_PW@$HOST:$PG_PORT/$DB"
REDIS_URL="redis://$HOST:$REDIS_PORT/0"

log() { printf '\033[1;36m[dev-stack]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[dev-stack]\033[0m %s\n' "$*" >&2; exit 1; }

pg() { PGTEST_DIR="$STACK_DIR/pg" PGTEST_PORT="$PG_PORT" PGTEST_DB="$DB" bash "$ROOT/scripts/test-db.sh" "$@"; }

# Shared env for every Python process.
py_env() {
  export AL_ENV=local AL_LOG_JSON=false AL_LOG_LEVEL="${AL_LOG_LEVEL:-INFO}" \
    AL_DATABASE_URL="$DB_URL" AL_DATABASE_MIGRATION_URL="$MIG_URL" AL_APP_DB_PASSWORD="$APP_PW" \
    AL_REDIS_URL="$REDIS_URL" AL_TOOLGATE_URL="http://$HOST:$TG_PORT" AL_TOOLGATE_TOKEN="$SERVICE_TOKEN" \
    AL_AUTH_MODE=dev AL_JWT_SECRET="$JWT_SECRET" AL_INTERNAL_TOKEN="$INTERNAL_TOKEN" \
    AL_CORS_ORIGINS="$WEB_ORIGIN,http://127.0.0.1:$WEB_PORT" AL_LLM_DEFAULT_PROVIDER=mock AL_LLM_FALLBACK_PROVIDERS=mock \
    AL_WORKER_METRICS_PORT="$WORKER_METRICS_PORT" AL_APPROVAL_TTL_MINUTES="${AL_APPROVAL_TTL_MINUTES:-15}"
  # Real LLM providers: AL_LLM_ENV_FILE names a git-ignored file with e.g. AL_ANTHROPIC_API_KEY=...,
  # AL_LLM_DEFAULT_PROVIDER=anthropic, AL_LLM_FALLBACK_PROVIDERS= (empty: no silent mock fallback).
  if [ -n "${AL_LLM_ENV_FILE:-}" ]; then
    [ -f "$AL_LLM_ENV_FILE" ] || die "AL_LLM_ENV_FILE not found: $AL_LLM_ENV_FILE"
    set -a; . "$AL_LLM_ENV_FILE"; set +a
  fi
}

running() { [ -f "$PIDS/$1.pid" ] && kill -0 "$(cat "$PIDS/$1.pid")" 2>/dev/null; }

# start NAME CMD... : background process with its own log and pid file.
start() {
  local name=$1; shift
  if running "$name"; then log "$name already running (pid $(cat "$PIDS/$name.pid"))"; return; fi
  log "starting $name"
  if command -v setsid >/dev/null; then setsid "$@" >"$LOGS/$name.log" 2>&1 < /dev/null &
  else nohup "$@" >"$LOGS/$name.log" 2>&1 < /dev/null & fi   # macOS has no setsid
  echo $! >"$PIDS/$name.pid"
}

wait_http() { # NAME URL [SECONDS] [soft]  (soft: warn and stop the service instead of failing the stack)
  local name=$1 url=$2 secs=${3:-60} soft=${4:-}
  for _ in $(seq 1 "$((secs * 4))"); do
    if curl -fsS -o /dev/null "$url" 2>/dev/null; then log "$name ready: $url"; return 0; fi
    if [ -f "$PIDS/$name.pid" ] && ! running "$name"; then break; fi
    sleep 0.25
  done
  tail -n 20 "$LOGS/$name.log" >&2 || true
  if [ -n "$soft" ]; then
    log "WARNING: $name is not available ($url); continuing without it"
    running "$name" && kill "$(cat "$PIDS/$name.pid")" 2>/dev/null; rm -f "$PIDS/$name.pid"; return 0
  fi
  die "$name not ready (log: $LOGS/$name.log)"
}

rust_bin() { # NAME -> path of a built binary
  local name=$1 var
  var="$(echo "$name" | tr '[:lower:]' '[:upper:]')_BIN"
  if [ -n "${!var:-}" ]; then echo "${!var}"; return; fi
  if [ ! -x "$CARGO_TARGET_DIR/debug/$name" ]; then
    log "building $name (cargo, first time takes a few minutes)" >&2
    cargo build --quiet --manifest-path "$ROOT/services/$name/Cargo.toml" >&2
  fi
  echo "$CARGO_TARGET_DIR/debug/$name"
}

up() {
  mkdir -p "$LOGS" "$PIDS"
  command -v uv >/dev/null || die "uv is required"

  log "python env ($VENV)"
  (cd "$ROOT" && uv sync --frozen --quiet)
  py_env

  log "postgres 16 on :$PG_PORT"
  if [ -f "$STACK_DIR/pg/data/PG_VERSION" ] && pg status >/dev/null 2>&1; then log "postgres already running"; else pg start >/dev/null; fi

  log "migrations"
  (cd "$ROOT" && uv run --frozen alembic upgrade head >"$LOGS/migrate.log" 2>&1) || { tail -n 30 "$LOGS/migrate.log"; die "migration failed"; }
  pg app-login >/dev/null

  local rs; rs=$(command -v valkey-server || command -v redis-server || true)
  if [ -n "$rs" ]; then
    start redis "$rs" --port "$REDIS_PORT" --bind "$HOST" --save "" --appendonly no --dir "$STACK_DIR"
  else  # no Redis binary: in-memory Redis protocol server from the dev dependency fakeredis (dev only)
    log "redis-server not found: using fakeredis TcpFakeServer on :$REDIS_PORT"
    start redis "$VENV/bin/python" -c "from fakeredis import TcpFakeServer as S; S(('$HOST', $REDIS_PORT)).serve_forever()"
  fi
  for _ in $(seq 1 40); do nc -z "$HOST" "$REDIS_PORT" >/dev/null 2>&1 && break; sleep 0.25; done

  if [ "${SKIP_RUST:-0}" != 1 ]; then
    local tg ing; tg=$(rust_bin toolgate)
    start toolgate env TG_PORT="$TG_PORT" TG_SERVICE_TOKEN="$SERVICE_TOKEN" TG_LOG_FORMAT=pretty TG_HTTP_ALLOWLIST="" "$tg"
    wait_http toolgate "http://$HOST:$TG_PORT/healthz"
  fi

  if [ "${SKIP_RUST:-0}" = 1 ] && [ "${TOOLGATE_STUB:-0}" = 1 ]; then  # dev only: no tools, see the script
    start toolgate "$VENV/bin/python" "$ROOT/scripts/toolgate-stub.py" --port "$TG_PORT" --token "$SERVICE_TOKEN"
    wait_http toolgate "http://$HOST:$TG_PORT/healthz"
  fi

  start api "$VENV/bin/uvicorn" agentloom.api.main:app --host "$HOST" --port "$API_PORT" --no-access-log
  wait_http api "http://$HOST:$API_PORT/healthz"

  start worker "$VENV/bin/python" -m agentloom.worker
  wait_http worker "http://$HOST:$WORKER_METRICS_PORT/metrics" 60

  if [ "${SKIP_RUST:-0}" != 1 ] && [ -d "$ROOT/services/ingress" ]; then
    ing=$(rust_bin ingress)
    start ingress env ING_PORT="$ING_PORT" ING_API_URL="http://$HOST:$API_PORT" ING_SERVICE_TOKEN="$INTERNAL_TOKEN" \
      ING_REDIS_URL="$REDIS_URL" ING_CORS_ORIGINS="$WEB_ORIGIN,http://127.0.0.1:$WEB_PORT" ING_LOG_FORMAT=pretty "$ing"
    wait_http ingress "http://$HOST:$ING_PORT/healthz" 30 soft   # optional: the web app falls back to the API's SSE
  fi

  if [ -f "$ROOT/src/agentloom/mcp_server/main.py" ]; then
    start mcp "$VENV/bin/uvicorn" agentloom.mcp_server.main:app --host "$HOST" --port "$MCP_PORT" --no-access-log
    wait_http mcp "http://$HOST:$MCP_PORT/healthz" 30 soft
  fi

  if [ "${SKIP_WEB:-0}" != 1 ]; then web_up; fi
  write_env
  log "stack is up"; cat "$STACK_DIR/stack.env"
}

# Build the web app once (no VITE_* vars) and serve it with a runtime /config.js, like the nginx image does.
web_up() {
  local app="$STACK_DIR/web"
  mkdir -p "$app"
  log "web: copy + npm ci + build ($app)"
  WEB_SRC="${WEB_SRC:-$( [ -d "$ROOT/web" ] && echo "$ROOT/web" || dirname "$ROOT" )}"; tar -C "$WEB_SRC" --exclude=./backend --exclude=./agentloom-backend-only-* --exclude=./.git --exclude=node_modules --exclude=dist --exclude=test-results --exclude=playwright-report -cf - . | tar -C "$app" -xf -
  (cd "$app" && { [ -d node_modules ] || npm ci --no-audit --no-fund --silent; } && npx vite build --outDir "$app/dist" >"$LOGS/web-build.log" 2>&1) \
    || { tail -n 30 "$LOGS/web-build.log"; die "web build failed"; }
  local ing_url=""; running ingress && ing_url="http://localhost:$ING_PORT"
  local mcp_url=""; running mcp && mcp_url="http://localhost:$MCP_PORT/mcp"
  cat >"$app/dist/config.js" <<JS
window.__AGENTLOOM_CONFIG__ = {"apiUrl":"http://localhost:$API_PORT","ingressUrl":"$ing_url","mcpUrl":"$mcp_url","authMode":"dev"};
JS
  start web bash -c "cd '$app' && exec npx vite preview --outDir '$app/dist' --host 127.0.0.1 --port $WEB_PORT --strictPort"
  wait_http web "http://127.0.0.1:$WEB_PORT/config.js"
}

write_env() {
  cat >"$STACK_DIR/stack.env" <<ENV
STACK_DIR=$STACK_DIR
API_URL=http://localhost:$API_PORT
INGRESS_URL=$(running ingress && echo "http://localhost:$ING_PORT")
MCP_URL=$(running mcp && echo "http://localhost:$MCP_PORT/mcp")
TOOLGATE_URL=$(running toolgate && echo "http://$HOST:$TG_PORT")
WEB_URL=$(running web && echo "http://localhost:$WEB_PORT")
DATABASE_URL=$DB_URL
REDIS_URL=$REDIS_URL
ENV
}

down() {
  for name in web mcp ingress worker api toolgate redis; do
    if running "$name"; then
      log "stopping $name"; kill -TERM -- "-$(cat "$PIDS/$name.pid")" 2>/dev/null || kill "$(cat "$PIDS/$name.pid")" 2>/dev/null || true
      for _ in $(seq 1 40); do running "$name" || break; sleep 0.25; done
      running "$name" && kill -KILL -- "-$(cat "$PIDS/$name.pid")" 2>/dev/null || true
    fi
    rm -f "$PIDS/$name.pid"
  done
  [ -d "$STACK_DIR/pg/data" ] && { log "stopping postgres"; pg stop || true; }
}

status() {
  for name in redis toolgate api worker ingress mcp web; do
    if running "$name"; then echo "$name: running (pid $(cat "$PIDS/$name.pid"))"; else echo "$name: stopped"; fi
  done
  [ -d "$STACK_DIR/pg/data" ] && pg status | head -1 || echo "postgres: stopped"
}

case "${1:-}" in
  up|start) up ;;
  down|stop) down ;;
  status) status ;;
  env) cat "$STACK_DIR/stack.env" ;;
  *) echo "usage: $0 start|stop|status|env  (aliases: up, down)" >&2; exit 2 ;;
esac
