#!/bin/sh
# PaaS adapter for the Python image (Render, Railway, Fly, Heroku-style platforms), installed as
# /usr/local/bin/paas-env. Turns the variables such platforms inject into the AL_* settings, then runs
# the given command:   paas-env uvicorn agentloom.api.main:app --host 0.0.0.0 --port 8080
#
#   PAAS_DATABASE_URL   owner connection string (postgres:// or postgresql://) -> AL_DATABASE_MIGRATION_URL
#                       and, unless AL_DATABASE_URL is already set:
#                         AL_APP_DB_PASSWORD set   -> AL_DATABASE_URL as role agentloom_app (RLS role separation)
#                         AL_APP_DB_PASSWORD unset -> AL_DATABASE_URL = owner URL (single role; see docs/deploy/render.md)
#   TOOLGATE_HOSTPORT   host:port of a private toolgate service -> AL_TOOLGATE_URL=http://host:port
# Nothing is printed: values contain passwords.
set -eu
if [ -n "${PAAS_DATABASE_URL:-}" ]; then
  owner=$(printf '%s' "$PAAS_DATABASE_URL" | sed -E 's#^postgres(ql)?(\+[a-z]+)?://#postgresql+asyncpg://#')
  export AL_DATABASE_MIGRATION_URL="${AL_DATABASE_MIGRATION_URL:-$owner}"
  if [ -z "${AL_DATABASE_URL:-}" ]; then
    if [ -n "${AL_APP_DB_PASSWORD:-}" ]; then
      AL_DATABASE_URL=$(printf '%s' "$owner" | sed -E "s#://[^@]*@#://agentloom_app:${AL_APP_DB_PASSWORD}@#")
    else
      AL_DATABASE_URL="$owner"
    fi
    export AL_DATABASE_URL
  fi
fi
if [ -n "${TOOLGATE_HOSTPORT:-}" ] && [ -z "${AL_TOOLGATE_URL:-}" ]; then
  export AL_TOOLGATE_URL="http://${TOOLGATE_HOSTPORT}"
fi
exec "$@"
