# AgentLoomTargetDown

**Severity:** warning

## What it means
Prometheus cannot scrape a component for 5 minutes.

## Check
1. `kubectl get pods -A -l app.kubernetes.io/part-of=agentloom`
2. `kubectl describe pod <pod>` (CrashLoopBackOff, ImagePullBackOff, probes)
3. NetworkPolicy change? monitoring namespace must reach the pod.

## Mitigate
- Fix the crash (see pod-restarts.md) or roll back.
- If only scraping is broken, fix the ServiceMonitor labels.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
