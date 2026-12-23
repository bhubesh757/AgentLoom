# ingress

Rust edge service for AgentLoom (contract: `docs/CONTRACTS.md` v2 §D). Two jobs:

1. **Webhooks** `POST /hooks/{trigger_id}`: checks the HMAC signature and timestamp, caps the body, drops duplicate deliveries (Valkey `SET NX EX`), applies a per-tenant token bucket shared by all pods, then asks the API to start the run.
2. **Live run updates** `GET /v1/runs/{run_id}/events` (SSE): authorizes once against the API, then streams the run's Valkey stream to every browser watching that run with one shared reader per run.

## Endpoints
| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/healthz` | none | process up |
| GET | `/readyz` | none | Valkey + API reachable |
| GET | `/metrics` | none | Prometheus text; keep cluster-internal |
| POST | `/hooks/{trigger_id}` | HMAC (`X-AgentLoom-Signature`, `X-AgentLoom-Timestamp`) | 202 `{run_id, deduplicated}` |
| GET | `/v1/runs/{run_id}/events` | caller's `Authorization` (checked by the API) | SSE, `Last-Event-ID`, heartbeat every 15 s |

## Environment
| Var | Default | |
|---|---|---|
| `ING_SERVICE_TOKEN` | (required) | same value as the API's `AL_INTERNAL_TOKEN` |
| `ING_API_URL` | (required) | e.g. `http://api:8080` |
| `ING_REDIS_URL` | (required) | `redis://:<password>@valkey:6379/0`, or `rediss://...` for TLS |
| `ING_REDIS_CA_FILE` | (unset) | PEM CA for a `rediss://` server certificate from a private CA |
| `ING_PORT` | 8070 | |
| `ING_RATE_LIMIT_PER_MIN` / `ING_RATE_LIMIT_BURST` | 120 / same | per tenant, global across pods |
| `ING_MAX_BODY_BYTES` | 262144 | 256 KiB |
| `ING_MAX_SKEW_S` | 300 | signature timestamp window |
| `ING_CORS_ORIGINS` | empty | browser origins allowed on the SSE route |
| `ING_VALKEY_FAIL_OPEN` | true | Valkey down: skip dedupe/limits (API idempotency still protects) |
| `ING_LOG_FORMAT` | json | json \| pretty |
| `ING_OTEL_EXPORTER_OTLP_ENDPOINT` | unset | used only with `--features otel` (gRPC :4317) |
| others | | `ING_TRIGGER_CACHE_TTL_S`, `ING_AUTH_CACHE_TTL_S`, `ING_DEDUPE_WAIT_MS`, `ING_API_TIMEOUT_MS`, `ING_FIRE_ATTEMPTS`, `ING_HEARTBEAT_S`, `ING_SSE_BLOCK_MS`, `ING_MAX_ACTIVE_RUNS` (see `src/config.rs`) |

## Build, run, test
```bash
export CARGO_TARGET_DIR=/tmp/rust/target
cargo test                                   # needs a local redis-server for the store tests
cargo fmt --check && cargo clippy --all-targets -- -D warnings
ING_SERVICE_TOKEN=change-me ING_API_URL=http://127.0.0.1:8080 ING_REDIS_URL=redis://127.0.0.1:6379/0 \
  ING_LOG_FORMAT=pretty cargo run
curl -s localhost:8070/healthz                # {"status":"ok",...}
docker build -t agentloom/ingress:dev .       # needs a Docker daemon; --build-arg FEATURES=otel for OTLP
```

Image: distroless `cc-debian12:nonroot` (uid 65532), read-only root filesystem works, port 8070, probes `/healthz` (liveness) and `/readyz` (readiness).

## Known limits
- TLS to Redis/Valkey: `rediss://` uses rustls with the system and Mozilla roots; `ING_REDIS_CA_FILE` (PEM) trusts a private CA instead. Tested against a TLS `redis-server` (`tests/tls.rs`).
- `/metrics` has no auth: the Helm chart's NetworkPolicy keeps it to the monitoring namespace.
