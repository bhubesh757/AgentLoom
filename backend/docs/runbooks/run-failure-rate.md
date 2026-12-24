# AgentLoomRunFailureRateHigh

**Severity:** critical

## What it means
More than 5 % of finished runs failed in 15 minutes (platform failures, not user-blocked runs).

## Check
1. Grafana Runs & engine: 'Steps by node type / status' - which node_type errors?
2. Worker logs filtered by run_id of a failed run: `GET /v1/runs/{id}/steps`.
3. LLM provider errors? Langfuse + provider status pages.
4. Toolgate 5xx/504? see Toolgate dashboard.

## Mitigate
- Provider outage: switch AL_LLM_DEFAULT_PROVIDER / fallback chain, or let the circuit breaker hold.
- Bad deploy: roll back worker.
- Re-run failed runs after the fix (same input, new idempotency key).

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
