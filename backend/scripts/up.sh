#!/usr/bin/env bash
# One command to run all of AgentLoom on this machine with Docker Compose (compose.yaml).
#
#   scripts/up.sh                         # build + start the app (postgres, valkey, migrate, toolgate,
#                                         # api, worker, mcp, ingress, web), wait until healthy, print URLs
#   scripts/up.sh --with observability    # also Prometheus/Grafana/Loki/Tempo + OTel tracing on
#   scripts/up.sh --with keycloak,ollama  # any of: keycloak observability ollama full
#   scripts/up.sh --no-build              # reuse images already built/pulled
#   scripts/up.sh down | status | logs [service] | clean   (clean = also delete data volumes)
#
# Needs Docker with the Compose v2 plugin (`docker compose version`) and curl.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
say() { printf '\033[1;36m[agentloom]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[agentloom]\033[0m %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || die "docker not found. Install Docker Engine or Docker Desktop first."
docker compose version >/dev/null 2>&1 || die "the Docker Compose v2 plugin is missing (docker compose version)."
command -v curl >/dev/null || die "curl not found."

cmd="up"; with=""; build="--build"; timeout="${UP_TIMEOUT:-600}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    up|down|status|logs|clean) cmd="$1" ;;
    --with) with="${2:-}"; shift ;;
    --with=*) with="${1#--with=}" ;;
    --no-build) build="" ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) [[ "$cmd" == "logs" ]] && break; die "unknown option: $1" ;;
  esac
  shift
done

profiles=""
IFS=',' read -r -a wanted <<< "$with"
for p in "${wanted[@]}"; do
  case "$p" in
    "") ;;
    keycloak|observability|ollama|full) profiles="${profiles:+$profiles,}$p" ;;
    *) die "unknown profile '$p' (keycloak, observability, ollama, full)" ;;
  esac
done
export COMPOSE_PROFILES="$profiles"
if [[ ",$profiles," == *",observability,"* || ",$profiles," == *",full,"* ]]; then
  # Shell env beats .env: turn tracing on only when the collector runs.
  export AL_OTEL_EXPORTER_OTLP_ENDPOINT="${AL_OTEL_EXPORTER_OTLP_ENDPOINT:-http://otel-collector:4318}"
  export TG_OTEL_EXPORTER_OTLP_ENDPOINT="${TG_OTEL_EXPORTER_OTLP_ENDPOINT:-http://otel-collector:4317}"
  export ING_OTEL_EXPORTER_OTLP_ENDPOINT="${ING_OTEL_EXPORTER_OTLP_ENDPOINT:-http://otel-collector:4317}"
fi

case "$cmd" in
  down)   docker compose --profile '*' down; exit 0 ;;
  clean)  docker compose --profile '*' down -v; say "containers and data volumes removed"; exit 0 ;;
  status) docker compose --profile '*' ps -a; exit 0 ;;
  logs)   docker compose --profile '*' logs -f --tail=200 "$@"; exit 0 ;;
esac

if [[ ! -f .env ]]; then
  say "no .env yet: generating one with random secrets (scripts/gen-secrets.sh)"
  bash scripts/gen-secrets.sh
fi
# shellcheck source=/dev/null
set -a; . ./.env; set +a

say "starting (profiles: ${profiles:-none}) ... the first build takes 5-15 minutes"
# shellcheck disable=SC2086
docker compose up -d $build --remove-orphans

wait_http() {  # name url
  local name="$1" url="$2" t=0
  until curl -fsS -o /dev/null --max-time 3 "$url"; do
    t=$((t + 3)); [[ $t -ge $timeout ]] && { docker compose ps -a; die "$name not healthy after ${timeout}s: docker compose logs $name"; }
    sleep 3
  done
  say "ok  $name  $url"
}

# migrate is a one-shot job: it must exit 0 before the app services start.
t=0
while :; do
  state=$(docker compose ps -a --format '{{.State}} {{.ExitCode}}' migrate 2>/dev/null || true)
  case "$state" in
    "exited 0"*) say "ok  migrate (alembic upgrade head)"; break ;;
    exited*) docker compose logs --tail=50 migrate; die "migration failed (see logs above)" ;;
  esac
  t=$((t + 3)); [[ $t -ge $timeout ]] && die "migrate did not finish in ${timeout}s"
  sleep 3
done

wait_http api     "http://127.0.0.1:${API_PORT:-8080}/healthz"
wait_http ingress "http://127.0.0.1:${INGRESS_PORT:-8070}/healthz"
wait_http mcp     "http://127.0.0.1:${MCP_PORT:-8081}/healthz"
wait_http web     "http://127.0.0.1:${WEB_PORT:-8088}/healthz"
if curl -fsS --max-time 5 "http://127.0.0.1:${API_PORT:-8080}/readyz" >/dev/null; then
  say "ok  api /readyz (database + valkey + toolgate reachable)"
else
  say "WARN api /readyz not ready yet: docker compose logs api toolgate"
fi

cat <<TXT

  AgentLoom is running.
    Web app     http://localhost:${WEB_PORT:-8088}
    API docs    http://localhost:${API_PORT:-8080}/docs
    MCP server  http://localhost:${MCP_PORT:-8081}/mcp
    Ingress     http://localhost:${INGRESS_PORT:-8070}  (webhooks /hooks/<id>, live run events)
TXT
[[ -n "$profiles" ]] && cat <<TXT
    Grafana     http://localhost:3000  (admin / GF_SECURITY_ADMIN_PASSWORD in .env)   [observability]
    Keycloak    http://localhost:8180  (admin / KC_ADMIN_PASSWORD in .env)            [keycloak]
TXT
cat <<TXT

  Try it:  curl -s -X POST localhost:${API_PORT:-8080}/v1/auth/dev-token -H 'content-type: application/json' \\
             -d '{"tenant_name":"demo","email":"me@localhost","role":"owner"}'
  Stop:    make down        Logs: scripts/up.sh logs api        Delete data: make clean
TXT
