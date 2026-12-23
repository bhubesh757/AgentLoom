//! HTTP surface (CONTRACTS v2 §D): router, middleware, webhook and SSE handlers.

use crate::api::{ApiClient, AuthOutcome, FireOutcome};
use crate::config::Config;
use crate::hub::{Event, Hubs, Subscription};
use crate::metrics::Metrics;
use crate::signature::{self, SigError};
use crate::store::{self, Claim, PENDING_PREFIX, Store};
use crate::streamid::StreamId;
use crate::telemetry;
use crate::triggers::{Lookup, TriggerCache};
use axum::body::{Body, Bytes};
use axum::extract::rejection::BytesRejection;
use axum::extract::{DefaultBodyLimit, MatchedPath, Path, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use dashmap::DashMap;
use serde_json::value::RawValue;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc};
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::sync::CancellationToken;
use tower::ServiceBuilder;
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::trace::TraceLayer;
use tracing::{debug, error, info, warn};

pub const REQUEST_ID: &str = "x-request-id";
pub const SIGNATURE: &str = "x-agentloom-signature";
pub const TIMESTAMP: &str = "x-agentloom-timestamp";
pub const DELIVERY: &str = "x-agentloom-delivery";

pub struct AppState {
    pub cfg: Config,
    pub metrics: Arc<Metrics>,
    pub store: Arc<Store>,
    pub api: ApiClient,
    pub triggers: TriggerCache,
    pub hubs: Arc<Hubs>,
    /// False while draining after SIGTERM: readiness fails so the Service stops routing here.
    pub ready: AtomicBool,
    /// Cancelled at shutdown: every SSE stream ends politely and readers stop.
    pub shutdown: CancellationToken,
    /// sha256(authorization, run id) -> when the API said yes (non-terminal runs only).
    auth_cache: DashMap<[u8; 32], Instant>,
    readiness: Mutex<Option<(Instant, bool, bool)>>,
}

impl AppState {
    pub fn new(cfg: Config) -> Result<Arc<Self>, String> {
        let metrics = Arc::new(Metrics::new());
        let store = Arc::new(
            Store::with_ca(&cfg.redis_url, cfg.sse_block, redis_ca(&cfg)?)
                .map_err(|e| format!("ING_REDIS_URL: {e}"))?,
        );
        let shutdown = CancellationToken::new();
        let hubs = Hubs::new(
            store.clone(),
            metrics.clone(),
            cfg.sse_block,
            cfg.sse_buffer,
            cfg.max_active_runs,
            shutdown.clone(),
        );
        Ok(Arc::new(Self {
            api: ApiClient::new(&cfg),
            triggers: TriggerCache::new(
                cfg.trigger_cache_ttl,
                cfg.negative_cache_ttl,
                cfg.trigger_stale_ttl,
            ),
            metrics,
            store,
            hubs,
            ready: AtomicBool::new(true),
            shutdown,
            auth_cache: DashMap::new(),
            readiness: Mutex::new(None),
            cfg,
        }))
    }

    /// Periodic housekeeping (main calls it every minute).
    pub fn sweep(&self) {
        self.triggers.sweep();
        let ttl = self.cfg.auth_cache_ttl;
        self.auth_cache.retain(|_, at| at.elapsed() < ttl);
    }
}

/// PEM bytes of `ING_REDIS_CA_FILE`, if set.
fn redis_ca(cfg: &Config) -> Result<Option<Vec<u8>>, String> {
    cfg.redis_ca_file
        .as_deref()
        .map(|p| std::fs::read(p).map_err(|e| format!("ING_REDIS_CA_FILE {p}: {e}")))
        .transpose()
}

pub fn router(state: Arc<AppState>) -> Router {
    let mut sse = Router::new().route("/v1/runs/{run_id}/events", get(run_events));
    if !state.cfg.cors_origins.is_empty() {
        let origins: Vec<HeaderValue> = state
            .cfg
            .cors_origins
            .iter()
            .filter_map(|o| HeaderValue::from_str(o).ok())
            .collect();
        sse = sse.layer(
            CorsLayer::new()
                .allow_origin(AllowOrigin::list(origins))
                .allow_methods([Method::GET, Method::OPTIONS])
                .allow_headers([
                    header::AUTHORIZATION,
                    header::CONTENT_TYPE,
                    header::CACHE_CONTROL,
                    HeaderName::from_static("last-event-id"),
                    HeaderName::from_static(REQUEST_ID),
                ])
                .expose_headers([HeaderName::from_static(REQUEST_ID)])
                .max_age(Duration::from_secs(600)),
        );
    }
    let body_limit = state.cfg.max_body_bytes;
    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics))
        .route(
            "/hooks/{trigger_id}",
            post(webhook).layer(DefaultBodyLimit::max(body_limit)),
        )
        .merge(sse)
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(state.clone(), track_http))
        .layer(
            ServiceBuilder::new()
                .layer(SetRequestIdLayer::new(
                    HeaderName::from_static(REQUEST_ID),
                    MakeRequestUuid,
                ))
                .layer(TraceLayer::new_for_http().make_span_with(telemetry::make_span))
                .layer(PropagateRequestIdLayer::new(HeaderName::from_static(
                    REQUEST_ID,
                )))
                .layer(CatchPanicLayer::custom(|_| {
                    err(StatusCode::INTERNAL_SERVER_ERROR, "error", "internal error")
                })),
        )
        .with_state(state)
}

// ---------- helpers ----------

fn err(code: StatusCode, status: &str, reason: impl Into<String>) -> Response {
    (
        code,
        Json(json!({ "status": status, "reason": reason.into() })),
    )
        .into_response()
}

fn with_retry_after(mut r: Response, secs: u64) -> Response {
    r.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(secs.max(1)));
    r
}

fn header_str<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name).and_then(|v| v.to_str().ok())
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

fn is_uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok() && s.len() == 36
}

async fn not_found() -> Response {
    err(StatusCode::NOT_FOUND, "not_found", "no such route")
}

// ---------- middleware ----------

async fn track_http(State(st): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let route = req
        .extensions()
        .get::<MatchedPath>()
        .map_or_else(|| "unmatched".to_string(), |m| m.as_str().to_string());
    let t = Instant::now();
    let resp = next.run(req).await;
    st.metrics
        .requests
        .with_label_values(&[&route, resp.status().as_str()])
        .inc();
    st.metrics
        .duration
        .with_label_values(&[&route])
        .observe(t.elapsed().as_secs_f64());
    resp
}

// ---------- ops ----------

async fn healthz() -> Json<Value> {
    Json(json!({ "status": "ok", "version": env!("CARGO_PKG_VERSION") }))
}

async fn readyz(State(st): State<Arc<AppState>>) -> Response {
    if !st.ready.load(Ordering::Relaxed) {
        return err(StatusCode::SERVICE_UNAVAILABLE, "draining", "shutting down");
    }
    // Cache the dependency check for 2 s so frequent probes cannot hammer Valkey/API.
    let cached = *st.readiness.lock().expect("readiness lock");
    let (valkey, api) = match cached {
        Some((at, v, a)) if at.elapsed() < Duration::from_secs(2) => (v, a),
        _ => {
            let (v, a) = tokio::join!(
                tokio::time::timeout(Duration::from_secs(1), st.store.ping()),
                st.api.health()
            );
            let v = matches!(v, Ok(Ok(())));
            *st.readiness.lock().expect("readiness lock") = Some((Instant::now(), v, a));
            (v, a)
        }
    };
    let code = if valkey && api {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        Json(json!({
            "status": if code == StatusCode::OK { "ready" } else { "not_ready" },
            "valkey": valkey,
            "api": api,
            "active_runs": st.hubs.active_runs(),
        })),
    )
        .into_response()
}

async fn metrics(State(st): State<Arc<AppState>>) -> Response {
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        st.metrics.render(),
    )
        .into_response()
}

// ---------- webhooks ----------

/// The body as JSON for the API: valid JSON goes as is, anything else as a JSON string.
fn payload_of(body: &[u8]) -> Box<RawValue> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return RawValue::from_string("null".into()).expect("null");
    }
    if let Ok(raw) = serde_json::from_slice::<&RawValue>(body) {
        return raw.to_owned();
    }
    let s = String::from_utf8_lossy(body);
    RawValue::from_string(serde_json::to_string(&s).expect("string json")).expect("json string")
}

async fn webhook(
    State(st): State<Arc<AppState>>,
    Path(trigger_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let outcome = |o: &str| st.metrics.webhooks.with_label_values(&[o]).inc();
    let request_id = header_str(&headers, REQUEST_ID).unwrap_or("").to_string();
    let traceparent = header_str(&headers, "traceparent");

    // 1. Shape checks that need no I/O.
    if !is_uuid(&trigger_id) {
        outcome("not_found");
        return err(StatusCode::NOT_FOUND, "not_found", "unknown trigger");
    }
    let body = match body {
        Ok(b) => b,
        Err(r) if r.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            outcome("too_large");
            return err(
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                format!("body over {} bytes", st.cfg.max_body_bytes),
            );
        }
        Err(r) => {
            outcome("bad_request");
            return err(StatusCode::BAD_REQUEST, "invalid_request", r.body_text());
        }
    };

    // 2. Trigger (cached). Unknown and disabled look the same from outside.
    let trigger = match st.triggers.get(&st.api, &trigger_id, &request_id).await {
        Lookup::Found(t) if t.enabled => t,
        Lookup::Found(_) | Lookup::NotFound => {
            outcome("not_found");
            return err(StatusCode::NOT_FOUND, "not_found", "unknown trigger");
        }
        Lookup::Unavailable(why) => {
            outcome("unavailable");
            warn!(trigger_id, request_id, error = %why, "trigger lookup failed");
            return with_retry_after(
                err(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "unavailable",
                    "cannot check the trigger right now",
                ),
                5,
            );
        }
    };

    // 3. Signature + timestamp. One generic answer so a caller cannot tell which part failed.
    let sig_header = header_str(&headers, SIGNATURE);
    let now = unix_now();
    if let Err(e) = signature::verify(
        trigger.secret.as_bytes(),
        sig_header,
        header_str(&headers, TIMESTAMP),
        &body,
        now,
        st.cfg.max_skew_s,
    ) {
        let reason = match e {
            SigError::Stale => "stale",
            SigError::Missing => "missing",
            SigError::Malformed => "malformed",
            SigError::Mismatch => "mismatch",
        };
        outcome("bad_signature");
        info!(trigger_id, tenant_id = %trigger.tenant_id, request_id, reason, "webhook signature rejected");
        return err(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "invalid signature or timestamp",
        );
    }

    // 4. Dedupe + rate limit in Valkey.
    let window = trigger.dedupe_window_s;
    let ttl = Duration::from_secs(window.max(st.cfg.max_skew_s as u64));
    let mut dedupe_key = signature::dedupe_key(
        &trigger_id,
        header_str(&headers, DELIVERY),
        &body,
        now,
        window,
    );
    let sig_hex = sig_header
        .and_then(|s| s.trim().strip_prefix("sha256="))
        .unwrap_or("")
        .to_ascii_lowercase();
    let valkey_down = |op: &str, e: &redis::RedisError| {
        st.metrics.valkey_errors.with_label_values(&[op]).inc();
        warn!(trigger_id, request_id, error = %e, op, "valkey error on webhook path");
    };
    let fail_closed = || {
        outcome("unavailable");
        with_retry_after(
            err(
                StatusCode::SERVICE_UNAVAILABLE,
                "unavailable",
                "dedupe store unavailable",
            ),
            2,
        )
    };
    let replay_ttl = Duration::from_secs(2 * st.cfg.max_skew_s as u64);
    match st
        .store
        .replay_guard(
            &store::sig_key(&trigger.tenant_id, &trigger_id, &sig_hex),
            &dedupe_key,
            replay_ttl,
        )
        .await
    {
        Ok(Some(first)) if first != dedupe_key => {
            info!(
                trigger_id,
                request_id, "signed request replayed with another delivery id"
            );
            dedupe_key = first;
        }
        Ok(_) => {}
        Err(e) => {
            valkey_down("replay_guard", &e);
            if !st.cfg.valkey_fail_open {
                return fail_closed();
            }
        }
    }
    let keys = store::keys(&trigger.tenant_id, &trigger_id, &dedupe_key);
    let marker = format!("{PENDING_PREFIX}{}", uuid::Uuid::new_v4());
    let claimed = match st
        .store
        .claim(
            &keys,
            st.cfg.rate_limit_burst,
            st.cfg.rate_limit_per_min,
            &marker,
            st.cfg.pending_ttl,
        )
        .await
    {
        Ok(Claim::Claimed { .. }) => true,
        Ok(Claim::Duplicate(run_id)) => {
            st.metrics.dedup.inc();
            outcome("duplicate");
            debug!(trigger_id, request_id, run_id, "duplicate delivery");
            return duplicate(&run_id);
        }
        Ok(Claim::Pending) => {
            return wait_for_first(&st, &keys.dedupe, &trigger_id, &request_id).await;
        }
        Ok(Claim::Limited { retry_after_ms }) => {
            st.metrics.rate_limited.inc();
            outcome("rate_limited");
            let secs = retry_after_ms.div_ceil(1000).max(1);
            info!(trigger_id, tenant_id = %trigger.tenant_id, request_id, retry_after_s = secs, "tenant webhook rate limit");
            let mut r = with_retry_after(
                err(
                    StatusCode::TOO_MANY_REQUESTS,
                    "rate_limited",
                    format!("tenant webhook rate limit reached, retry in {secs}s"),
                ),
                secs,
            );
            r.headers_mut().insert(
                "x-ratelimit-limit",
                HeaderValue::from(st.cfg.rate_limit_per_min),
            );
            return r;
        }
        Err(e) => {
            valkey_down("claim", &e);
            if !st.cfg.valkey_fail_open {
                return fail_closed();
            }
            false // fail open: the API's idempotency key still dedupes
        }
    };

    // 5. Fire. Retries are safe: the API keys the run on the dedupe key.
    let payload = payload_of(&body);
    let res = st
        .api
        .fire(
            &trigger_id,
            &payload,
            &dedupe_key,
            &request_id,
            traceparent,
            || st.metrics.fire_retries.inc(),
        )
        .await;
    let release = || async {
        if claimed && let Err(e) = st.store.release(&keys.dedupe, &marker).await {
            valkey_down("release", &e);
        }
    };
    match res {
        FireOutcome::Fired {
            run_id,
            deduplicated,
        } => {
            if claimed && let Err(e) = st.store.complete(&keys.dedupe, &run_id, ttl).await {
                valkey_down("complete", &e);
            }
            info!(trigger_id, tenant_id = %trigger.tenant_id, request_id, run_id, deduplicated, "webhook fired");
            if deduplicated {
                st.metrics.dedup.inc();
                outcome("duplicate");
                duplicate(&run_id)
            } else {
                outcome("fired");
                (
                    StatusCode::ACCEPTED,
                    Json(json!({ "run_id": run_id, "deduplicated": false })),
                )
                    .into_response()
            }
        }
        FireOutcome::NotFound => {
            release().await;
            st.triggers.invalidate(&trigger_id);
            outcome("not_found");
            err(StatusCode::NOT_FOUND, "not_found", "unknown trigger")
        }
        FireOutcome::RateLimited { retry_after_s } => {
            release().await;
            outcome("rate_limited");
            with_retry_after(
                err(
                    StatusCode::TOO_MANY_REQUESTS,
                    "rate_limited",
                    "the platform is rate limiting this tenant",
                ),
                retry_after_s,
            )
        }
        FireOutcome::Rejected { status, body } => {
            release().await;
            outcome("rejected");
            // The API's body stays in our logs, not in the answer to an outside sender.
            warn!(trigger_id, request_id, status, body = %body.chars().take(500).collect::<String>(), "API refused the run");
            match status {
                409 => err(
                    StatusCode::CONFLICT,
                    "conflict",
                    "the flow cannot run now (not published?)",
                ),
                400 | 422 => err(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "invalid_request",
                    "the platform refused this payload",
                ),
                _ => {
                    error!(
                        trigger_id,
                        status, "API refused ingress (check ING_SERVICE_TOKEN)"
                    );
                    err(
                        StatusCode::BAD_GATEWAY,
                        "upstream_error",
                        "platform error, retry later",
                    )
                }
            }
        }
        FireOutcome::Failed(why) => {
            release().await;
            outcome("upstream_error");
            warn!(trigger_id, request_id, error = %why, "fire failed after retries");
            err(
                StatusCode::BAD_GATEWAY,
                "upstream_error",
                "platform unavailable, retry later",
            )
        }
    }
}

fn duplicate(run_id: &str) -> Response {
    (
        StatusCode::OK,
        Json(json!({ "run_id": run_id, "deduplicated": true })),
    )
        .into_response()
}

/// A duplicate arrived while the first delivery is still firing: wait briefly for its run id.
async fn wait_for_first(st: &AppState, key: &str, trigger_id: &str, request_id: &str) -> Response {
    let deadline = Instant::now() + st.cfg.dedupe_wait;
    loop {
        match st.store.get(key).await {
            Ok(Some(v)) if !v.starts_with(PENDING_PREFIX) => {
                st.metrics.dedup.inc();
                st.metrics.webhooks.with_label_values(&["duplicate"]).inc();
                return duplicate(&v);
            }
            Ok(None) => {
                // The first attempt failed and freed the key: ask the sender to retry.
                st.metrics.webhooks.with_label_values(&["retry"]).inc();
                return with_retry_after(
                    err(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "retry",
                        "an earlier copy of this delivery failed, retry",
                    ),
                    1,
                );
            }
            Ok(Some(_)) => {}
            Err(e) => {
                st.metrics.valkey_errors.with_label_values(&["get"]).inc();
                warn!(trigger_id, request_id, error = %e, "valkey error while waiting");
                break;
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    st.metrics.dedup.inc();
    st.metrics.webhooks.with_label_values(&["pending"]).inc();
    (
        StatusCode::ACCEPTED,
        Json(json!({ "run_id": null, "deduplicated": true, "status": "pending" })),
    )
        .into_response()
}

// ---------- SSE ----------

type SseTx = mpsc::Sender<Result<SseEvent, Infallible>>;

async fn run_events(
    State(st): State<Arc<AppState>>,
    Path(run_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let request_id = header_str(&headers, REQUEST_ID).unwrap_or("").to_string();
    if !is_uuid(&run_id) {
        return err(StatusCode::NOT_FOUND, "not_found", "unknown run");
    }
    let from = match header_str(&headers, "last-event-id").map(str::trim) {
        None | Some("") => StreamId::ZERO,
        Some(v) => match StreamId::parse(v) {
            Some(id) => id,
            None => {
                return err(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "Last-Event-ID must be a stream id like 1700000000000-0",
                );
            }
        },
    };
    let Some(auth) = header_str(&headers, "authorization").filter(|a| !a.trim().is_empty()) else {
        let mut r = err(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "missing Authorization",
        );
        r.headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return r;
    };

    // Authorize once per connection by asking the API (it owns auth, roles and RLS).
    let cache_key: [u8; 32] = {
        let mut h = Sha256::new();
        h.update(auth.as_bytes());
        h.update([0]);
        h.update(run_id.as_bytes());
        h.finalize().into()
    };
    let cached = !st.cfg.auth_cache_ttl.is_zero()
        && st
            .auth_cache
            .get(&cache_key)
            .is_some_and(|at| at.elapsed() < st.cfg.auth_cache_ttl);
    let terminal = if cached {
        false
    } else {
        match st
            .api
            .authorize_run(
                &run_id,
                auth,
                &request_id,
                header_str(&headers, "traceparent"),
            )
            .await
        {
            AuthOutcome::Allowed { terminal } => {
                if !terminal && !st.cfg.auth_cache_ttl.is_zero() {
                    st.auth_cache.insert(cache_key, Instant::now());
                }
                terminal
            }
            AuthOutcome::Denied {
                status,
                content_type,
                body,
            } => {
                let mut r = Response::new(Body::from(body));
                *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::FORBIDDEN);
                if let Some(ct) = content_type.and_then(|c| HeaderValue::from_str(&c).ok()) {
                    r.headers_mut().insert(header::CONTENT_TYPE, ct);
                }
                return r;
            }
            AuthOutcome::Unavailable(why) => {
                warn!(run_id, request_id, error = %why, "run authorization unavailable");
                return with_retry_after(
                    err(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "unavailable",
                        "cannot authorize right now",
                    ),
                    2,
                );
            }
        }
    };

    let sub = match st.hubs.subscribe(&run_id) {
        Ok(s) => s,
        Err(_) => {
            warn!(run_id, "max active runs reached on this pod");
            return with_retry_after(
                err(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "busy",
                    "too many live runs on this node",
                ),
                5,
            );
        }
    };
    let (tx, rx) = mpsc::channel(64);
    st.metrics.sse_connections.inc();
    tokio::spawn(pump(st.clone(), sub, run_id, from, terminal, tx));
    let mut r = Sse::new(ReceiverStream::new(rx))
        .keep_alive(KeepAlive::new().interval(st.cfg.heartbeat).text("ping"))
        .into_response();
    let h = r.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert("x-accel-buffering", HeaderValue::from_static("no"));
    r
}

struct ConnGuard(Arc<Metrics>);
impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.sse_connections.dec();
    }
}

fn frame(e: &Event) -> SseEvent {
    SseEvent::default()
        .id(e.id.to_string())
        .event(e.kind.clone())
        .data(e.data.clone())
}

enum Step {
    Continue,
    /// `done` was sent, or the client went away.
    Stop,
}

/// Send everything in Valkey after `last`. Returns Stop after `done` or a closed client.
async fn catch_up(st: &AppState, key: &str, last: &mut StreamId, tx: &SseTx) -> Step {
    const PAGE: usize = 500;
    loop {
        let page = match st.store.range_after(key, *last, PAGE).await {
            Ok(p) => p,
            Err(e) => {
                st.metrics
                    .valkey_errors
                    .with_label_values(&["xrange"])
                    .inc();
                warn!(stream = key, error = %e, "history read failed; continuing with live events");
                return Step::Continue;
            }
        };
        let n = page.len();
        for (id, data) in page {
            let ev = Event::from_entry(id, data);
            *last = id;
            if tx.send(Ok(frame(&ev))).await.is_err() || ev.is_done() {
                return Step::Stop;
            }
        }
        if n < PAGE {
            return Step::Continue;
        }
    }
}

/// One subscriber: history from Valkey, then live events from the shared reader.
async fn pump(
    st: Arc<AppState>,
    mut sub: Subscription,
    run_id: String,
    from: StreamId,
    terminal: bool,
    tx: SseTx,
) {
    let _guard = ConnGuard(st.metrics.clone());
    let key = store::events_key(&run_id);
    let bye = |tx: SseTx| async move {
        let _ = tx
            .send(Ok(SseEvent::default()
                .retry(Duration::from_millis(1_000))
                .comment("server shutting down, reconnect")))
            .await;
    };
    // Tell the browser how fast to reconnect.
    if tx
        .send(Ok(SseEvent::default().retry(Duration::from_millis(3_000))))
        .await
        .is_err()
    {
        return;
    }
    tokio::select! {
        _ = st.shutdown.cancelled() => return bye(tx).await,
        _ = tx.closed() => return,
        _ = sub.started() => {}
    }
    let mut last = from;
    if let Step::Stop = catch_up(&st, &key, &mut last, &tx).await {
        return;
    }
    if terminal {
        // Finished run whose stream has no `done` (expired/trimmed): history was all of it.
        return;
    }
    loop {
        let msg = tokio::select! {
            _ = st.shutdown.cancelled() => return bye(tx).await,
            _ = tx.closed() => return,
            m = sub.rx.recv() => m,
        };
        match msg {
            Ok(ev) => {
                if ev.id <= last {
                    continue; // already sent from history
                }
                last = ev.id;
                if tx.send(Ok(frame(&ev))).await.is_err() || ev.is_done() {
                    return;
                }
            }
            Err(broadcast::error::RecvError::Lagged(n)) => {
                st.metrics.sse_lagged.inc();
                debug!(
                    run_id,
                    skipped = n,
                    "subscriber lagged, catching up from Valkey"
                );
                if let Step::Stop = catch_up(&st, &key, &mut last, &tx).await {
                    return;
                }
            }
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}
