# AgentLoom SLOs

Source of truth: `observability/slo/agentloom-slos.yaml` (Sloth). Generated rules: `observability/prometheus/rules/slo-generated.yaml` (`deploy/scripts/gen-slo-rules.sh`). Window: 30 days.

| SLO | Objective | SLI (good events) | Budget / 30 d |
|---|---|---|---|
| API availability | 99.9 % | `/v1` responses that are not 5xx | 43 min of full outage |
| API latency | 95 % < 300 ms | `/v1` requests (SSE `/events` excluded) faster than 300 ms | 5 % of requests may be slower |
| Run start | 95 % < 5 s | runs going `queued -> running` within 5 s | 5 % of runs |
| Toolgate native tools | 99 % < 50 ms | native tool executions under 50 ms | 1 % of calls |
| Outbox lag | 99 % of time < 10 s | 30 s samples where `max(al_outbox_lag_seconds) < 10` | 7.2 h |

## Alerting (multi-window, multi-burn-rate)

| Alert | Burn rate | Long / short window | Action |
|---|---|---|---|
| page (critical) | 14.4x | 1 h / 5 m | PagerDuty |
| page (critical) | 6x | 6 h / 30 m | PagerDuty |
| ticket (warning) | 3x | 1 d / 2 h | Slack + ticket |
| ticket (warning) | 1x | 3 d / 6 h | Slack + ticket |

Everything else in `agentloom-alerts.yaml` is a symptom/cause alert; only `critical` pages.

## Error budget policy
- Budget > 50 %: ship normally.
- Budget 25-50 %: risky changes need a canary (Argo Rollouts on api) and an owner on call.
- Budget < 25 %: feature freeze for that service; only reliability fixes and rollbacks.
- Budget spent: postmortem; next sprint's top item is the reliability fix.

## What the services must expose (asked in DISCUSSION.md)
- `al_http_request_duration_seconds` with a `0.3` bucket (Prometheus defaults have 0.25/0.5, not 0.3). `route` = route template (`/v1/runs/{id}`), not the raw path.
- `al_run_start_latency_seconds` histogram (queued -> running) with a `5` bucket.
- `tg_execute_duration_seconds{tool,status,mode}` with a `0.05` bucket; `mode` = native|simulated|http.
- `al_approvals_oldest_pending_age_seconds` gauge.
