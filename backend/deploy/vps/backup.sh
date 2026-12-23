#!/usr/bin/env bash
# Nightly backup of the single-VPS install: one pg_dump per database (custom format, compressed),
# kept for $KEEP_DAYS days in $BACKUP_DIR. Copy that folder off the server too (restic/rclone to object
# storage, or another machine); a backup on the same disk does not survive losing the server.
#
#   sudo /opt/agentloom/deploy/vps/backup.sh            # run now
#   sudo /opt/agentloom/deploy/vps/backup.sh restore <file.dump> [database]   # restore (stops the app first)
set -euo pipefail
DIR="${AGENTLOOM_DIR:-/opt/agentloom}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/agentloom}"
KEEP_DAYS="${KEEP_DAYS:-14}"
DATABASES=(agentloom keycloak)
cd "$DIR"
dc() { docker compose -f compose.yaml -f deploy/vps/compose.vps.yaml --profile keycloak "$@"; }
stamp=$(date -u +%Y%m%dT%H%M%SZ)

if [[ "${1:-}" == "restore" ]]; then
  file="${2:?usage: backup.sh restore <file.dump> [database]}"; db="${3:-agentloom}"
  [[ -f "$file" ]] || { echo "no such file: $file" >&2; exit 1; }
  echo "Restoring $file into database '$db'. The app is stopped during the restore."
  dc stop api worker mcp ingress web keycloak caddy
  dc exec -T postgres pg_restore -U agentloom -d "$db" --clean --if-exists --no-owner < "$file"
  dc up -d
  echo "restore done; check: curl -fsS https://api.\$AL_DOMAIN/healthz"
  exit 0
fi

install -d -m 700 "$BACKUP_DIR"
for db in "${DATABASES[@]}"; do
  out="$BACKUP_DIR/${db}-${stamp}.dump"
  if dc exec -T postgres pg_dump -U agentloom -Fc "$db" > "$out.tmp"; then
    mv "$out.tmp" "$out"; chmod 600 "$out"
    echo "$(date -u +%FT%TZ) ok $out ($(du -h "$out" | cut -f1))"
  else
    rm -f "$out.tmp"; echo "$(date -u +%FT%TZ) FAILED pg_dump $db" >&2; exit 1
  fi
done
find "$BACKUP_DIR" -name '*.dump' -mtime +"$KEEP_DAYS" -delete
