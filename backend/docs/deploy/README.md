# Where to run AgentLoom

Same 4 images everywhere (`python`, `toolgate`, `ingress`, `web`); only the wiring changes. Start with **local compose**, then pick one target.

| Target | Guide | Good for | Cost/effort | HA | TLS | Database | Sign-in | Autoscaling | What it lacks |
|---|---|---|---|---|---|---|---|---|---|
| Local Docker Compose | [local-compose.md](local-compose.md) | trying it, development | free, 10 min | no | no (localhost) | Postgres container | dev token (Keycloak optional) | no | not for real users |
| Single VPS (compose + Caddy) | [vps.md](vps.md) | first real users, demos | 1 server (4 vCPU/8 GB), 30 min | no | yes, automatic (Let's Encrypt) | Postgres container + nightly pg_dump | Keycloak | no | one machine = one failure point; you patch the OS |
| kind / k3d | [kind.md](kind.md) | learning Kubernetes, testing the chart | free, 20 min | no | no | bundled StatefulSet | dev token | no (CPU HPA only) | local only |
| k3s (own servers) | [k3s.md](k3s.md) | fully self-hosted, open source end to end | 1 box (option A) or 3+ servers (option B) | B: yes | cert-manager (A: Traefik, B: Envoy Gateway) | A: bundled · B: CloudNativePG + PgBouncer | Keycloak | B: KEDA + HPA | A: no HA; B: you run the whole platform |
| Amazon EKS | [eks.md](eks.md) | AWS shops | $$$, 1-2 h | yes (multi-AZ) | cert-manager + Envoy Gateway | RDS PostgreSQL 16 | Keycloak | HPA (+KEDA optional) | you run Keycloak yourself |
| Google GKE | [gke.md](gke.md) | GCP shops, Autopilot | $$, 1-2 h | yes | cert-manager + Envoy Gateway | Cloud SQL PostgreSQL 16 | Keycloak | HPA (+KEDA optional) | Memorystore TLS needs its CA file mounted |
| Azure AKS | [aks.md](aks.md) | Azure shops | $$, 1-2 h | yes | cert-manager + Envoy Gateway | Azure Database for PostgreSQL 16 | Keycloak | HPA (+KEDA optional) | nothing extra (TLS port 6380 with `rediss://`) |
| Render | [render.md](render.md) | no servers to manage | $ per service, 30 min | managed | automatic | Render Postgres 16 | external OIDC (Keycloak elsewhere) | manual/plan-based | no NetworkPolicies, no KEDA, one manual URL step, owner role may lack CREATEROLE |

## Helm values profiles (`deploy/helm/agentloom/`)
| File | Use |
|---|---|
| `values.yaml` | defaults = full self-hosted k3s platform (External Secrets, Envoy Gateway, CloudNativePG, Valkey Sentinel) |
| `values-staging.yaml`, `values-prod.yaml` | that platform via Argo CD (k3s option B) |
| `values-k3s.yaml` | one k3s server: Traefik Ingress, bundled Postgres + Valkey, cert-manager, Keycloak |
| `values-kind.yaml` | kind/k3d quickstart: 1 replica each, bundled data, dev sign-in, port-forward |
| `values-eks.yaml`, `values-gke.yaml`, `values-aks.yaml` | managed Kubernetes: Envoy Gateway (`deploy/k8s-addons/edge`), managed Postgres + Redis, Keycloak |

Things that need extra cluster software (ExternalSecret, KEDA ScaledObject, ServiceMonitor/PrometheusRule, Argo Rollout, Gateway API HTTPRoute, Envoy policies) are rendered **only if the cluster has that API**; otherwise the chart falls back (CPU HPA instead of KEDA, Deployment instead of Rollout) and `helm install` prints what it skipped.

## Before any public deploy
1. Generate secrets: `scripts/gen-secrets.sh` (compose) or `scripts/gen-secrets.sh --helm > .secrets/values.yaml` (Helm). Never commit them.
2. Set your domain (`AL_DOMAIN` / `global.domain`) and DNS records `app.`, `api.`, `mcp.`, `auth.<domain>`.
3. Keycloak: change the admin password, create users, give each user the `tenant_id` attribute and one role (owner/admin/builder/approver/viewer).
4. Check: `curl -fsS https://api.<domain>/healthz` → `{"status":"ok","version":"0.1.0","git_sha":"..."}`, then open `https://app.<domain>`.

## Limits that apply everywhere today
- Redis/Valkey: `redis://` or `rediss://` (TLS) everywhere. For a server certificate from a private CA set `ING_REDIS_CA_FILE` on the ingress. Keep the cache in a private network either way.
- The chart turns lane routing on (`config.laneRouting`): runs go to `al:runs:flow` unless the API tags another lane; small profiles run only the `flow` lane. Compose and Render run one worker on `al:runs` (lane routing off).
- Upstream ingress-nginx is retired (no releases after March 2026), so the managed-Kubernetes profiles use Envoy Gateway; the chart's classic `Ingress` option remains for Traefik (k3s) and other controllers.
