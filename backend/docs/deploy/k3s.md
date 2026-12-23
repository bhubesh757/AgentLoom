# k3s on your own servers (fully self-hosted, open source)

Two ways:
- **Option A: one k3s server** (a VPS or a box at home). Helm profile `values-k3s.yaml`: Traefik (built into k3s), cert-manager, bundled Postgres + Valkey, Keycloak. 1 hour.
- **Option B: the full platform** (3+ servers, HA): OpenTofu makes the machines, Ansible installs k3s, Argo CD installs everything (CloudNativePG, Valkey Sentinel, Envoy Gateway, OpenBao + External Secrets, KEDA, Prometheus/Grafana/Loki/Tempo, Kyverno, Velero) and deploys `values-staging.yaml` / `values-prod.yaml`. Half a day.

## Option A: one k3s server
Prerequisites: Ubuntu 22.04/24.04 server (4 vCPU, 8 GB, 80 GB), public IP, DNS A records `app.`, `api.`, `mcp.`, `auth.<domain>` → that IP, ports 80/443 open. On your laptop: `kubectl`, `helm`, `git`.

1. Install k3s on the server (keeps Traefik and local-path storage):
   ```bash
   curl -sfL https://get.k3s.io | sh -s - --write-kubeconfig-mode 600
   sudo k3s kubectl get nodes          # expect: <name>  Ready  control-plane,master
   ```
   Copy `/etc/rancher/k3s/k3s.yaml` to your laptop as `~/.kube/config` and replace `127.0.0.1` with the server IP (or run the next steps on the server).
2. cert-manager + a Let's Encrypt issuer that answers through Traefik:
   ```bash
   helm repo add jetstack https://charts.jetstack.io && helm repo update
   helm upgrade --install cert-manager jetstack/cert-manager -n cert-manager --create-namespace --version v1.19.2 --set crds.enabled=true --wait
   kubectl apply -f - <<YAML
   apiVersion: cert-manager.io/v1
   kind: ClusterIssuer
   metadata: { name: letsencrypt-prod }
   spec:
     acme:
       server: https://acme-v02.api.letsencrypt.org/directory
       email: you@mycompany.com
       privateKeySecretRef: { name: letsencrypt-prod-account }
       solvers: [{ http01: { ingress: { ingressClassName: traefik } } }]
   YAML
   ```
   Expected: `clusterissuer.cert-manager.io/letsencrypt-prod created`; `kubectl get clusterissuer` shows `READY True`.
3. Secrets (on your laptop, from the repo root; the file is git-ignored):
   ```bash
   mkdir -p .secrets && bash scripts/gen-secrets.sh --helm > .secrets/k3s-values.yaml
   export DOMAIN=agentloom.mycompany.com
   ```
4. Install AgentLoom:
   ```bash
   helm upgrade --install agentloom deploy/helm/agentloom -n agentloom --create-namespace \
     -f deploy/helm/agentloom/values-k3s.yaml -f .secrets/k3s-values.yaml \
     --set global.domain=$DOMAIN --wait --wait-for-jobs --timeout 15m
   ```
   Expected: `STATUS: deployed` and NOTES with `Web: https://app.<domain>/`. The chart refuses to install with a missing/example domain or weak secrets, with a message saying which value to fix.
5. Keycloak (sign-in), using the bundled Postgres database `keycloak`:
   ```bash
   kubectl create namespace keycloak
   kubectl -n keycloak create secret generic keycloak-admin --from-literal=username=admin --from-literal=password="$(openssl rand -hex 24)"
   kubectl -n keycloak create secret generic keycloak-db --from-literal=password="$(sed -n 's/.*postgresPassword: "\(.*\)"/\1/p' .secrets/k3s-values.yaml)"
   helm upgrade --install keycloak-realm deploy/keycloak -n keycloak --set demoUsers=false --set "webRedirectUris[0]=https://app.$DOMAIN/*"
   helm repo add codecentric https://codecentric.github.io/helm-charts
   helm upgrade --install keycloak codecentric/keycloakx --version 7.4.1 -n keycloak -f deploy/keycloak/keycloakx-values.yaml \
     --set agentloomDomain=$DOMAIN --set database.hostname=agentloom-postgres.agentloom.svc --set database.username=agentloom \
     --set ingress.enabled=true --set ingress.ingressClassName=traefik --wait --timeout 10m
   kubectl -n keycloak get secret keycloak-admin -o jsonpath='{.data.password}' | base64 -d; echo   # admin password
   ```
   Then create your user at `https://auth.<domain>/admin` (realm agentloom: user + attribute `tenant_id` + role `owner`).

Check:
```bash
kubectl -n agentloom get pods,ingress,certificate      # pods Running, certificate READY True (1-2 min)
curl -fsS https://api.$DOMAIN/healthz                  # {"status":"ok",...}
```
Open `https://app.<domain>`. Note: Traefik Ingress has no regex paths, so live run updates use the API's own SSE endpoint (works the same in the browser); webhooks still go to the Rust ingress on `/hooks/`.

Backups (option A): `kubectl -n agentloom exec agentloom-postgres-0 -- pg_dump -U agentloom -Fc agentloom > agentloom-$(date +%F).dump` from a nightly cron on another machine, or move to option B (CloudNativePG + Barman to object storage).

Roll back: `helm history agentloom -n agentloom` then `helm rollback agentloom <revision> -n agentloom`.

## Option B: the full platform (HA, GitOps)
Prerequisites: 3 servers (+ agents) from Hetzner Cloud or Proxmox, an off-site MinIO/S3 bucket for OpenTofu state, `tofu` 1.10+, `ansible` 2.17+, `kubectl`, `helm`, `argocd` CLI.
1. Machines: `deploy/opentofu/README.md` (stack `nodes-hcloud` or `nodes-proxmox`), then
   `tofu output -raw ansible_inventory > deploy/ansible/inventory/prod/hosts.yml`.
2. k3s + Argo CD: `cd deploy/ansible && ansible-playbook -i inventory/prod/hosts.yml site.yml --ask-vault-pass`
   (expected: `failed=0` for every host; `kubectl get nodes` shows 3 `Ready` control-plane nodes).
3. Edit `deploy/platform/values-prod.yaml` and `deploy/helm/agentloom/values-prod.yaml`: your `domain` (example domains are refused), registry (`imageRegistry`, default GHCR), ACME e-mail. Push to `main`.
4. Argo CD syncs the platform (waves -20 → 10) and then `agentloom-staging` (auto) / `agentloom-prod` (manual): `argocd app list` shows `Synced Healthy`.
5. Put app secrets into OpenBao `kv/<env>/agentloom/app` (keys listed under `externalSecrets.keys` in `values.yaml`; generate each with `openssl rand -hex 32`).
6. GitHub: environments `staging` and `production` (required reviewer), variables `STAGING_API_URL`, `PROD_API_URL` (+ `REGISTRY` for Harbor), secrets `ARGOCD_SERVER`, `ARGOCD_PROD_TOKEN`, smoke API keys. From then on every merge to `main` builds, signs and deploys (docs/DEPLOY.md §2).

Check: `curl -fsS https://api.<domain>/healthz`, Grafana dashboards "AgentLoom API overview" green.

Roll back: run `deploy.yml` with the previous good sha; emergency `argocd app rollback agentloom-prod <id>` or `kubectl argo rollouts abort agentloom-api -n agentloom-prod`.
