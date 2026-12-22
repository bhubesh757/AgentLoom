//! HTTP surface (CONTRACTS §8): router, middleware, handlers.

use crate::config::Config;
use crate::guardrails::{self, Kind};
use crate::metrics::Metrics;
use crate::ratelimit::RateLimiter;
use crate::telemetry;
use crate::tools::{Handler, HttpPolicy, Registry, Risk, ToolCtx, ToolError};
use axum::body::{Body, Bytes};
use axum::extract::rejection::BytesRejection;
use axum::extract::{DefaultBodyLimit, MatchedPath, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;
use subtle::ConstantTimeEq;
use tower::ServiceBuilder;
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::trace::TraceLayer;
use tracing::{info, warn};

pub const REQUEST_ID: &str = "x-request-id";

pub struct AppState {
    pub cfg: Config,
    pub registry: Registry,
    pub limiter: RateLimiter,
    pub metrics: Metrics,
    pub ctx: Arc<ToolCtx>,
    pub ready: AtomicBool,
    token_hash: [u8; 32],
    catalog: Bytes,
}

impl AppState {
    pub fn new(cfg: Config) -> Arc<Self> {
        let registry = Registry::new();
        guardrails::warm_up();
        let catalog = Bytes::from(serde_json::to_vec(&registry.catalog()).expect("catalog json"));
        let ctx = Arc::new(ToolCtx {
            http: HttpPolicy {
                allowlist: cfg.http_allowlist.clone(),
                timeout: cfg.http_timeout,
                max_bytes: cfg.http_max_response_bytes,
                max_redirects: cfg.http_max_redirects,
                allow_loopback: cfg.allow_loopback_for_tests,
            },
        });
        Arc::new(Self {
            token_hash: Sha256::digest(cfg.service_token.as_bytes()).into(),
            limiter: RateLimiter::new(cfg.rate_limit_per_min),
            metrics: Metrics::new(),
            ready: AtomicBool::new(true),
            registry,
            catalog,
            ctx,
            cfg,
        })
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    let v1 = Router::new()
        .route("/tools", get(list_tools))
        .route("/execute", post(execute))
        .route("/guardrails/check", post(guardrail_check))
        .route_layer(middleware::from_fn_with_state(state.clone(), auth));

    let body_limit = state.cfg.max_body_bytes;
    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics))
        .nest("/v1", v1)
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(state.clone(), track_http))
        .layer(DefaultBodyLimit::max(body_limit))
        .layer(
            ServiceBuilder::new()
                .layer(SetRequestIdLayer::new(
                    header::HeaderName::from_static(REQUEST_ID),
                    MakeRequestUuid,
                ))
                .layer(TraceLayer::new_for_http().make_span_with(telemetry::make_span))
                .layer(PropagateRequestIdLayer::new(
                    header::HeaderName::from_static(REQUEST_ID),
                ))
                .layer(CatchPanicLayer::custom(|_| {
                    err(StatusCode::INTERNAL_SERVER_ERROR, "error", "internal error")
                })),
        )
        .with_state(state)
}

// ---------- responses ----------

fn err(code: StatusCode, status: &str, reason: impl Into<String>) -> Response {
    (
        code,
        Json(json!({ "status": status, "reason": reason.into() })),
    )
        .into_response()
}

fn err_details(code: StatusCode, status: &str, reason: &str, details: Vec<String>) -> Response {
    (
        code,
        Json(json!({ "status": status, "reason": reason, "details": details })),
    )
        .into_response()
}

async fn not_found() -> Response {
    err(StatusCode::NOT_FOUND, "not_found", "no such route")
}

// ---------- middleware ----------

async fn auth(State(st): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let presented = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.strip_prefix("Bearer ")
                .or_else(|| v.strip_prefix("bearer "))
        })
        .map(str::trim);
    // Hash first so the comparison is constant-time and length-independent.
    let ok = presented.is_some_and(|t| {
        let h: [u8; 32] = Sha256::digest(t.as_bytes()).into();
        bool::from(h.ct_eq(&st.token_hash))
    });
    if !ok {
        let mut r = err(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "missing or invalid service token",
        );
        r.headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return r;
    }
    next.run(req).await
}

async fn track_http(State(st): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let route = req
        .extensions()
        .get::<MatchedPath>()
        .map_or_else(|| "unmatched".to_string(), |m| m.as_str().to_string());
    let method = req.method().as_str().to_string();
    let t = Instant::now();
    let resp = next.run(req).await;
    st.metrics
        .http_requests
        .with_label_values(&[&route, &method, resp.status().as_str()])
        .inc();
    st.metrics
        .http_duration
        .with_label_values(&[&route, &method])
        .observe(t.elapsed().as_secs_f64());
    resp
}

// ---------- ops endpoints ----------

async fn healthz() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

async fn readyz(State(st): State<Arc<AppState>>) -> Response {
    if st.ready.load(Ordering::Relaxed) {
        Json(json!({ "status": "ready", "tools": st.registry.ids().len() })).into_response()
    } else {
        err(StatusCode::SERVICE_UNAVAILABLE, "draining", "shutting down")
    }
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

async fn list_tools(State(st): State<Arc<AppState>>) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "max-age=60"),
        ],
        Body::from(st.catalog.clone()),
    )
        .into_response()
}

// ---------- body helper ----------

fn read_body<T: for<'de> Deserialize<'de>>(
    body: Result<Bytes, BytesRejection>,
) -> Result<T, Response> {
    let bytes = body.map_err(|e| {
        if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            err(
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                "request body is too large",
            )
        } else {
            err(StatusCode::BAD_REQUEST, "invalid_request", e.body_text())
        }
    })?;
    serde_json::from_slice(&bytes).map_err(|e| {
        err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_request",
            format!("invalid JSON body: {e}"),
        )
    })
}

// ---------- /v1/execute ----------

#[derive(Deserialize)]
struct ExecuteReq {
    tenant_id: String,
    #[serde(default)]
    run_id: Option<String>,
    tool_id: String,
    #[serde(default)]
    args: Option<Box<RawValue>>,
    #[serde(default)]
    approval_id: Option<String>,
}

fn valid_id(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Walk a JSON value and redact PII/secrets in every string. Returns the redaction list.
fn redact_value(v: &mut Value, path: &mut String, out: &mut Vec<Value>) {
    match v {
        Value::String(s) => {
            let hits = guardrails::scan_sensitive(s);
            if !hits.is_empty() {
                for h in &hits {
                    out.push(json!({ "kind": h.kind.as_str(), "type": h.kind_type, "path": path.as_str() }));
                }
                *s = guardrails::apply_redactions(s, &hits);
            }
        }
        Value::Array(a) => {
            for (i, x) in a.iter_mut().enumerate() {
                let len = path.len();
                path.push_str(&format!("[{i}]"));
                redact_value(x, path, out);
                path.truncate(len);
            }
        }
        Value::Object(m) => {
            for (k, x) in m.iter_mut() {
                let len = path.len();
                path.push('.');
                path.push_str(k);
                redact_value(x, path, out);
                path.truncate(len);
            }
        }
        _ => {}
    }
}

async fn execute(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let started = Instant::now();
    let req: ExecuteReq = match read_body(body) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let known = st.registry.get(&req.tool_id);
    // Bounded label: unknown ids never become a metric label.
    let label = known.map_or("unknown", |t| t.def.id);
    let count = |status: &str| {
        st.metrics
            .execute_total
            .with_label_values(&[label, status])
            .inc()
    };
    let request_id = headers
        .get(REQUEST_ID)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let run_id = req.run_id.as_deref().unwrap_or("");

    if !valid_id(&req.tenant_id) {
        count("invalid_args");
        return err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_request",
            "tenant_id must be 1-64 chars of [A-Za-z0-9_-]",
        );
    }
    let raw_len = req.args.as_ref().map_or(0, |r| r.get().len());
    if raw_len > st.cfg.max_args_bytes {
        count("too_large");
        return err(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            format!("args are {raw_len} bytes, limit {}", st.cfg.max_args_bytes),
        );
    }
    if let Err(wait) = st.limiter.check(&req.tenant_id) {
        st.metrics.rate_limited.inc();
        count("rate_limited");
        let secs = wait.as_secs_f64().ceil().max(1.0) as u64;
        let mut r = err(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            format!("tenant rate limit reached, retry in {secs}s"),
        );
        r.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from(secs));
        return r;
    }
    let Some(tool) = known else {
        count("not_found");
        return err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("unknown tool {:?}", req.tool_id),
        );
    };
    let args: Value = match req
        .args
        .as_deref()
        .map(|r| serde_json::from_str::<Value>(r.get()))
    {
        None => json!({}),
        Some(Ok(Value::Null)) => json!({}),
        Some(Ok(v)) => v,
        Some(Err(e)) => {
            count("invalid_args");
            return err(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_args",
                format!("args: {e}"),
            );
        }
    };
    let errors = crate::tools::schema_errors(&tool.validator, &args, 20);
    if !errors.is_empty() {
        count("invalid_args");
        return err_details(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_args",
            "args do not match the tool's input_schema",
            errors,
        );
    }
    let approval = req
        .approval_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if tool.def.risk == Risk::High && approval.is_none() {
        count("needs_approval");
        info!(tool = tool.def.id, tenant_id = %req.tenant_id, run_id, request_id, "tool needs approval");
        return Json(json!({
            "status": "needs_approval",
            "tool_id": tool.def.id,
            "risk": tool.def.risk.as_str(),
            "reason": format!("{} is a high-risk tool and needs a human approval_id", tool.def.id),
        }))
        .into_response();
    }

    let fut = async {
        match tool.def.handler {
            Handler::Sync(f) => {
                let a = args.clone();
                tokio::task::spawn_blocking(move || f(&a))
                    .await
                    .map_err(|_| ())
            }
            Handler::Async(f) => Ok(f(args.clone(), st.ctx.clone()).await),
        }
    };
    let exec_started = Instant::now();
    let result = tokio::time::timeout(st.cfg.tool_timeout, fut).await;
    st.metrics
        .execute_duration
        .with_label_values(&[label, tool.metric_mode()])
        .observe(exec_started.elapsed().as_secs_f64());

    let (code, status, body) = match result {
        Err(_) => (
            StatusCode::GATEWAY_TIMEOUT,
            "timeout",
            json!({ "status": "timeout", "reason": format!("tool exceeded {} ms", st.cfg.tool_timeout.as_millis()) }),
        ),
        Ok(Err(())) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "error",
            json!({ "status": "error", "reason": "tool crashed" }),
        ),
        Ok(Ok(Err(ToolError::InvalidArgs(m)))) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_args",
            json!({ "status": "invalid_args", "reason": m }),
        ),
        Ok(Ok(Err(ToolError::Denied(m)))) => (
            StatusCode::FORBIDDEN,
            "denied",
            json!({ "status": "denied", "reason": m }),
        ),
        Ok(Ok(Err(ToolError::Upstream(m)))) => (
            StatusCode::BAD_GATEWAY,
            "upstream_error",
            json!({ "status": "upstream_error", "reason": m }),
        ),
        Ok(Ok(Ok(mut output))) => {
            let mut redactions = Vec::new();
            if tool.def.redact_output {
                redact_value(&mut output, &mut String::from("$"), &mut redactions);
            }
            let latency_ms = (started.elapsed().as_secs_f64() * 1e6).round() / 1e3;
            (
                StatusCode::OK,
                "ok",
                json!({ "status": "ok", "tool_id": tool.def.id, "output": output, "redactions": redactions, "latency_ms": latency_ms }),
            )
        }
    };
    count(status);
    if code.is_server_error() || code == StatusCode::FORBIDDEN {
        warn!(tool = tool.def.id, tenant_id = %req.tenant_id, run_id, request_id, status, approval_id = approval, "tool call failed");
    } else {
        info!(tool = tool.def.id, tenant_id = %req.tenant_id, run_id, request_id, status, approval_id = approval,
              latency_ms = started.elapsed().as_millis() as u64, "tool call");
    }
    (code, Json(body)).into_response()
}

// ---------- /v1/guardrails/check ----------

#[derive(Deserialize, Default)]
struct GuardOptions {
    max_length: Option<usize>,
    topics: Option<Vec<String>>,
    injection_threshold: Option<f64>,
}

#[derive(Deserialize)]
struct GuardReq {
    text: String,
    #[serde(default)]
    direction: Option<String>,
    #[serde(default)]
    policies: Option<Vec<String>>,
    #[serde(default)]
    options: Option<GuardOptions>,
}

fn span(text: &str, s: usize, e: usize) -> Value {
    json!({ "start": guardrails::char_offset(text, s), "end": guardrails::char_offset(text, e) })
}

async fn guardrail_check(
    State(st): State<Arc<AppState>>,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let req: GuardReq = match read_body(body) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let direction = req.direction.as_deref().unwrap_or("input");
    if !matches!(direction, "input" | "output") {
        return err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_request",
            "direction must be input or output",
        );
    }
    let kinds: Vec<Kind> = match &req.policies {
        None => Kind::ALL.to_vec(),
        Some(list) => {
            let mut v = Vec::new();
            let mut unknown = Vec::new();
            for p in list {
                match serde_json::from_value::<Kind>(json!(p)) {
                    Ok(k) if !v.contains(&k) => v.push(k),
                    Ok(_) => {}
                    Err(_) => unknown.push(p.clone()),
                }
            }
            if !unknown.is_empty() {
                return err_details(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "invalid_request",
                    "unknown policy kind(s); allowed: pii-redaction, secret-leak, prompt-injection, max-length, topic-block",
                    unknown,
                );
            }
            v
        }
    };
    let opts = req.options.unwrap_or_default();
    let text = req.text.as_str();
    let mut findings: Vec<Value> = Vec::new();

    // Redaction kinds.
    let want_pii = kinds.contains(&Kind::PiiRedaction);
    let want_secret = kinds.contains(&Kind::SecretLeak);
    let hits = match (want_pii, want_secret) {
        (true, true) => guardrails::scan_sensitive(text),
        (true, false) => guardrails::scan_pii(text, None),
        (false, true) => guardrails::scan_secrets(text),
        (false, false) => Vec::new(),
    };
    for h in &hits {
        findings.push(json!({
            "kind": h.kind.as_str(),
            "action": "redact",
            "type": h.kind_type,
            "message": format!("{} redacted", h.kind_type.replace('_', " ")),
            "span": span(text, h.start, h.end),
        }));
    }
    if kinds.contains(&Kind::PromptInjection) {
        let threshold = opts
            .injection_threshold
            .unwrap_or(st.cfg.injection_threshold)
            .clamp(0.0, 1.0);
        let r = guardrails::score_injection(text);
        if !r.signals.is_empty() && r.score >= threshold {
            let mut f = json!({
                "kind": "prompt-injection",
                "action": "block",
                "message": format!("possible prompt injection (score {:.2} >= {:.2}): {}", r.score, threshold, r.signals.join(", ")),
                "score": r.score,
                "signals": r.signals,
            });
            if let Some((s, e)) = r.first_span {
                f["span"] = span(text, s, e);
            }
            findings.push(f);
        }
    }
    if kinds.contains(&Kind::MaxLength) {
        let max = opts.max_length.unwrap_or(st.cfg.guardrail_max_length);
        let n = text.chars().count();
        if n > max {
            findings.push(json!({ "kind": "max-length", "action": "block", "message": format!("text is {n} chars, limit {max}") }));
        }
    }
    if kinds.contains(&Kind::TopicBlock) {
        let topics = opts.topics.unwrap_or_else(|| st.cfg.blocked_topics.clone());
        for (topic, (s, e)) in guardrails::find_topics(text, &topics) {
            findings.push(json!({ "kind": "topic-block", "action": "block", "message": format!("blocked topic: {topic}"), "span": span(text, s, e) }));
        }
    }
    for f in &findings {
        if let Some(k) = f["kind"].as_str() {
            st.metrics.guardrail_findings.with_label_values(&[k]).inc();
        }
    }
    let allowed = !findings.iter().any(|f| f["action"] == "block");
    Json(json!({
        "allowed": allowed,
        "direction": direction,
        "findings": findings,
        "redacted_text": guardrails::apply_redactions(text, &hits),
    }))
    .into_response()
}
