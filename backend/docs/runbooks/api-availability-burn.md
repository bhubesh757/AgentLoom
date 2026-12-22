# AgentLoomApiAvailabilityBurn (Sloth)

**Severity:** critical (page) / warning (ticket)

## What it means
The 99.9 % availability SLO is burning budget: page = 14.4x over 1 h or 6x over 6 h; ticket = slower burn.

## Check
1. Grafana API overview: 'SLO error budget remaining'.
2. Then follow api-high-5xx.md.

## Mitigate
- Same as api-high-5xx.md. Freeze risky deploys while budget < 25 %.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
