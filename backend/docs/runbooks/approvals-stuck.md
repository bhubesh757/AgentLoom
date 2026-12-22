# AgentLoomApprovalsStuck

**Severity:** warning

## What it means
A pending approval is older than its TTL + 10 min, so the expiry sweeper is not running.

## Check
1. Worker logs for the expiry job.
2. `SELECT id, run_id, expires_at FROM approvals WHERE status='pending' AND expires_at < now();`

## Mitigate
- Restart workers; if still stuck, expire manually through the API as an admin (reject with reason 'expired').
- File a bug for the sweeper.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
