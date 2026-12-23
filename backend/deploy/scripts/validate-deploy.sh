#!/usr/bin/env bash
# Offline checks for every deploy target. Run from anywhere: bash deploy/scripts/validate-deploy.sh
# Needs: helm, kubeconform; optional (skipped with a note when missing): docker compose, shellcheck,
# actionlint, hadolint, python3 + PyYAML.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
KUBE="${KUBE:-1.31.0}"
CHART=deploy/helm/agentloom
SCRATCH="$(mktemp -d)"; trap 'rm -rf "$SCRATCH"' EXIT
fails=0
ok()   { printf '  \033[32mPASS\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$*"; fails=$((fails + 1)); }
skip() { printf '  \033[33mSKIP\033[0m %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

kc() {
  kubeconform -strict -summary -kubernetes-version "$KUBE" -schema-location default \
    -schema-location "${CRD_SCHEMAS:-/tmp/agentloom-crd-schemas}/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json" \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' "$@"
}

# Secrets/domain for rendering only (random each run, never written to the repo).
rnd() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
cat > "$SCRATCH/test-secrets.yaml" <<YAML
global: { domain: agentloom.test }
secrets:
  jwtSecret: "$(rnd)"
  toolgateToken: "$(rnd)"
  internalToken: "$(rnd)"
  appDbPassword: "apppw$(rnd)"
  postgresPassword: "$(rnd)"
  valkeyPassword: "$(rnd)"
YAML
APP_PW=$(sed -n 's/.*appDbPassword: "\(.*\)"/\1/p' "$SCRATCH/test-secrets.yaml")
cat > "$SCRATCH/test-external.yaml" <<YAML
secrets:
  databaseUrl: "postgresql+asyncpg://agentloom_app:${APP_PW}@db.internal:5432/agentloom?ssl=require"
  databaseMigrationUrl: "postgresql+asyncpg://agentloom:$(rnd)@db.internal:5432/agentloom?ssl=require"
  redisUrl: "redis://:$(rnd)@cache.internal:6379/0"
valkey: { external: { address: "cache.internal:6379" } }
YAML
# Every optional CRD API, as Argo CD passes them on a cluster that has them.
ALL_APIS=(--api-versions external-secrets.io/v1/ExternalSecret --api-versions keda.sh/v1alpha1
  --api-versions monitoring.coreos.com/v1 --api-versions argoproj.io/v1alpha1/Rollout
  --api-versions gateway.networking.k8s.io/v1/HTTPRoute --api-versions gateway.envoyproxy.io/v1alpha1)

echo "== Helm chart: lint + template | kubeconform for every profile"
if have helm && have kubeconform; then
  # name|values files|extra args
  profiles=(
    "defaults (full platform, plain cluster)|-f $SCRATCH/test-secrets.yaml --set secrets.create=false|"
    "staging (k3s platform, all CRDs)|-f $CHART/values-staging.yaml --set global.domain=staging.agentloom.test|ALL"
    "prod (k3s platform, all CRDs)|-f $CHART/values-prod.yaml --set global.domain=agentloom.test|ALL"
    "prod (plain cluster: CRD fallbacks)|-f $CHART/values-prod.yaml --set global.domain=agentloom.test|"
    "kind|-f $CHART/values-kind.yaml -f $SCRATCH/test-secrets.yaml --set global.domain=localhost|"
    "k3s single server|-f $CHART/values-k3s.yaml -f $SCRATCH/test-secrets.yaml|"
    "k3s single server + KEDA/Prometheus|-f $CHART/values-k3s.yaml -f $SCRATCH/test-secrets.yaml|ALL"
    "eks|-f $CHART/values-eks.yaml -f $SCRATCH/test-secrets.yaml -f $SCRATCH/test-external.yaml|"
    "gke|-f $CHART/values-gke.yaml -f $SCRATCH/test-secrets.yaml -f $SCRATCH/test-external.yaml|ALL"
    "aks|-f $CHART/values-aks.yaml -f $SCRATCH/test-secrets.yaml -f $SCRATCH/test-external.yaml|"
    "aks + bundled data|-f $CHART/values-aks.yaml -f $SCRATCH/test-secrets.yaml --set postgres.mode=bundled --set valkey.mode=bundled|"
  )
  for p in "${profiles[@]}"; do
    IFS='|' read -r name files apis <<< "$p"
    extra=(); [[ "$apis" == ALL ]] && extra=("${ALL_APIS[@]}")
    # shellcheck disable=SC2086
    if ! out=$(helm lint "$CHART" --strict --kube-version "$KUBE" $files 2>&1); then bad "helm lint: $name"; echo "$out" | tail -5; continue; fi
    # shellcheck disable=SC2086
    if ! helm template agentloom "$CHART" -n agentloom --kube-version "$KUBE" $files ${extra[@]+"${extra[@]}"} > "$SCRATCH/out.yaml" 2> "$SCRATCH/err"; then
      bad "helm template: $name"; tail -3 "$SCRATCH/err"; continue
    fi
    n=$(grep -c '^kind:' "$SCRATCH/out.yaml")
    if res=$(kc "$SCRATCH/out.yaml" 2>&1); then ok "$name: lint + $n resources valid ($(echo "$res" | tail -1 | sed 's/^Summary: //'))"
    else bad "kubeconform: $name"; echo "$res" | grep -v ' is valid' | tail -8; fi
  done
  echo "== Helm chart: guards must refuse unsafe input"
  expect_fail() {  # name, grep pattern, args...
    local name="$1" pat="$2"; shift 2
    if out=$(helm template x "$CHART" --kube-version "$KUBE" "$@" 2>&1); then bad "guard did not fire: $name"
    elif grep -q "$pat" <<< "$out"; then ok "refuses $name"
    else bad "guard $name: unexpected error: $(tail -1 <<< "$out")"; fi
  }
  expect_fail "a missing domain" "global.domain is required" -f "$CHART/values-kind.yaml" -f "$SCRATCH/test-secrets.yaml" --set global.domain=
  expect_fail "an example.com domain" "is a placeholder" -f "$CHART/values-prod.yaml"
  expect_fail "a change-me secret" "looks like a placeholder" -f "$CHART/values-kind.yaml" -f "$SCRATCH/test-secrets.yaml" --set secrets.toolgateToken=change-me-toolgate-token
  expect_fail "a short secret" "shorter than 24" -f "$CHART/values-kind.yaml" -f "$SCRATCH/test-secrets.yaml" --set secrets.jwtSecret=abc
  expect_fail "a missing secret" "secrets.internalToken is required" -f "$CHART/values-kind.yaml" -f "$SCRATCH/test-secrets.yaml" --set secrets.internalToken=
  expect_fail "dev auth in prod" "authMode must be oidc" -f "$CHART/values-prod.yaml" --set global.domain=agentloom.test --set config.authMode=dev
  expect_fail "gateway + ingress together" "not both" -f "$CHART/values-k3s.yaml" -f "$SCRATCH/test-secrets.yaml" --set gateway.enabled=true
  expect_fail "a db URL without the app password" "must use the agentloom_app role" -f "$CHART/values-eks.yaml" -f "$SCRATCH/test-secrets.yaml" -f "$SCRATCH/test-external.yaml" --set secrets.databaseUrl=postgresql+asyncpg://agentloom_app:other@db:5432/agentloom
  if helm template x "$CHART" --kube-version "$KUBE" -f "$CHART/values-kind.yaml" --set global.domain=localhost --set global.allowInsecureDefaults=true \
       --set secrets.toolgateToken=change-me --set secrets.internalToken=change-me --set secrets.appDbPassword=change-me \
       --set secrets.postgresPassword=change-me --set secrets.valkeyPassword=change-me --set secrets.jwtSecret=change-me >/dev/null 2>&1; then
    ok "allowInsecureDefaults=true lets a dev install use placeholders"
  else bad "allowInsecureDefaults=true did not allow placeholders"; fi
else
  skip "helm/kubeconform not installed"
fi

echo "== Add-on charts (edge Gateway + certificates, Keycloak realm, Keycloak values)"
if have helm && have kubeconform; then
  if helm lint deploy/k8s-addons/edge --strict --set domain=agentloom.test --set acmeEmail=ops@agentloom.test >/dev/null \
     && res=$(helm template e deploy/k8s-addons/edge -n envoy-gateway-system --set domain=agentloom.test --set acmeEmail=ops@agentloom.test | kc - 2>&1); then
    ok "deploy/k8s-addons/edge ($(echo "$res" | tail -1 | sed 's/^Summary: //'))"
  else bad "deploy/k8s-addons/edge"; fi
  if res=$(helm template r deploy/keycloak --set demoUsers=false --set 'webRedirectUris[0]=https://app.agentloom.test/*' | kc - 2>&1); then ok "deploy/keycloak realm chart"; else bad "deploy/keycloak realm chart: $res"; fi
  KCX="${KEYCLOAKX_CHART:-/tmp/devops2/idx/charts/keycloakx-7.4.1.tgz}"
  if [[ -f "$KCX" ]]; then
    if res=$(helm template keycloak "$KCX" -n keycloak -f deploy/keycloak/keycloakx-values.yaml --set agentloomDomain=agentloom.test \
         --set database.hostname=db.internal --kube-version "$KUBE" | kc - 2>&1); then ok "keycloakx 7.4.1 + deploy/keycloak/keycloakx-values.yaml"
    else bad "keycloakx values: $res"; fi
  else skip "keycloakx chart not cached (set KEYCLOAKX_CHART=<path to keycloakx-7.4.1.tgz>)"; fi
fi

echo "== Argo CD manifests"
if have kubeconform; then
  if res=$(kc deploy/argocd 2>&1); then ok "deploy/argocd ($(echo "$res" | tail -1 | sed 's/^Summary: //'))"; else bad "deploy/argocd"; echo "$res" | tail -5; fi
fi

echo "== Docker Compose"
if docker compose version >/dev/null 2>&1; then
  ENV_FILE="$SCRATCH/.env" bash scripts/gen-secrets.sh >/dev/null
  for prof in "" keycloak observability ollama full; do
    if docker compose --env-file "$SCRATCH/.env" -f compose.yaml ${prof:+--profile $prof} config --quiet 2>"$SCRATCH/err"; then ok "compose config (profile: ${prof:-default})"
    else bad "compose config (profile: ${prof:-default})"; tail -3 "$SCRATCH/err"; fi
  done
  f=deploy/vps/compose.vps.yaml
  if [[ -f "$f" ]]; then
    if AL_DOMAIN=agentloom.test ACME_EMAIL=ops@agentloom.test docker compose --env-file "$SCRATCH/.env" -f compose.yaml -f "$f" --profile keycloak config --quiet 2>"$SCRATCH/err"; then ok "compose config + $f"
    else bad "compose config + $f"; tail -3 "$SCRATCH/err"; fi
  fi
  if [[ $(env -i PATH="$PATH" HOME="$HOME" docker compose -f compose.yaml config --quiet 2>&1) == *"gen-secrets"* ]]; then ok "compose refuses to start without generated secrets"
  else bad "compose started without secrets"; fi
else
  skip "docker compose plugin not installed"
fi
if have python3 && python3 -c 'import yaml' 2>/dev/null; then
  if python3 deploy/scripts/check_compose.py compose.yaml; then ok "compose cross-check (Dockerfiles, ports, env, mounts)"; else bad "compose cross-check"; fi
  if [[ -f ../render.yaml ]]; then
    if python3 deploy/scripts/check_render.py ../render.yaml; then ok "render.yaml cross-check"; else bad "render.yaml cross-check"; fi
  fi
fi

echo "== Shell, workflows, Dockerfiles"
if have shellcheck; then
  # DevOps-owned scripts, warnings and errors (teammates' dev-stack scripts are linted in their own area).
  mine=(scripts/up.sh scripts/gen-secrets.sh scripts/kind-up.sh deploy/scripts/*.sh)
  [[ -d deploy/vps ]] && mine+=(deploy/vps/*.sh)
  if shellcheck -x -S warning "${mine[@]}"; then ok "shellcheck (${#mine[@]} scripts)"; else bad "shellcheck"; fi
else skip "shellcheck not installed"; fi
if have actionlint; then
  if actionlint .github/workflows/*.yml; then ok "actionlint"; else bad "actionlint"; fi
else skip "actionlint not installed"; fi
if have hadolint; then
  for d in deploy/docker/Dockerfile.python services/toolgate/Dockerfile services/ingress/Dockerfile web/Dockerfile; do
    if hadolint --config .hadolint.yaml "$d"; then ok "hadolint $d"; else bad "hadolint $d"; fi
  done
else skip "hadolint not installed"; fi

echo
if [[ $fails -eq 0 ]]; then echo "ALL CHECKS PASSED"; else echo "$fails CHECK(S) FAILED"; exit 1; fi
