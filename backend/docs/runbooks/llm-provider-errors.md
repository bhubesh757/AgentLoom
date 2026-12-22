# AgentLoomLlmProviderErrors

**Severity:** warning

## What it means
An LLM provider (label `provider`) returns errors above 0.2/s for 10 minutes. Runs may fail or fall back to another provider.

## Check
1. `al_llm_errors_total` by `kind` (timeout, rate_limit, 5xx, auth) in Grafana Explore.
2. Provider status page (OpenAI / Anthropic).
3. `auth` errors: was the key in Secrets Manager rotated or revoked?

## Mitigate
- Outage or rate limit: the registry's fallback chain and circuit breaker should route around it; if not, set `config.llmDefaultProvider` to the healthy provider and sync.
- Auth: put the new key in `agentloom/<env>/app`, wait for ESO refresh (or annotate the ExternalSecret `force-sync`), then `kubectl rollout restart deploy/agentloom-worker`.

## Escalate
- Not mitigated in 30 min, or data loss risk: page the backend owner (PagerDuty `agentloom-backend`).
- Customer impact > 15 min: post on the status page; follow docs/runbooks/README.md (incident loop).
