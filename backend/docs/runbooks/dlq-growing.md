# AgentLoomDlqGrowing

**Severity:** critical

## What it means
Messages failed more than 5 times and went to `al:runs:dlq`; their runs are marked failed.

## Check
1. `redis-cli XRANGE al:runs:dlq - + COUNT 10` (from a debug pod)
2. Look up those run_ids: steps + worker logs.
3. Same flow/tenant every time = poison input; many different = engine bug.

## Mitigate
- Fix the bug, deploy, then replay: XADD each DLQ entry back to `al:runs` and XDEL it (script in a debug pod).
- Never replay before the fix.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
