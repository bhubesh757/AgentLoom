# AgentLoomToolgateRateLimitSpike

**Severity:** warning

## What it means
More than 10 % of tool calls are rejected with 429 by toolgate.

## Check
1. Toolgate dashboard: which tools; group logs by tenant_id.
2. Was TG_RATE_LIMIT_PER_MIN changed?

## Mitigate
- Legit growth: raise the per-tenant limit for that plan.
- Abuse / loop: leave limited, contact tenant.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
