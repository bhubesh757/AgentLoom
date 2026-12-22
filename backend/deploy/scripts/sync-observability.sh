#!/usr/bin/env bash
# Copy observability/ sources to where the deploy tooling reads them:
#  - Prometheus rules + Grafana dashboards -> deploy/helm/agentloom/files/ (Helm reads only chart files)
#  - OTel collector agent/gateway configs  -> deploy/platform/values.yaml (between BEGIN/END markers)
# Usage: deploy/scripts/sync-observability.sh [--check]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/observability"
DST="$ROOT/deploy/helm/agentloom/files"
PLAT="$ROOT/deploy/platform/values.yaml"
mkdir -p "$DST/rules" "$DST/dashboards"

# Print platform values with the collector configs re-embedded from observability/otel-collector.
render_platform() {
  python3 - "$PLAT" "$SRC/otel-collector" <<'PY'
import re, sys
plat, src = sys.argv[1], sys.argv[2]
text = open(plat).read()
for name in ("agent", "gateway"):
    body = "\n".join(l for l in open(f"{src}/{name}.yaml").read().splitlines() if not l.startswith("#")).strip("\n")
    body = "\n".join(("        " + l) if l else l for l in body.splitlines())
    pat = re.compile(rf"(      # BEGIN {name}\.yaml\n      config:\n).*?(\n      # END {name}\.yaml)", re.S)
    if not pat.search(text):
        sys.exit(f"markers for {name}.yaml missing in {plat}")
    text = pat.sub(lambda m: m.group(1) + body + m.group(2), text)
sys.stdout.write(text)
PY
}

if [[ "${1:-}" == "--check" ]]; then
  rc=0
  diff -r "$SRC/prometheus/rules" "$DST/rules" || rc=1
  diff -r "$SRC/grafana/dashboards" "$DST/dashboards" || rc=1
  diff <(render_platform) "$PLAT" || rc=1
  if (( rc )); then echo "::error::files drifted, run deploy/scripts/sync-observability.sh"; exit 1; fi
  echo "observability files in sync"; exit 0
fi
cp "$SRC"/prometheus/rules/*.yaml "$DST/rules/"
cp "$SRC"/grafana/dashboards/*.json "$DST/dashboards/"
tmp=$(mktemp); render_platform > "$tmp" && mv "$tmp" "$PLAT"
echo "synced rules + dashboards into $DST and collector configs into $PLAT"
