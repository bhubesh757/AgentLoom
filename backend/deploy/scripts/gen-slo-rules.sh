#!/usr/bin/env bash
# Regenerate SLO recording + burn-rate alert rules from the Sloth spec, then sync into the chart.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/observability/prometheus/rules/slo-generated.yaml"
sloth generate -i "$ROOT/observability/slo/agentloom-slos.yaml" -o "$OUT"
sed -i '0,/^---$/{/^---$/d;/^$/d}' "$OUT"   # leading doc marker breaks embedding in PrometheusRule.spec
promtool check rules "$OUT"
bash "$ROOT/deploy/scripts/sync-observability.sh"
