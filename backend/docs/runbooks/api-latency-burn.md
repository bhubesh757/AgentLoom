# AgentLoomApiLatencyBurn (Sloth)

**Severity:** critical / warning

## What it means
Too many /v1 requests slower than 300 ms for the 95 % objective.

## Check
1. Follow api-p95-latency.md.

## Mitigate
- Follow api-p95-latency.md.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
