# Runbooks

One page per alert. Every alert's `runbook_url` points here.

Incident loop: page -> triage (dashboard + runbook) -> mitigate (rollback, flag off, scale, drain) -> communicate (status page) -> blameless postmortem within 5 working days.

| Alert | Runbook |
|---|---|
| AgentLoomApiHigh5xxRate | [api-high-5xx.md](api-high-5xx.md) |
| AgentLoomApiP95LatencyHigh | [api-p95-latency.md](api-p95-latency.md) |
| AgentLoomTargetDown | [target-down.md](target-down.md) |
| AgentLoomRunFailureRateHigh | [run-failure-rate.md](run-failure-rate.md) |
| AgentLoomOutboxLagHigh / Critical, AgentLoomOutboxLagBurn | [outbox-lag.md](outbox-lag.md) |
| AgentLoomQueueDepthHigh | [queue-depth.md](queue-depth.md) |
| AgentLoomDlqGrowing | [dlq-growing.md](dlq-growing.md) |
| AgentLoomApprovalsStuck | [approvals-stuck.md](approvals-stuck.md) |
| AgentLoomLlmProviderErrors | [llm-provider-errors.md](llm-provider-errors.md) |
| AgentLoomLlmCostAnomaly | [llm-cost-anomaly.md](llm-cost-anomaly.md) |
| AgentLoomToolgateRateLimitSpike | [toolgate-rate-limit.md](toolgate-rate-limit.md) |
| AgentLoomToolgateDenialsSpike | [toolgate-denials.md](toolgate-denials.md) |
| AgentLoomPodRestarting | [pod-restarts.md](pod-restarts.md) |
| AgentLoomPostgresConnectionsHigh | [db-connections.md](db-connections.md) |
| AgentLoomRedisMemoryHigh | [redis-memory.md](redis-memory.md) |
| AgentLoomApiAvailabilityBurn (Sloth) | [api-availability-burn.md](api-availability-burn.md) |
| AgentLoomApiLatencyBurn (Sloth) | [api-latency-burn.md](api-latency-burn.md) |
| AgentLoomRunStartBurn (Sloth) | [run-start-burn.md](run-start-burn.md) |
| AgentLoomToolgateLatencyBurn (Sloth) | [toolgate-latency-burn.md](toolgate-latency-burn.md) |
