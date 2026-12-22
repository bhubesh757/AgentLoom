# AgentLoomApiP95LatencyHigh

**Severity:** warning

## What it means
API p95 (SSE excluded) above 300 ms for 15 minutes.

## Check
1. Grafana API overview: 'Top routes by p95' - one route or all?
2. Jaeger/Tempo: open a slow trace (exemplars) - DB, Redis, toolgate or Python CPU?
3. HPA: `kubectl -n agentloom-prod get hpa agentloom-api` (at max replicas? CPU throttled?)
4. RDS Performance Insights: top SQL by wait.

## Mitigate
- Scale out: raise HPA maxReplicas in values-prod.yaml (or `kubectl scale` short-term).
- Slow query: add index via an expand migration; kill runaway queries.
- If one route: feature-flag it off.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
