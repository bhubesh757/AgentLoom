# Deploying AgentLoom

AgentLoom is 7 services in 4 container images plus Postgres 16 and Valkey (Redis protocol):

| Image | Runs | Port |
|---|---|---|
| `python` | api, engine worker, MCP server, migrate job | 8080, 9100, 8081 |
| `toolgate` (Rust) | tool + guardrail gateway | 8090 |
| `ingress` (Rust) | signed webhooks + live run events (SSE) | 8070 |
| `web` (nginx) | the browser app; API URLs come from `/config.js` at start | 8088 |

The same images run everywhere. Pick a target in **[docs/deploy/README.md](deploy/README.md)** (comparison table + one guide each: local compose, single VPS, kind, k3s, EKS, GKE, AKS, Render).

## 1. Settings you must choose (nothing is hard-coded)
| Setting | Where | Notes |
|---|---|---|
| Domain | `.env` `AL_DOMAIN` (compose/VPS), Helm `global.domain`, Render dashboard | Hosts: `app.`, `api.`, `mcp.`, `auth.<domain>`. Example domains are refused. |
| Image registry | GitHub variable `REGISTRY`, Helm `global.imageRegistry` | Default `ghcr.io/bhubesh757/agentloom`. Self-hosted: Harbor, e.g. `harbor.<domain>/agentloom` (+ secrets `REGISTRY_USERNAME`/`REGISTRY_PASSWORD`). Images: `<registry>/{python,toolgate,ingress,web}`. |
| Secrets | `scripts/gen-secrets.sh` → `.env` (compose) or `--helm` → `.secrets/*.yaml` (Helm); External Secrets on clusters; Render `generateValue` | Random 64-hex values. Helm refuses `change-me`, `example`, short or missing secrets unless `global.allowInsecureDefaults=true` (dev only, refused in staging/prod). |
| Sign-in | `AL_AUTH_MODE` / `config.authMode` | `dev` only for local. `staging`/`prod` require OIDC (Keycloak, realm `deploy/keycloak/realm-agentloom.json`). |
| LLM | `AL_LLM_DEFAULT_PROVIDER` | `mock` (offline), `openai_compatible` (Ollama/vLLM), paid APIs optional. |

## 2. Pipeline (GitHub Actions; this folder is the repository root)
```
PR  -> ci.yml (python, rust x2, web + Playwright, deploy-config checks, 4 image builds, compose smoke)
    -> security.yml (gitleaks, pip-audit, cargo-audit x2, npm audit, CodeQL py+ts, trivy, checkov)
main -> release.yml: 4 images, amd64+arm64 -> $REGISTRY, SBOM + provenance, cosign keyless signature
     -> deploy.yml: cosign verify -> PR bumps values-staging.yaml tags -> Argo CD syncs staging -> smoke
     -> GitHub environment `production` (required reviewer) -> bump values-prod.yaml -> argocd sync -> smoke
tag v1.2.3 -> also semver tags + a GitHub release listing the image digests
```
Repository variables used: `REGISTRY` (optional), `STAGING_API_URL`, `PROD_API_URL`. Secrets: `ARGOCD_SERVER`, `ARGOCD_PROD_TOKEN`, `STAGING_SMOKE_API_KEY`, `PROD_SMOKE_API_KEY` (only for the GitOps path), `REGISTRY_USERNAME`/`REGISTRY_PASSWORD` (only for Harbor).

Check everything offline before a push: `make validate-deploy` (helm lint + kubeconform for every profile, the secret/domain guards, compose config for every profile, render.yaml, shellcheck, actionlint, hadolint).

## 3. Rollback (all targets)
- Compose / VPS: set the previous image tag or `git checkout <good-commit>`, then `make up` (VPS: `systemctl reload agentloom`).
- Helm: `helm rollback agentloom <revision> -n <ns>` (`helm history agentloom -n <ns>` lists revisions).
- Argo CD (k3s platform): run `deploy.yml` by hand with the previous good `sha`; emergency: `argocd app rollback agentloom-prod <id>` or `kubectl argo rollouts abort agentloom-api -n agentloom-prod`.
- Render: Dashboard > service > Events > pick the previous deploy > Rollback.
- **Never roll the database back.** Migrations are expand/contract, so the previous image works with the newer schema.

## 4. Migrations policy (expand / contract)
- One migrate step runs before new app code: compose `migrate` service, Helm hook Job (`migrations.hook`, Argo CD PreSync; a plain Job for bundled Postgres), Render `preDeployCommand`. It runs as the owner role and sets the password of the non-owner role `agentloom_app` (`AL_APP_DB_PASSWORD`), which the app uses so row-level security always applies.
- **Expand** (release N): additive only (nullable columns, new tables, indexes `CONCURRENTLY`), backfill in batches. **Contract** (release N+1+): drop/rename only after no running image reads the old shape.
- Every migration has a working `downgrade()`; CI runs upgrade -> downgrade -1 -> upgrade. `SET lock_timeout = '5s'`.

## 5. Secrets rules
- Never in git, images or committed values files. `.env`, `.secrets/` and `deploy/vps/.generated/` are git-ignored; gitleaks runs on every PR.
- Rotation: generate a new value, update the source (`.env`, External Secrets store, Render env), restart. For `AL_APP_DB_PASSWORD` rerun the migration (it re-sets the role password).

## 6. Scaling knobs (Kubernetes)
| Component | Scaler | Prod range (values-prod.yaml) |
|---|---|---|
| api | HPA CPU 65 % (Argo Rollouts canary on the k3s platform) | 3-20 |
| worker lanes | KEDA on Valkey stream lag; CPU HPA when KEDA is absent | 3-50 |
| ingress | KEDA on request rate / open SSE; CPU HPA when KEDA is absent | 2-20 |
| mcp, toolgate, web | HPA CPU | 2-8, 3-30, 2-6 |

Keep `sum(replicas x DB pool size) < 0.85 x max_connections` (PgBouncer on the k3s platform).
