#!/usr/bin/env bash
# Validate every Kubernetes artefact: app chart (3 value sets), platform app-of-apps + its two small
# charts, Keycloak realm chart, Argo CD manifests, Kyverno policies (+ our chart against them), and every
# pinned upstream chart rendered with our values. Needs helm, kubeconform, kyverno, python3 + PyYAML.
# Usage (from backend/): bash deploy/scripts/validate-k8s.sh [--skip-fetch]
set -euo pipefail
cd "$(dirname "$0")/../.."
KUBE=1.35.0
export CHART_CACHE="${CHART_CACHE:-/tmp/agentloom-charts}" CRD_SCHEMAS="${CRD_SCHEMAS:-/tmp/agentloom-crd-schemas}"
kc() { kubeconform -strict -summary -kubernetes-version "$KUBE" \
  -schema-location "$CRD_SCHEMAS/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json" \
  -schema-location default "$@"; }

if [[ "${1:-}" != "--skip-fetch" ]]; then
  python3 deploy/scripts/platform_charts.py fetch --env prod
  python3 deploy/scripts/platform_charts.py fetch --env staging
fi
python3 deploy/scripts/platform_charts.py schemas --env staging

echo "== app chart"
for f in values.yaml values-staging.yaml values-prod.yaml; do
  helm lint deploy/helm/agentloom --strict --kube-version "$KUBE" -f "deploy/helm/agentloom/$f"
  helm template agentloom deploy/helm/agentloom --kube-version "$KUBE" -f "deploy/helm/agentloom/$f" | kc -
done
echo "== small charts (cluster config, data, keycloak realm)"
for c in deploy/platform/manifests/cluster deploy/platform/manifests/data deploy/keycloak; do
  helm lint "$c" --strict && helm template x "$c" | kc -
done
echo "== platform app-of-apps"
for e in staging prod; do
  helm lint deploy/platform --strict -f "deploy/platform/values-$e.yaml"
  helm template p deploy/platform -f "deploy/platform/values-$e.yaml" | kc -
done
echo "== Argo CD + Kyverno manifests"
kc deploy/argocd deploy/platform/manifests/kyverno/verify-images.yaml deploy/platform/manifests/kyverno/pod-security.yaml
kyverno test deploy/platform/manifests/kyverno/tests
helm template agentloom deploy/helm/agentloom --kube-version "$KUBE" -n agentloom-prod -f deploy/helm/agentloom/values-prod.yaml \
  | python3 -c 'import sys,yaml
docs=[d for d in yaml.safe_load_all(sys.stdin) if d and d["kind"] in ("Deployment","Rollout","Job")]
for d in docs:
    d["metadata"]["namespace"]="agentloom-prod"
    if d["kind"]=="Rollout": d.update(apiVersion="apps/v1", kind="Deployment"); d["spec"].pop("strategy", None)
yaml.safe_dump_all(docs, sys.stdout)' > "$CHART_CACHE/app-workloads.yaml"
kyverno apply deploy/platform/manifests/kyverno/pod-security.yaml --resource "$CHART_CACHE/app-workloads.yaml" \
  --values-file deploy/platform/manifests/kyverno/tests/values.yaml
echo "== upstream charts with our values"
for e in staging prod; do python3 deploy/scripts/platform_charts.py render --env "$e"; done
