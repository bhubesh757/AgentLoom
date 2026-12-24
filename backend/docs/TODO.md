# AgentLoom TODO

> Status 2026-12-22 (build paused at the user's request to save usage).
> Phase 1 front end: built and tested (980 unit + 207 browser tests). Waiting on the GitHub push and Pages deploy.
> Phase 2 backend: about 55-60% done. Code lives in `agentic-platform/backend/` (monorepo, front end copied to `backend/web/`).
> Approved design: all open source and self-hosted (k3s, Keycloak, CloudNativePG, Redis, vLLM/Ollama first, Prometheus/Grafana/Loki/Tempo, Langfuse, Argo CD, OpenTofu). See the AI system design doc and `backend/docs/adr/`.

Legend: `[x]` done, `[~]` in progress / partly done, `[ ]` not started.

## Phase 1: Front end
- [x] Vite + React 19 + TypeScript, Tailwind, routes, zustand stores
- [x] 115-tool catalog across 14 categories, tools page
- [x] Agent editor, super/sub agents, chat that creates agents from a prompt
- [x] Flow editor (React Flow), in-browser engine, run panel, human approval
- [x] 10 guardrails, MCP page, 7 model providers + offline mock
- [x] Projects with export/import, Incident Copilot sample, Learn tutorials
- [x] Tests: 980 unit + 207 Playwright (desktop + mobile)
- [x] GitHub Actions workflow for CI + Pages deploy
- [ ] **Push to github.com/bhubesh757/AgentLoom** (Claude GitHub app has no access; use `agentloom.bundle` + push steps)
- [ ] Turn on Pages (Settings > Pages > Source: GitHub Actions)
- [ ] Clean up 3 lint warnings

## Phase 2: Backend (Python + Rust on Kubernetes)

### Done
- [x] Team contract: services, schema, API, events (`backend/docs/CONTRACTS.md`)
- [x] FastAPI API, Postgres schema with Alembic migrations, row-level security per tenant (108 tests, RLS checked on real Postgres)
- [x] Rust `toolgate` service: tool execution gateway, 26 tools, SSRF and PII guards (76 tests)
- [x] CI/CD: GitHub Actions `ci`, `security`, `release`, `deploy`; Docker; Helm chart; Argo CD apps; OpenTofu (helm, kubeconform, checkov, promtool checks pass)
- [x] SRE: SLOs (`backend/docs/SLO.md`), 19 runbooks, Prometheus/Grafana/Loki/Tempo/OTel config
- [x] ADRs: Kubernetes over Render, Rust toolgate, outbox + Redis Streams, RLS multi-tenancy

### In progress (code written, not yet signed off)
- [x] Move all infra to open source: k3s via Ansible + Argo CD, Keycloak realm + keycloakx values, self-hosted observability, Envoy Gateway edge chart (Dec 23)
- [x] Deploy anywhere (Dec 23): `make up` (compose, web on :8088 wired to the API), single VPS (Caddy auto-TLS, systemd, backups), Helm profiles kind/k3s/EKS/GKE/AKS with CRD guards, `render.yaml`; one registry setting (GHCR default, Harbor option); generated secrets, placeholders refused; guides in `docs/deploy/` (validated offline: `make validate-deploy` all pass)
- [x] CI/CD for the repo root: 4 images (python, toolgate, ingress, web), web unit + Playwright, compose smoke, OpenTofu checks; fixed critical worker-lane bug B-DEP-1 and Kyverno/GHCR mismatch B-DEP-2
- [~] LangGraph run engine with checkpoints, worker, LLM gateway (unit + integration tests written; verified end to end on the native stack Dec 23: approve, reject, webhook, MCP runs)
- [~] AgentLoom MCP server (`src/agentloom/mcp_server`, integration tests written; `tools/list`, `list_flows`, `start_run` checked over HTTP Dec 23)
- [x] Rust `ingress` service: webhooks + live run updates over SSE (67 tests; binary entry point written Dec 23, bug B-ING-1; signed webhook, dedupe and SSE checked on the live stack)
- [x] Connect front end to backend: API client, dev + Keycloak (PKCE) sign-in, live runs over the ingress with API fallback, Runs page + approvals inbox, offline demo fallback, runtime `/config.js`, Docker/nginx image, 9 Playwright tests against the live stack (Dec 23). Keycloak login itself not tried here (no Keycloak running)
- [x] Migration 0003: per-task model routing (`/v1/models`), tenant MCP servers (`/v1/mcp-servers`), operations log (`/v1/events`); 221 Python tests pass (2026-12-22)
- [ ] Front end for 0003: routing table + per-agent overrides, MCP servers page, events (EventOps) page

### Left
- [ ] Run the full test suite and record final counts
- [x] B-API-1 closed: `compose.yaml` needs a generated secret (64 bytes), `scripts/dev-stack.sh` uses a 48-byte placeholder
- [ ] First real image build + `make up` on a machine with Docker (not possible here: no Docker daemon); then `make kind-up`
- [ ] Open bugs: B-ING-2 (ingress needs TLS Redis client for managed caches), B-DEP-5 (queue depth per lane)
- [ ] Team review round: find bugs, fix, update `backend/docs/team/BUGS.md`
- [~] Final README and how-to-run: native local run done (`docs/RUN_LOCAL.md`, `scripts/dev-stack.sh`, `scripts/smoke-stack.sh`); deploy guides for every target done (`docs/deploy/README.md`); a top-level README.md is still missing
- [ ] Push backend on a feature branch (waits for your yes; bundle fallback)

## Phase 3: Desktop and business
- [ ] Mac app on `mac-app` branch (Tauri preferred; Electron fallback) with keychain for keys
- [ ] Billing with Free/Pro/Team plans
- [ ] Teams, roles, shared projects
- [ ] Template and tool marketplace

## Phase 4: Enterprise
- [ ] Evals: datasets, graders, regression gates on flows
- [ ] SSO (SAML/OIDC via Keycloak), SCIM
- [ ] Immutable audit log, data retention controls
