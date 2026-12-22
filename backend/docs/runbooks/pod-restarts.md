# AgentLoomPodRestarting

**Severity:** warning

## What it means
A pod restarted more than 3 times in 30 minutes.

## Check
1. `kubectl describe pod <pod>` - OOMKilled? liveness probe failures?
2. `kubectl logs <pod> --previous`

## Mitigate
- OOM: raise memory limit in values, find the leak.
- Probe too strict at startup: raise startupProbe failureThreshold.
- Crash on config: check the ExternalSecret synced (`kubectl get externalsecret`).

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
