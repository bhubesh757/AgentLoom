# AgentLoomToolgateDenialsSpike

**Severity:** warning

## What it means
Toolgate denies more than 1 call/s (policy, allowlist or SSRF block).

## Check
1. Toolgate logs `status=denied` with reason.
2. New tool or allowlist change in the last deploy?

## Mitigate
- Wrong allowlist: fix TG_HTTP_ALLOWLIST in values and sync.
- SSRF / prompt-injection attempts: keep denied, review the agent/flow, consider blocking the tenant.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
