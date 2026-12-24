# Local: Docker Compose (one command)

Runs everything on your laptop: Postgres 16, Valkey, migrations, toolgate, api, worker, mcp, ingress and the web app on http://localhost:8088, connected to the API. Offline: mock LLM, dev sign-in.

## Prerequisites
- Docker Engine 24+ or Docker Desktop, with the Compose v2 plugin. Check:
  ```bash
  docker compose version        # expect: Docker Compose version v2.x (or newer)
  ```
- 8 GB RAM free for the default stack (16 GB with `--with full`), `curl`, `make` (optional), Git.

## Steps
1. Get the code and go to the repo root:
   ```bash
   git clone https://github.com/bhubesh757/AgentLoom.git && cd AgentLoom
   ```
2. Create your secrets file (once):
   ```bash
   make secrets                  # same as: bash scripts/gen-secrets.sh
   ```
   Expected: `wrote .../.env (59 settings, 14 generated secrets, mode 600)`. `.env` is git-ignored; never commit it.
3. Start everything:
   ```bash
   make up                       # same as: bash scripts/up.sh
   ```
   The first build takes 5-15 minutes. Expected at the end:
   ```
   [agentloom] ok  migrate (alembic upgrade head)
   [agentloom] ok  api      http://127.0.0.1:8080/healthz
   [agentloom] ok  ingress  http://127.0.0.1:8070/healthz
   [agentloom] ok  mcp      http://127.0.0.1:8081/healthz
   [agentloom] ok  web      http://127.0.0.1:8088/healthz
     AgentLoom is running.
       Web app     http://localhost:8088
   ```
4. Optional extras (add to the same command):
   ```bash
   bash scripts/up.sh --with observability      # Grafana http://localhost:3000, Prometheus, Loki, Tempo + tracing
   bash scripts/up.sh --with keycloak           # Keycloak http://localhost:8180 (OIDC sign-in)
   bash scripts/up.sh --with ollama             # local LLM; then: docker compose exec ollama ollama pull qwen2.5:3b-instruct
   bash scripts/up.sh --with full               # all of the above + Langfuse + GlitchTip
   ```
   To use Ollama set `AL_LLM_DEFAULT_PROVIDER=openai_compatible` in `.env` and run `make up` again. To use Keycloak sign-in set `AL_AUTH_MODE=oidc`.

## Check it works
```bash
curl -s localhost:8080/healthz                 # {"status":"ok","version":"0.1.0","git_sha":"unknown"}
curl -s localhost:8080/readyz                  # 200 when db + valkey + toolgate are reachable
curl -s localhost:8088/config.js               # window.__AGENTLOOM_CONFIG__ = {"apiUrl":"http://localhost:8080",...}
TOKEN=$(curl -s -X POST localhost:8080/v1/auth/dev-token -H 'content-type: application/json' \
  -d '{"tenant_name":"demo","email":"me@localhost","role":"owner"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')
curl -s localhost:8080/v1/tools -H "Authorization: Bearer $TOKEN" | head -c 300    # tool catalog from toolgate
```
Open http://localhost:8088 → the app shows "Backend" mode (not the offline demo) and sign-in with a dev token.

## Day-to-day
| Task | Command |
|---|---|
| status | `make status` |
| logs of one service | `bash scripts/up.sh logs api` |
| stop (keep data) | `make down` |
| delete all data | `make clean` |
| rebuild after code changes | `make up` |

## Roll back
`git checkout <previous-good-commit> && make up`. Data stays in the Docker volumes; migrations are additive, so an older image still works with the newer schema.

## Troubleshooting
- `required variable ... missing a value: run scripts/gen-secrets.sh first` → step 2 was skipped.
- `migration failed` → `docker compose logs migrate`. If you regenerated `.env` with `--force` after the first start, the database still has the old passwords: `make clean` (deletes data) and `make up`.
- Port already in use → change `WEB_PORT`, `API_PORT`, `INGRESS_PORT`, `MCP_PORT` in `.env` (and the matching `AL_WEB_*_URL`).
