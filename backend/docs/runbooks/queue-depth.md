# AgentLoomQueueDepthHigh

**Severity:** warning

## What it means
More than 500 runs waiting in one run stream for 10 minutes. The alert's `stream` label says which: `al:runs:fast`, `al:runs:flow` or `al:runs:batch` on Kubernetes (lane routing), `al:runs` on compose/Render. KEDA should be adding workers for that lane.

## Check
1. `kubectl -n agentloom-prod get scaledobject,hpa` - is KEDA at maxReplicaCount for the lane in the `stream` label?
   Does that lane have a worker at all? `AL_LANES_ENABLED` on the worker lists the lanes with workers; runs for other lanes go to `flow`.
2. Pending pods? (node capacity / Spot interruptions)
3. Is one tenant flooding? group runs by tenant.

## Mitigate
- Raise worker keda.maxReplicas; add node group capacity.
- Throttle the noisy tenant (per-tenant run quota).
- Check workers are not stuck on a slow provider (per-node timeout).

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
