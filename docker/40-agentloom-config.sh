#!/bin/sh
# Writes /tmp/agentloom/config.js (runtime settings for the SPA) and csp.conf (Content-Security-Policy
# allowing the configured API, ingress and OIDC hosts). Run by the nginx image entrypoint before nginx starts.
set -eu
OUT=/tmp/agentloom
mkdir -p "$OUT"

# Only http(s) URLs without quotes/spaces are accepted; anything else is dropped (demo mode).
clean_url() {
  case "$1" in
    http://*|https://*) printf '%s' "$1" | tr -d '"\\ <>' | sed 's#/*$##' ;;
    *) printf '' ;;
  esac
}
origin_of() { printf '%s' "$1" | sed -E 's#^(https?://[^/]+).*#\1#'; }

API=$(clean_url "${AL_WEB_API_URL:-}")
ING=$(clean_url "${AL_WEB_INGRESS_URL:-}")
MCP=$(clean_url "${AL_WEB_MCP_URL:-}")
ISS=$(clean_url "${AL_WEB_OIDC_ISSUER:-}")
MODE=dev; [ "${AL_WEB_AUTH_MODE:-dev}" = "oidc" ] && MODE=oidc
CID=$(printf '%s' "${AL_WEB_OIDC_CLIENT_ID:-agentloom-web}" | tr -cd 'A-Za-z0-9._-')

cat > "$OUT/config.js" <<JS
window.__AGENTLOOM_CONFIG__ = {"apiUrl":"$API","ingressUrl":"$ING","mcpUrl":"$MCP","authMode":"$MODE","oidcIssuer":"$ISS","oidcClientId":"$CID"};
JS

CONNECT="'self'"
for u in "$API" "$ING" "$ISS"; do [ -n "$u" ] && CONNECT="$CONNECT $(origin_of "$u")"; done
FRAME="'self'"; [ -n "$ISS" ] && FRAME="$FRAME $(origin_of "$ISS")"
cat > "$OUT/csp.conf" <<CONF
add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src $CONNECT; frame-src $FRAME; frame-ancestors 'none'; base-uri 'self'; form-action 'self' $( [ -n "$ISS" ] && origin_of "$ISS" ); object-src 'none'" always;
CONF
echo "agentloom-web: api=${API:-<demo>} ingress=${ING:-<none>} auth=$MODE"
