# kind / k3d: Kubernetes on your laptop

The real Helm chart on a throwaway local cluster (profile `values-kind.yaml`): bundled Postgres 16 + Valkey, one replica of each service, dev sign-in, mock LLM. Same ports as compose through `kubectl port-forward`.

## Prerequisites
```bash
docker version                 # Docker running (kind runs Kubernetes nodes as containers)
kind version                   # kind v0.24+  https://kind.sigs.k8s.io/docs/user/quick-start/#installation
kubectl version --client       # v1.30+
helm version --short           # v3.14+
```
8 GB RAM free.

## Steps
1. From the repo root:
   ```bash
   make kind-up                  # = bash scripts/kind-up.sh
   ```
   It creates cluster `agentloom`, builds the 4 images and loads them into the cluster (5-15 min the first time), generates `.secrets/kind-values.yaml` (random secrets, git-ignored), and runs
   `helm upgrade --install agentloom deploy/helm/agentloom -n agentloom -f values-kind.yaml -f .secrets/kind-values.yaml --wait --wait-for-jobs`.
   Expected end: a pod list where every pod is `Running` (1/1) and `agentloom-migrate-1` is `Completed`. The api/worker pods may show 1-2 restarts: they start before the migration job finishes (normal for bundled Postgres).
2. In a second terminal, open the ports:
   ```bash
   bash scripts/kind-up.sh forward
   ```
3. Use images from GitHub instead of building (after release.yml has run and the packages are public):
   ```bash
   IMAGE_TAG=main bash scripts/kind-up.sh --pull
   ```
k3d instead of kind: `k3d cluster create agentloom` then `KIND=0 bash scripts/kind-up.sh`.

## Check it works
```bash
kubectl -n agentloom get pods                      # all Running, migrate Completed
curl -s localhost:8080/healthz                     # {"status":"ok","version":"0.1.0",...}
curl -s localhost:8088/config.js                   # "apiUrl":"http://localhost:8080"
kubectl -n agentloom logs deploy/agentloom-api --tail=20
```
Open http://localhost:8088.

## Roll back / remove
```bash
helm history agentloom -n agentloom               # list revisions
helm rollback agentloom 1 -n agentloom            # back to revision 1
bash scripts/kind-up.sh down                      # delete the whole cluster
```

## What this target lacks
Local only, no TLS, no autoscaling (no metrics-server/KEDA), NetworkPolicies off. It exists to learn the chart and to test changes before a real cluster.
