# AgentLoomToolgateLatencyBurn (Sloth)

**Severity:** critical / warning

## What it means
Native tools slower than 50 ms for more than 1 % of calls.

## Check
1. Toolgate dashboard p99 by tool; CPU throttling (`kubectl top pods`); HPA at max?

## Mitigate
- Scale toolgate; remove CPU limit throttling; roll back if a release regressed.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
