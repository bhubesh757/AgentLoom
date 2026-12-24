#!/usr/bin/env bash
# Set up AgentLoom on ONE Linux server (Ubuntu 22.04/24.04 or Debian 12) with Docker Compose + Caddy.
# Run as root from the repo checkout in /opt/agentloom:
#   sudo AL_DOMAIN=agentloom.mycompany.com ACME_EMAIL=you@mycompany.com deploy/vps/install.sh
# What it does (safe to run again):
#   1. checks Docker + the Compose plugin, opens the firewall for 22/80/443 if ufw is present
#   2. writes .env with random secrets (scripts/gen-secrets.sh) and your domain/e-mail, prod mode
#   3. writes the Keycloak realm for your domain (deploy/vps/.generated/, no demo user)
#   4. installs the systemd unit (start at boot) and the nightly backup cron job, then starts everything
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$DIR"
say() { printf '\033[1;36m[install]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[install]\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root (sudo)"
[[ "$DIR" == /opt/agentloom ]] || say "note: the systemd unit expects /opt/agentloom (repo is in $DIR)"
: "${AL_DOMAIN:?set AL_DOMAIN, e.g. AL_DOMAIN=agentloom.mycompany.com}"
: "${ACME_EMAIL:?set ACME_EMAIL (Lets Encrypt account e-mail)}"
[[ "$AL_DOMAIN" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || die "AL_DOMAIN '$AL_DOMAIN' does not look like a domain"
case "$AL_DOMAIN" in *example.com|*example.org|*example.net) die "use your real domain, not $AL_DOMAIN";; esac
command -v docker >/dev/null || die "Docker missing: curl -fsSL https://get.docker.com | sh"
docker compose version >/dev/null 2>&1 || die "Docker Compose plugin missing: apt-get install docker-compose-plugin"
command -v python3 >/dev/null || die "python3 missing: apt-get install python3"

# 1) firewall
if command -v ufw >/dev/null; then
  ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
  say "ufw: 22, 80, 443 allowed (enable with 'ufw enable' if it is off)"
fi

# 2) .env
if [[ ! -f .env ]]; then
  AL_DOMAIN="$AL_DOMAIN" bash scripts/gen-secrets.sh
fi
setenv() {  # key value: replace or append in .env
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi
}
setenv AL_DOMAIN "$AL_DOMAIN"
setenv ACME_EMAIL "$ACME_EMAIL"
setenv AL_ENV prod
setenv AL_AUTH_MODE oidc
chmod 600 .env
say ".env ready (prod mode, domain $AL_DOMAIN)"

# 3) realm for this domain
mkdir -p deploy/vps/.generated
python3 - "$AL_DOMAIN" <<'PY'
import json, sys
d = sys.argv[1]
r = json.load(open("deploy/keycloak/realm-agentloom.json"))
r.pop("users", None)                      # no demo user on a public server
r["sslRequired"] = "external"
for c in r["clients"]:
    if c["clientId"] == "agentloom-web":
        c["rootUrl"] = f"https://app.{d}"
        c["redirectUris"] = [f"https://app.{d}/*"]
        c["webOrigins"] = [f"https://app.{d}"]
        c.setdefault("attributes", {})["post.logout.redirect.uris"] = f"https://app.{d}/*"
    if c["clientId"] == "grafana":
        c["redirectUris"] = [f"https://grafana.{d}/login/generic_oauth"]
json.dump(r, open("deploy/vps/.generated/realm-agentloom.json", "w"), indent=2)
PY
chmod 644 deploy/vps/.generated/realm-agentloom.json
say "Keycloak realm written for app.$AL_DOMAIN"

# 4) systemd + backups
sed "s|/opt/agentloom|$DIR|g" deploy/vps/agentloom.service > /etc/systemd/system/agentloom.service
sed "s|/opt/agentloom|$DIR|g" deploy/vps/agentloom-backup.cron > /etc/cron.d/agentloom-backup
chmod 644 /etc/cron.d/agentloom-backup; chmod 755 deploy/vps/backup.sh
systemctl daemon-reload
say "building images (first time 5-15 minutes) ..."
COMPOSE_PROFILES=keycloak docker compose -f compose.yaml -f deploy/vps/compose.vps.yaml build
systemctl enable --now agentloom.service
say "started. Check: systemctl status agentloom; docker compose -f compose.yaml -f deploy/vps/compose.vps.yaml ps"
cat <<TXT

  DNS: point these A/AAAA records at this server's public IP (Caddy gets certificates once they resolve):
    app.$AL_DOMAIN  api.$AL_DOMAIN  mcp.$AL_DOMAIN  auth.$AL_DOMAIN
  Then: curl -fsS https://api.$AL_DOMAIN/healthz   and open https://app.$AL_DOMAIN
  Keycloak admin: https://auth.$AL_DOMAIN/admin  (user admin, password KC_ADMIN_PASSWORD in $DIR/.env)
  Backups: nightly to /var/backups/agentloom (deploy/vps/backup.sh); copy them off the server.
TXT
