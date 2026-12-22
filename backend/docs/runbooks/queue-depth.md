# AgentLoomQueueDepthHigh

**Severity:** warning

## What it means
More than 500 runs waiting in `al:runs` for 10 minutes. KEDA should be adding workers.

## Check
1. `kubectl -n agentloom-prod get scaledobject,hpa` - is KEDA at maxReplicaCount?
2. Pending pods? (node capacity / Spot interruptions)
3. Is one tenant flooding? group runs by tenant.

## Mitigate
- Raise worker keda.maxReplicas; add node group capacity.
- Throttle the noisy tenant (per-tenant run quota).
- Check workers are not stuck on a slow provider (per-node timeout).

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
