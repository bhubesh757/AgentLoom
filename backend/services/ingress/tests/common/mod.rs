//! Test harness: a real `redis-server` on a free port, an in-process mock of the Python API,
//! and helpers to sign webhooks and read SSE streams.
#![allow(dead_code)]

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use ingress::{AppState, Config, router};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::TcpListener as StdListener;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub const SERVICE_TOKEN: &str = "svc-token-change-me";
pub const SECRET: &str = "whsec-test-change-me";
pub const USER_TOKEN: &str = "Bearer user-tenant-a";
pub const TENANT_A: &str = "aaaaaaaa-0000-4000-8000-000000000001";
pub const TENANT_B: &str = "bbbbbbbb-0000-4000-8000-000000000002";

// ---------------- redis ----------------

pub struct Redis {
    child: Child,
    pub url: String,
    pub port: u16,
}

impl Drop for Redis {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> u16 {
    StdListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn redis_bin() -> Option<&'static str> {
    ["valkey-server", "redis-server"].into_iter().find(|b| {
        Command::new(b)
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok()
    })
}

fn spawn_redis(bin: &str, port: u16) -> Option<Redis> {
    let child = Command::new(bin)
        .args([
            "--port",
            &port.to_string(),
            "--bind",
            "127.0.0.1",
            "--save",
            "",
            "--appendonly",
            "no",
            "--protected-mode",
            "no",
            "--loglevel",
            "warning",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn redis");
    let r = Redis {
        child,
        url: format!("redis://127.0.0.1:{port}"),
        port,
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(c) = redis::Client::open(r.url.as_str())
            && let Ok(mut conn) = c.get_connection()
            && redis::cmd("PING").query::<String>(&mut conn).is_ok()
        {
            return Some(r);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    None
}

/// Start `redis-server` (or `valkey-server`). `None` (and a message) when neither exists.
pub fn redis() -> Option<Redis> {
    let Some(bin) = redis_bin() else {
        eprintln!("SKIP: redis-server/valkey-server not on PATH; Valkey-backed tests skipped");
        return None;
    };
    for _ in 0..5 {
        if let Some(r) = spawn_redis(bin, free_port()) {
            return Some(r);
        }
    }
    panic!("redis-server did not start");
}

/// Start a server on a given port (to simulate Valkey coming back after an outage).
pub fn redis_on(port: u16) -> Redis {
    spawn_redis(redis_bin().expect("redis binary"), port).expect("redis restart")
}

macro_rules! need_redis {
    () => {
        match common::redis() {
            Some(r) => r,
            None => return,
        }
    };
}
pub(crate) use need_redis;

pub async fn redis_conn(url: &str) -> redis::aio::MultiplexedConnection {
    redis::Client::open(url)
        .unwrap()
        .get_multiplexed_async_connection()
        .await
        .unwrap()
}

/// XADD one event the way the Python side does (one field `data` with a JSON object).
pub async fn xadd(url: &str, run_id: &str, event: Value) -> String {
    let mut c = redis_conn(url).await;
    redis::cmd("XADD")
        .arg(format!("al:events:{run_id}"))
        .arg("*")
        .arg("data")
        .arg(event.to_string())
        .query_async(&mut c)
        .await
        .unwrap()
}

// ---------------- mock API ----------------

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FireMode {
    Ok,
    /// Fail with this status for the first `n` calls, then succeed.
    FailFirst(u16, usize),
    /// Always answer this status.
    Always(u16),
}

pub struct MockApi {
    pub url: String,
    pub fire_calls: AtomicUsize,
    pub lookup_calls: AtomicUsize,
    pub run_calls: AtomicUsize,
    pub fire_mode: Mutex<FireMode>,
    pub fire_delay: Mutex<Duration>,
    pub fire_bodies: Mutex<Vec<(HeaderMap, Value)>>,
    pub triggers: Mutex<HashMap<String, Value>>,
    /// dedupe_key -> run id (the API's idempotency key).
    pub runs_by_key: Mutex<HashMap<String, String>>,
    /// run id -> (tenant, status)
    pub runs: Mutex<HashMap<String, (String, String)>>,
    pub down: std::sync::atomic::AtomicBool,
}

impl MockApi {
    pub fn add_trigger(&self, id: &str, tenant: &str, enabled: bool, window: u64) {
        self.triggers.lock().unwrap().insert(
            id.to_string(),
            json!({"id": id, "tenant_id": tenant, "flow_id": "f-1", "secret": SECRET,
                   "dedupe_window_s": window, "enabled": enabled}),
        );
    }

    pub fn add_run(&self, id: &str, tenant: &str, status: &str) {
        self.runs
            .lock()
            .unwrap()
            .insert(id.into(), (tenant.into(), status.into()));
    }

    pub fn set_fire(&self, m: FireMode) {
        *self.fire_mode.lock().unwrap() = m;
    }
}

fn problem(status: StatusCode, title: &str) -> Response {
    (
        status,
        [("content-type", "application/problem+json")],
        json!({"type": "about:blank", "title": title, "status": status.as_u16()}).to_string(),
    )
        .into_response()
}

fn bearer_ok(h: &HeaderMap) -> bool {
    h.get("authorization").and_then(|v| v.to_str().ok()) == Some(&format!("Bearer {SERVICE_TOKEN}"))
}

async fn m_trigger(
    State(m): State<Arc<MockApi>>,
    Path(id): Path<String>,
    h: HeaderMap,
) -> Response {
    if m.down.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    m.lookup_calls.fetch_add(1, Ordering::SeqCst);
    if !bearer_ok(&h) {
        return problem(StatusCode::UNAUTHORIZED, "bad service token");
    }
    match m.triggers.lock().unwrap().get(&id) {
        Some(t) => Json(t.clone()).into_response(),
        None => problem(StatusCode::NOT_FOUND, "no trigger"),
    }
}

async fn m_fire(
    State(m): State<Arc<MockApi>>,
    Path(id): Path<String>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let n = m.fire_calls.fetch_add(1, Ordering::SeqCst);
    m.fire_bodies
        .lock()
        .unwrap()
        .push((h.clone(), body.clone()));
    if !bearer_ok(&h) {
        return problem(StatusCode::UNAUTHORIZED, "bad service token");
    }
    let delay = *m.fire_delay.lock().unwrap();
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
    match *m.fire_mode.lock().unwrap() {
        FireMode::Always(s) => {
            return problem(StatusCode::from_u16(s).unwrap(), "configured failure");
        }
        FireMode::FailFirst(s, k) if n < k => {
            return problem(StatusCode::from_u16(s).unwrap(), "configured failure");
        }
        _ => {}
    }
    if !m.triggers.lock().unwrap().contains_key(&id) {
        return problem(StatusCode::NOT_FOUND, "no trigger");
    }
    let key = body["dedupe_key"].as_str().unwrap_or_default().to_string();
    let mut map = m.runs_by_key.lock().unwrap();
    let (run_id, dedup) = match map.get(&key) {
        Some(r) => (r.clone(), true),
        None => {
            let r = uuid::Uuid::new_v4().to_string();
            map.insert(key, r.clone());
            (r, false)
        }
    };
    (
        StatusCode::CREATED,
        Json(json!({"run_id": run_id, "deduplicated": dedup})),
    )
        .into_response()
}

async fn m_run(State(m): State<Arc<MockApi>>, Path(id): Path<String>, h: HeaderMap) -> Response {
    m.run_calls.fetch_add(1, Ordering::SeqCst);
    let tenant = match h.get("authorization").and_then(|v| v.to_str().ok()) {
        Some("Bearer user-tenant-a") => TENANT_A,
        Some("Bearer user-tenant-b") => TENANT_B,
        _ => return problem(StatusCode::UNAUTHORIZED, "Not authenticated"),
    };
    match m.runs.lock().unwrap().get(&id) {
        Some((t, status)) if t == tenant => {
            Json(json!({"id": id, "status": status})).into_response()
        }
        _ => problem(StatusCode::NOT_FOUND, "Run not found"),
    }
}

async fn m_health(State(m): State<Arc<MockApi>>) -> Response {
    if m.down.load(Ordering::SeqCst) {
        StatusCode::SERVICE_UNAVAILABLE.into_response()
    } else {
        Json(json!({"status": "ok"})).into_response()
    }
}

pub async fn mock_api() -> Arc<MockApi> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let m = Arc::new(MockApi {
        url: format!("http://{addr}"),
        fire_calls: AtomicUsize::new(0),
        lookup_calls: AtomicUsize::new(0),
        run_calls: AtomicUsize::new(0),
        fire_mode: Mutex::new(FireMode::Ok),
        fire_delay: Mutex::new(Duration::ZERO),
        fire_bodies: Mutex::new(Vec::new()),
        triggers: Mutex::new(HashMap::new()),
        runs_by_key: Mutex::new(HashMap::new()),
        runs: Mutex::new(HashMap::new()),
        down: false.into(),
    });
    let app = Router::new()
        .route("/healthz", get(m_health))
        .route("/internal/v1/triggers/{id}", get(m_trigger))
        .route("/internal/v1/triggers/{id}/fire", post(m_fire))
        .route("/v1/runs/{id}", get(m_run))
        .with_state(m.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    m
}

// ---------------- ingress ----------------

pub fn config(api: &MockApi, redis_url: &str) -> Config {
    Config::for_tests(&api.url, redis_url, SERVICE_TOKEN)
}

pub fn app(cfg: Config) -> (Router, Arc<AppState>) {
    let st = AppState::new(cfg).expect("state");
    (router(st.clone()), st)
}

/// Serve on a real TCP port (needed for streaming SSE). Returns base URL and the state.
pub async fn serve(cfg: Config) -> (String, Arc<AppState>) {
    let st = AppState::new(cfg).expect("state");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = router(st.clone());
    let token: CancellationToken = st.shutdown.clone();
    tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move { token.cancelled().await })
            .await
            .unwrap()
    });
    (format!("http://{addr}"), st)
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

// ---------------- SSE client ----------------

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Frame {
    pub id: Option<String>,
    pub event: Option<String>,
    pub data: String,
    pub comment: bool,
    pub retry: Option<u64>,
}

/// Parse complete SSE frames out of `buf`, leaving any partial frame in place.
pub fn parse_frames(buf: &mut String) -> Vec<Frame> {
    let mut out = Vec::new();
    while let Some(pos) = buf.find("\n\n") {
        let raw: String = buf.drain(..pos + 2).collect();
        let mut f = Frame::default();
        let mut data = Vec::new();
        for line in raw.lines() {
            if let Some(c) = line.strip_prefix(':') {
                let _ = c;
                f.comment = true;
            } else if let Some((k, v)) = line.split_once(':') {
                let v = v.strip_prefix(' ').unwrap_or(v);
                match k {
                    "id" => f.id = Some(v.into()),
                    "event" => f.event = Some(v.into()),
                    "data" => data.push(v.to_string()),
                    "retry" => f.retry = v.parse().ok(),
                    _ => {}
                }
            }
        }
        f.data = data.join("\n");
        out.push(f);
    }
    out
}

pub struct SseClient {
    pub status: u16,
    pub headers: reqwest::header::HeaderMap,
    stream: Option<futures_util::stream::BoxStream<'static, reqwest::Result<bytes::Bytes>>>,
    buf: String,
    pending: std::collections::VecDeque<Frame>,
    pub body: String,
}

impl SseClient {
    pub async fn connect(
        base: &str,
        run_id: &str,
        auth: Option<&str>,
        last_id: Option<&str>,
    ) -> Self {
        let client = reqwest::Client::new();
        let mut rb = client.get(format!("{base}/v1/runs/{run_id}/events"));
        if let Some(a) = auth {
            rb = rb.header("authorization", a);
        }
        if let Some(l) = last_id {
            rb = rb.header("last-event-id", l);
        }
        let resp = rb.send().await.unwrap();
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        if status != 200 {
            let body = resp.text().await.unwrap_or_default();
            return Self {
                status,
                headers,
                stream: None,
                buf: String::new(),
                pending: Default::default(),
                body,
            };
        }
        Self {
            status,
            headers,
            stream: Some(resp.bytes_stream().boxed()),
            buf: String::new(),
            pending: Default::default(),
            body: String::new(),
        }
    }

    /// Next frame (data events and comments), or None when the server closed the stream.
    pub async fn next_frame(&mut self, timeout: Duration) -> Option<Frame> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Some(f) = self.pending.pop_front() {
                return Some(f);
            }
            let s = self.stream.as_mut()?;
            match tokio::time::timeout_at(deadline, s.next()).await {
                Err(_) => panic!("timed out waiting for an SSE frame"),
                Ok(None) => {
                    self.stream = None;
                    return None;
                }
                Ok(Some(Err(e))) => panic!("stream error: {e}"),
                Ok(Some(Ok(b))) => {
                    self.buf.push_str(&String::from_utf8_lossy(&b));
                    self.pending.extend(parse_frames(&mut self.buf));
                }
            }
        }
    }

    /// Next frame that carries an event (skips comments and retry-only frames).
    pub async fn next_event(&mut self, timeout: Duration) -> Option<Frame> {
        loop {
            let f = self.next_frame(timeout).await?;
            if f.id.is_some() || f.event.is_some() {
                return Some(f);
            }
        }
    }

    /// All remaining events until the server closes the stream.
    pub async fn collect_until_end(&mut self, timeout: Duration) -> Vec<Frame> {
        let mut out = Vec::new();
        while let Some(f) = self.next_event(timeout).await {
            out.push(f);
        }
        out
    }
}

pub async fn metric_value(base: &str, name: &str) -> f64 {
    let text = reqwest::get(format!("{base}/metrics"))
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    text.lines()
        .find(|l| l.starts_with(name) && l[name.len()..].starts_with([' ', '{']))
        .and_then(|l| l.rsplit(' ').next())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.0)
}

pub async fn wait_until<F: Fn() -> bool>(f: F, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if f() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    f()
}
