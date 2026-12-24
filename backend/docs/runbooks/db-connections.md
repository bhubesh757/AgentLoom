# AgentLoomPostgresConnectionsHigh

**Severity:** critical

## What it means
Postgres connections above 85 % of max_connections. New connections will fail soon.

## Check
1. `SELECT usename, application_name, state, count(*) FROM pg_stat_activity GROUP BY 1,2,3 ORDER BY 4 DESC;`
2. Replica counts x pool size (api, worker, mcp).
3. Long idle-in-transaction sessions?

## Mitigate
- Short term: lower HPA/KEDA maxReplicas or pool size; kill idle-in-transaction sessions.
- Long term: RDS Proxy / PgBouncer (transaction mode) - see modules/rds note.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
