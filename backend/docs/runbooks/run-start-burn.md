# AgentLoomRunStartBurn (Sloth)

**Severity:** critical / warning

## What it means
Too many runs take more than 5 s from queued to running.

## Check
1. Check outbox-lag.md first, then queue-depth.md.

## Mitigate
- Scale workers; fix relay; see linked runbooks.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
