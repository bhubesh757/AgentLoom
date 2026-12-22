# AgentLoomLlmCostAnomaly

**Severity:** warning

## What it means
LLM spend in the last hour is more than 3x the 7-day average.

## Check
1. Langfuse: cost by tenant / agent / model.
2. Runaway loop? runs hitting AL_RUN_MAX_STEPS?

## Mitigate
- Lower AL_RUN_MAX_COST_USD, cancel the runaway runs, contact the tenant.
- Revoke a leaked API key if usage is not the tenant's.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
