# AgentLoomApiHigh5xxRate

**Severity:** critical

## What it means
More than 5 % of API responses are 5xx for 5 minutes. Users see errors in the web app.

## Check
1. Grafana > AgentLoom / API overview: which routes (panel '5xx by route')?
2. `kubectl -n agentloom-prod logs deploy/agentloom-api --since=15m | grep '"level":"error"' | head` (look at request_id, error type)
3. `kubectl -n agentloom-prod get pods -l app.kubernetes.io/component=api` (restarts? OOMKilled?)
4. Did a deploy just happen? `argocd app history agentloom-prod`
5. Is a dependency down? `/readyz` shows db/redis/toolgate state.

## Mitigate
- Recent deploy: roll back (`argocd app rollback agentloom-prod <id>` or deploy.yml with the previous sha; with Rollouts: `kubectl argo rollouts abort agentloom-api`).
- DB saturated: see db-connections.md. Redis down: see redis-memory.md.
- One tenant hammering: lower its rate limit / block its API key.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
