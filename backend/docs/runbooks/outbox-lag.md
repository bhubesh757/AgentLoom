# AgentLoomOutboxLagHigh / Critical, AgentLoomOutboxLagBurn

**Severity:** warning / critical

## What it means
Rows in `outbox` wait more than 10 s (60 s = critical) before being published to `al:runs`. New runs look stuck in `queued`.

## Check
1. Worker pods running? `kubectl -n agentloom-prod get pods -l app.kubernetes.io/component=worker`
2. Relay errors in worker logs (`outbox`, `XADD`).
3. DB: `SELECT count(*), min(created_at) FROM outbox WHERE published_at IS NULL;` (owner role, read-only)
4. Redis reachable / out of memory?

## Mitigate
- Restart worker deployment if the relay loop is wedged: `kubectl rollout restart deploy/agentloom-worker`.
- Redis OOM: see redis-memory.md.
- Relay is at-least-once; duplicates are safe (engine is idempotent per run_id, seq).

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
