# AgentLoomRedisMemoryHigh

**Severity:** warning

## What it means
Redis memory above 85 %. With noeviction, writes (XADD, rate-limit) fail at 100 %.

## Check
1. `redis-cli INFO memory`, `XLEN al:runs`, `--bigkeys`
2. Are `al:events:*` streams trimmed (MAXLEN ~1000, TTL 24 h)?

## Mitigate
- Trim / expire stale event streams.
- Scale the node type (Terraform redis.node_type).

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
