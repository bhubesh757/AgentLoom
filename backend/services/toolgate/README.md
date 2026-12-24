# toolgate

The hot path of AgentLoom: every tool call and every guardrail check from the engine goes through this service. Contract: `docs/CONTRACTS.md` §8.

**Why Rust:** it sees the most traffic, sits on the latency budget of every run (SLO p99 < 50 ms for native tools), and handles the most untrusted input (LLM-made args, outbound HTTP, regex over model output). Rust gives steady tail latency with no GC, memory safety on hostile input, a linear-time regex engine (no ReDoS), and a ~15 MB static-ish image.

## Endpoints
| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/healthz` | none | process up |
| GET | `/readyz` | none | 503 while draining after SIGTERM |
| GET | `/metrics` | none | Prometheus text |
| GET | `/v1/tools` | bearer | `[{id,name,description,category,risk,mode,input_schema}]` |
| POST | `/v1/execute` | bearer | `{tenant_id, run_id, tool_id, args, approval_id?}` |
| POST | `/v1/guardrails/check` | bearer | `{text, direction, policies?, options?}` |

`/v1/execute` order of checks: body JSON (422) → tenant_id (422) → args size (413) → tenant rate limit (429 + `Retry-After`) → tool exists (404) → args vs `input_schema` (422, `details`) → high risk without `approval_id` (200 `needs_approval`) → run with timeout (504) → PII/secret redaction of the output → 200 `ok`.
Other outcomes: 403 `denied` (allowlist/SSRF), 502 `upstream_error` (remote host failed), 422 `invalid_args` (tool rejected a value, e.g. bad regex). Every error body is `{status, reason, details?}`.

Auth: `Authorization: Bearer $TG_SERVICE_TOKEN`, compared in constant time (SHA-256 then `ct_eq`). `X-Request-ID` is echoed or generated; `traceparent` is logged and, with `--features otel`, continues the trace.

## Environment
| Var | Default | |
|---|---|---|
| `TG_SERVICE_TOKEN` | (required) | shared secret with api/engine |
| `TG_PORT` | 8090 | |
| `TG_RATE_LIMIT_PER_MIN` | 600 | per tenant, per pod |
| `TG_HTTP_ALLOWLIST` | empty = no outbound | `api.example.com,*.github.com` |
| `TG_MAX_ARGS_BYTES` | 65536 | |
| `TG_MAX_BODY_BYTES` | 1048576 | hard cap for any body |
| `TG_TOOL_TIMEOUT_MS` | 10000 | |
| `TG_HTTP_TIMEOUT_MS` / `TG_HTTP_MAX_BYTES` / `TG_HTTP_MAX_REDIRECTS` | 5000 / 1048576 / 5 | `web-http-get` |
| `TG_BLOCKED_TOPICS` | empty | default list for `topic-block` |
| `TG_GUARDRAIL_MAX_LENGTH` | 8000 | default for `max-length` (code points) |
| `TG_INJECTION_THRESHOLD` | 0.5 | `prompt-injection` block score |
| `TG_LOG_FORMAT` | json | json \| pretty |
| `TG_LOG_LEVEL` | info | tracing EnvFilter syntax |
| `TG_OTEL_EXPORTER_OTLP_ENDPOINT` | unset | used only with `--features otel` (gRPC) |

## Run and test
```bash
export CARGO_TARGET_DIR=/tmp/rust/target
cargo test                                  # unit + in-process API tests, offline
cargo fmt --check && cargo clippy --all-targets -- -D warnings
TG_SERVICE_TOKEN=change-me TG_LOG_FORMAT=pretty cargo run
curl -s -H 'Authorization: Bearer change-me' localhost:8090/v1/tools | head -c 300
curl -s -H 'Authorization: Bearer change-me' -d '{"tenant_id":"t1","run_id":"r1","tool_id":"math-calculate","args":{"expression":"2+3*4"}}' localhost:8090/v1/execute
docker build -t agentloom/toolgate:dev .    # needs a Docker daemon
```

## Security notes
- `web-http-get`: host allowlist, DNS resolved and every address checked (loopback, RFC 1918, link-local/metadata 169.254.169.254, CGNAT, multicast, IPv6 ULA/link-local, IPv4-mapped/NAT64/6to4 forms), vetted IP pinned for the connection (no DNS rebinding), redirects re-checked each hop, no https→http, no proxy, size and time caps, hop-by-hop/`Host`/`Proxy-*` headers refused.
- Schemas compile with the `regex` engine and no remote `$ref` fetching (`data-json-validate` cannot be used for SSRF or file reads).
- High-risk tools are simulated and always gated: no `approval_id`, no run.
- Tool args are never logged.

## Known gaps
- `approval_id` is trusted, not verified: toolgate has no DB. The engine must only pass an id it read as `approved` from Postgres. Follow-up: a signed approval token (HMAC of tenant/run/tool/args hash).
- Rate limit is per pod (N replicas = N × limit). Follow-up: Redis token bucket.
