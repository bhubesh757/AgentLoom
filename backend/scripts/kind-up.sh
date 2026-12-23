#!/usr/bin/env bash
# Local Kubernetes quickstart: a kind cluster + AgentLoom from the Helm chart (profile values-kind.yaml).
#
#   scripts/kind-up.sh              # create cluster "agentloom", build + load images, helm install, wait
#   scripts/kind-up.sh --pull       # use images from the registry (global.imageRegistry) instead of building
#   scripts/kind-up.sh forward      # port-forward web 8088, api 8080, ingress 8070, mcp 8081 (Ctrl-C stops)
#   scripts/kind-up.sh status | down
#
# Needs: docker, kind (https://kind.sigs.k8s.io), kubectl, helm 3.14+. k3d users: create the cluster with
# `k3d cluster create agentloom`, then run this script with KIND=0 (images are imported with k3d).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
CLUSTER="${CLUSTER:-agentloom}"
NS="${NS:-agentloom}"
RELEASE="${RELEASE:-agentloom}"
KIND="${KIND:-1}"
CHART=deploy/helm/agentloom
SECRETS=.secrets/kind-values.yaml
say() { printf '\033[1;36m[kind-up]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[kind-up]\033[0m %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "$1 not found: $2"; }

cmd="${1:-up}"; pull=0
[[ "$cmd" == "--pull" ]] && { pull=1; cmd=up; }

case "$cmd" in
  down)
    if [[ "$KIND" == 1 ]]; then kind delete cluster --name "$CLUSTER"; else k3d cluster delete "$CLUSTER"; fi
    exit 0 ;;
  status)
    kubectl -n "$NS" get pods,svc,jobs,statefulsets; exit 0 ;;
  forward)
    say "forwarding web :8088, api :8080, ingress :8070, mcp :8081 (Ctrl-C to stop)"
    trap 'kill 0' EXIT
    for p in web:8088 api:8080 ingress:8070 mcp:8081; do
      kubectl -n "$NS" port-forward "svc/$RELEASE-${p%%:*}" "${p#*:}:${p#*:}" >/dev/null &
    done
    wait; exit 0 ;;
  up) ;;
  *) die "usage: scripts/kind-up.sh [up|--pull|forward|status|down]" ;;
esac

need docker "https://docs.docker.com/get-docker/"
need kubectl "https://kubernetes.io/docs/tasks/tools/"
need helm "https://helm.sh/docs/intro/install/"
if [[ "$KIND" == 1 ]]; then
  need kind "https://kind.sigs.k8s.io/docs/user/quick-start/#installation"
  if ! grep -qx "$CLUSTER" <<< "$(kind get clusters 2>/dev/null)"; then
    say "creating kind cluster '$CLUSTER' (1-2 minutes)"
    kind create cluster --name "$CLUSTER" --wait 120s
  fi
  kubectl config use-context "kind-$CLUSTER" >/dev/null
else
  need k3d "https://k3d.io"
  kubectl config use-context "k3d-$CLUSTER" >/dev/null
fi

# 1) images
helm_img_args=()
if [[ $pull == 0 ]]; then
  say "building images (first time 5-15 minutes)"
  docker build -t agentloom/python:local -f deploy/docker/Dockerfile.python .
  docker build -t agentloom/toolgate:local services/toolgate
  docker build -t agentloom/ingress:local services/ingress
  docker build -t agentloom/web:local web
  for i in python toolgate ingress web; do
    if [[ "$KIND" == 1 ]]; then kind load docker-image "agentloom/$i:local" --name "$CLUSTER"
    else k3d image import "agentloom/$i:local" -c "$CLUSTER"; fi
  done
else
  helm_img_args=(--set global.imageRegistry=ghcr.io/bhubesh757/agentloom
    --set image.python.tag="${IMAGE_TAG:-main}" --set image.toolgate.tag="${IMAGE_TAG:-main}"
    --set image.ingress.tag="${IMAGE_TAG:-main}" --set image.web.tag="${IMAGE_TAG:-main}")
fi

# 2) secrets (generated once, git-ignored)
if [[ ! -f "$SECRETS" ]]; then
  mkdir -p .secrets && chmod 700 .secrets
  ( umask 077; bash scripts/gen-secrets.sh --helm > "$SECRETS" )
  say "generated $SECRETS"
fi

# 3) install
say "helm upgrade --install $RELEASE (namespace $NS)"
helm upgrade --install "$RELEASE" "$CHART" -n "$NS" --create-namespace \
  -f "$CHART/values-kind.yaml" -f "$SECRETS" ${helm_img_args[@]+"${helm_img_args[@]}"} --wait --wait-for-jobs --timeout 15m

kubectl -n "$NS" get pods
cat <<TXT

  Installed. Open it with port-forwards (keep this running in a second terminal):
    scripts/kind-up.sh forward
  then: web http://localhost:8088   api http://localhost:8080/healthz   docs http://localhost:8080/docs
  Remove: scripts/kind-up.sh down
TXT
