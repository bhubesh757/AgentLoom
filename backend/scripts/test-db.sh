#!/usr/bin/env bash
# Throwaway Postgres 16 for integration tests. Never touches port 5432.
#   scripts/test-db.sh start   # init (first time) + start, create roles and an empty database
#   scripts/test-db.sh stop | status | url | reset
# Env: PGTEST_DIR (default /tmp/pyapi/pg), PGTEST_PORT (default 55433), PG_BIN (default /usr/lib/postgresql/16/bin)
set -euo pipefail
PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
DIR="${PGTEST_DIR:-/tmp/pyapi/pg}"
PORT="${PGTEST_PORT:-55433}"
DB="${PGTEST_DB:-agentloom_test}"
DATA="$DIR/data"
SOCK="$DIR/sock"
OWNER_PW="owner-test-only"
APP_PW="app-test-only"

# initdb/pg_ctl refuse to run as root: drop to the 'postgres' OS user when needed.
AS=()
if [ "$(id -u)" = "0" ]; then AS=(runuser -u "${PG_OS_USER:-postgres}" --); fi

psql_su() { "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -p "$PORT" -U postgres "$@"; }

start() {
  mkdir -p "$DIR" "$SOCK"
  if [ "${#AS[@]}" -gt 0 ]; then chown -R "${PG_OS_USER:-postgres}" "$DIR"; fi
  if [ ! -f "$DATA/PG_VERSION" ]; then
    ${AS[@]+"${AS[@]}"} "$PG_BIN/initdb" -D "$DATA" -U postgres --auth-local=trust --auth-host=scram-sha-256 -E UTF8 --no-locale >/dev/null
  fi
  if ! ${AS[@]+"${AS[@]}"} "$PG_BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
    ${AS[@]+"${AS[@]}"} "$PG_BIN/pg_ctl" -D "$DATA" -l "$DIR/postgres.log" -w -t 30 \
      -o "-p $PORT -k $SOCK -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off" start >/dev/null
  fi
  psql_su -d postgres <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentloom_owner') THEN
    CREATE ROLE agentloom_owner LOGIN CREATEROLE PASSWORD '$OWNER_PW';
  END IF;
END \$\$;
SQL
  reset
}

reset() {
  psql_su -d postgres -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)"
  psql_su -d postgres -c "CREATE DATABASE $DB OWNER agentloom_owner"
  url
}

# Called after migrations: the migration creates agentloom_app NOLOGIN; tests give it a login.
app_login() { psql_su -d postgres -c "ALTER ROLE agentloom_app LOGIN PASSWORD '$APP_PW'"; }

url() {
  echo "AL_DATABASE_MIGRATION_URL=postgresql+asyncpg://agentloom_owner:$OWNER_PW@127.0.0.1:$PORT/$DB"
  echo "AL_DATABASE_URL=postgresql+asyncpg://agentloom_app:$APP_PW@127.0.0.1:$PORT/$DB"
}

stop() { ${AS[@]+"${AS[@]}"} "$PG_BIN/pg_ctl" -D "$DATA" -m fast stop >/dev/null 2>&1 || true; }
status() { ${AS[@]+"${AS[@]}"} "$PG_BIN/pg_ctl" -D "$DATA" status; }

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  reset) reset ;;
  url) url ;;
  app-login) app_login ;;
  *) echo "usage: $0 start|stop|status|reset|url|app-login" >&2; exit 2 ;;
esac
