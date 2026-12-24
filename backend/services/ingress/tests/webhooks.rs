//! Webhook path: in-process router (oneshot) + real redis-server + mock API.

mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::*;
use http_body_util::BodyExt;
use ingress::signature::sign;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::time::Duration;
use tower::ServiceExt;

struct Hook<'a> {
    trigger: &'a str,
    body: Vec<u8>,
    ts: i64,
    secret: &'a str,
    delivery: Option<&'a str>,
    sig: Option<String>,
}

impl<'a> Hook<'a> {
    fn new(trigger: &'a str, body: Value) -> Self {
        Self {
            trigger,
            body: body.to_string().into_bytes(),
            ts: now(),
            secret: SECRET,
            delivery: None,
            sig: None,
        }
    }
    fn delivery(mut self, d: &'a str) -> Self {
        self.delivery = Some(d);
        self
    }
    fn request(&self) -> Request<Body> {
        let sig = self
            .sig
            .clone()
            .unwrap_or_else(|| sign(self.secret.as_bytes(), self.ts, &self.body));
        let mut b = Request::post(format!("/hooks/{}", self.trigger))
            .header("content-type", "application/json")
            .header("x-agentloom-signature", sig)
            .header("x-agentloom-timestamp", self.ts.to_string());
        if let Some(d) = self.delivery {
            b = b.header("x-agentloom-delivery", d);
        }
        b.body(Body::from(self.body.clone())).unwrap()
    }
}

async fn send(app: &Router, req: Request<Body>) -> (StatusCode, axum::http::HeaderMap, Value) {
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let v = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into()));
    (status, headers, v)
}

/// Mock API with one enabled trigger for tenant A.
async fn setup() -> (std::sync::Arc<MockApi>, String) {
    let api = mock_api().await;
    let t = new_id();
    api.add_trigger(&t, TENANT_A, true, 900);
    (api, t)
}

#[tokio::test]
async fn valid_hook_fires_a_run() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, _) = app(config(&api, &r.url));
    let req = Hook::new(&t, json!({"ticket": 42}))
        .delivery("d-1")
        .request();
    let (s, h, v) = send(&app, req).await;
    assert_eq!(s, StatusCode::ACCEPTED, "{v}");
    assert_eq!(v["deduplicated"], false);
    let run_id = v["run_id"].as_str().unwrap();
    assert_eq!(run_id.len(), 36);
    assert!(h.contains_key("x-request-id"));
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 1);
    let (hdrs, body) = api.fire_bodies.lock().unwrap()[0].clone();
    assert_eq!(
        body["payload"],
        json!({"ticket": 42}),
        "payload is the JSON body"
    );
    assert_eq!(body["dedupe_key"].as_str().unwrap().len(), 64);
    assert_eq!(
        hdrs["authorization"].to_str().unwrap(),
        format!("Bearer {SERVICE_TOKEN}")
    );
    assert_eq!(
        hdrs["x-request-id"], h["x-request-id"],
        "request id is propagated"
    );
}

#[tokio::test]
async fn non_json_body_is_sent_as_a_string() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, _) = app(config(&api, &r.url));
    let mut hook = Hook::new(&t, json!(null));
    hook.body = b"a=1&b=two".to_vec();
    let (s, _, _) = send(&app, hook.request()).await;
    assert_eq!(s, StatusCode::ACCEPTED);
    let body = api.fire_bodies.lock().unwrap()[0].1.clone();
    assert_eq!(body["payload"], json!("a=1&b=two"));
}

#[tokio::test]
async fn bad_signature_is_401_and_never_fires() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, _) = app(config(&api, &r.url));
    let mut hook = Hook::new(&t, json!({"a": 1}));
    hook.secret = "wrong-secret";
    let (s, h, v) = send(&app, hook.request()).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    assert_eq!(v["status"], "unauthorized");
    assert_eq!(
        v["reason"], "invalid signature or timestamp",
        "no hint which part failed"
    );
    assert!(!h.contains_key("www-authenticate"));
    // Missing headers are the same 401.
    let req = Request::post(format!("/hooks/{t}"))
        .body(Body::from("{}"))
        .unwrap();
    let (s, _, _) = send(&app, req).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn stale_timestamp_is_401() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, _) = app(config(&api, &r.url));
    let mut hook = Hook::new(&t, json!({"a": 1}));
    hook.ts = now() - 301;
    let (s, _, v) = send(&app, hook.request()).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "{v}");
    hook.ts = now() + 400;
    let (s, _, _) = send(&app, hook.request()).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn oversized_body_is_413() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let mut cfg = config(&api, &r.url);
    cfg.max_body_bytes = 1024;
    let (app, _) = app(cfg);
    let mut hook = Hook::new(&t, json!(null));
    hook.body = vec![b'x'; 1025];
    let (s, _, v) = send(&app, hook.request()).await;
    assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE, "{v}");
    assert_eq!(v["status"], "too_large");
    hook.body = vec![b'x'; 1024];
    let (s, _, _) = send(&app, hook.request()).await;
    assert_eq!(s, StatusCode::ACCEPTED, "exactly the limit is fine");
}

#[tokio::test]
async fn unknown_disabled_or_malformed_trigger_is_404() {
    let r = need_redis!();
    let (api, _) = setup().await;
    let disabled = new_id();
    api.add_trigger(&disabled, TENANT_A, false, 900);
    let (app, _) = app(config(&api, &r.url));
    for t in [new_id(), disabled] {
        let (s, _, v) = send(&app, Hook::new(&t, json!({})).request()).await;
        assert_eq!(s, StatusCode::NOT_FOUND, "{t}: {v}");
        assert_eq!(v["status"], "not_found");
    }
    let before = api.lookup_calls.load(Ordering::SeqCst);
    let (s, _, _) = send(&app, Hook::new("not-a-uuid", json!({})).request()).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(
        api.lookup_calls.load(Ordering::SeqCst),
        before,
        "no API call for garbage ids"
    );
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn trigger_lookups_are_cached_including_misses() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, _) = app(config(&api, &r.url));
    for i in 0..3 {
        let d = format!("d-{i}");
        let (s, _, _) = send(&app, Hook::new(&t, json!({"i": i})).delivery(&d).request()).await;
        assert_eq!(s, StatusCode::ACCEPTED);
    }
    let unknown = new_id();
    for _ in 0..3 {
        send(&app, Hook::new(&unknown, json!({})).request()).await;
    }
    assert_eq!(api.lookup_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn cached_trigger_survives_an_api_lookup_outage() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let mut cfg = config(&api, &r.url);
    cfg.trigger_cache_ttl = Duration::ZERO; // always refresh, so the outage is hit
    let (app, _) = app(cfg);
    let (s, _, _) = send(&app, Hook::new(&t, json!({"n": 1})).request()).await;
    assert_eq!(s, StatusCode::ACCEPTED);
    api.down.store(true, Ordering::SeqCst);
    let (s, _, v) = send(&app, Hook::new(&t, json!({"n": 2})).request()).await;
    assert_eq!(
        s,
        StatusCode::ACCEPTED,
        "stale trigger used while the API is down: {v}"
    );
    // An uncached trigger cannot be checked: 503 with Retry-After, not 404.
    let other = new_id();
    api.add_trigger(&other, TENANT_A, true, 900);
    let (s, h, _) = send(&app, Hook::new(&other, json!({})).request()).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
    assert!(h.contains_key("retry-after"));
}

#[tokio::test]
async fn duplicate_delivery_returns_the_first_run_and_fires_once() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, _) = app(config(&api, &r.url));
    let (s1, _, v1) = send(
        &app,
        Hook::new(&t, json!({"a": 1})).delivery("gh-123").request(),
    )
    .await;
    assert_eq!(s1, StatusCode::ACCEPTED);
    // Sender retry: same delivery id, a new timestamp and signature.
    let mut again = Hook::new(&t, json!({"a": 1})).delivery("gh-123");
    again.ts += 1;
    let (s2, _, v2) = send(&app, again.request()).await;
    assert_eq!(s2, StatusCode::OK, "{v2}");
    assert_eq!(v2["deduplicated"], true);
    assert_eq!(v2["run_id"], v1["run_id"]);
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn same_body_without_delivery_id_is_deduplicated() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, _) = app(config(&api, &r.url));
    let (_, _, v1) = send(&app, Hook::new(&t, json!({"same": true})).request()).await;
    let (s2, _, v2) = send(&app, Hook::new(&t, json!({"same": true})).request()).await;
    assert_eq!(s2, StatusCode::OK);
    assert_eq!(v2["run_id"], v1["run_id"]);
    let (s3, _, v3) = send(&app, Hook::new(&t, json!({"same": false})).request()).await;
    assert_eq!(s3, StatusCode::ACCEPTED);
    assert_ne!(v3["run_id"], v1["run_id"]);
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn replay_with_a_rewritten_delivery_header_is_caught() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, _) = app(config(&api, &r.url));
    let hook = Hook::new(&t, json!({"pay": 100})).delivery("d-orig");
    let (_, _, v1) = send(&app, hook.request()).await;
    // Attacker captured the request and changes only the unsigned delivery header.
    let mut replay = Hook::new(&t, json!({"pay": 100})).delivery("d-forged");
    replay.ts = hook.ts;
    let (s, _, v2) = send(&app, replay.request()).await;
    assert_eq!(s, StatusCode::OK, "{v2}");
    assert_eq!(v2["run_id"], v1["run_id"]);
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn concurrent_duplicate_waits_for_the_first_run_id() {
    let r = need_redis!();
    let (api, t) = setup().await;
    *api.fire_delay.lock().unwrap() = Duration::from_millis(300);
    let (app, _) = app(config(&api, &r.url));
    let a = send(
        &app,
        Hook::new(&t, json!({"x": 1})).delivery("race").request(),
    );
    let b = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        send(
            &app,
            Hook::new(&t, json!({"x": 1})).delivery("race").request(),
        )
        .await
    };
    let ((sa, _, va), (sb, _, vb)) = tokio::join!(a, b);
    assert_eq!(sa, StatusCode::ACCEPTED);
    assert_eq!(sb, StatusCode::OK, "{vb}");
    assert_eq!(vb["run_id"], va["run_id"]);
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn concurrent_duplicate_answers_pending_when_the_wait_runs_out() {
    let r = need_redis!();
    let (api, t) = setup().await;
    *api.fire_delay.lock().unwrap() = Duration::from_millis(400);
    let mut cfg = config(&api, &r.url);
    cfg.dedupe_wait = Duration::from_millis(50);
    let (app, _) = app(cfg);
    let a = send(
        &app,
        Hook::new(&t, json!({"x": 1})).delivery("race2").request(),
    );
    let b = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        send(
            &app,
            Hook::new(&t, json!({"x": 1})).delivery("race2").request(),
        )
        .await
    };
    let ((sa, _, _), (sb, _, vb)) = tokio::join!(a, b);
    assert_eq!(sa, StatusCode::ACCEPTED);
    assert_eq!(sb, StatusCode::ACCEPTED);
    assert_eq!(
        vb,
        json!({"run_id": null, "deduplicated": true, "status": "pending"})
    );
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn tenant_rate_limit_is_429_with_retry_after() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let t2 = new_id();
    api.add_trigger(&t2, TENANT_A, true, 900); // same tenant, other trigger
    let tb = new_id();
    api.add_trigger(&tb, TENANT_B, true, 900);
    let mut cfg = config(&api, &r.url);
    cfg.rate_limit_per_min = 6; // 1 token per 10 s
    cfg.rate_limit_burst = 2;
    // Two pods sharing one Valkey: the limit is global.
    let (pod1, _) = app(cfg.clone());
    let (pod2, _) = app(cfg);
    let (s, _, _) = send(&pod1, Hook::new(&t, json!({"n": 1})).request()).await;
    assert_eq!(s, StatusCode::ACCEPTED);
    let (s, _, _) = send(&pod2, Hook::new(&t2, json!({"n": 2})).request()).await;
    assert_eq!(s, StatusCode::ACCEPTED);
    let (s, h, v) = send(&pod1, Hook::new(&t, json!({"n": 3})).request()).await;
    assert_eq!(s, StatusCode::TOO_MANY_REQUESTS, "{v}");
    assert_eq!(v["status"], "rate_limited");
    let retry: u64 = h["retry-after"].to_str().unwrap().parse().unwrap();
    assert!((1..=10).contains(&retry), "{retry}");
    // A duplicate of an earlier delivery is still answered (no token needed).
    let (s, _, _) = send(&pod2, Hook::new(&t, json!({"n": 1})).request()).await;
    assert_eq!(s, StatusCode::OK);
    // Another tenant has its own bucket.
    let (s, _, _) = send(&pod2, Hook::new(&tb, json!({"n": 4})).request()).await;
    assert_eq!(s, StatusCode::ACCEPTED);
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn api_5xx_is_retried_then_502_and_the_key_is_freed() {
    let r = need_redis!();
    let (api, t) = setup().await;
    api.set_fire(FireMode::Always(503));
    let (app, _) = app(config(&api, &r.url));
    let (s, _, v) = send(
        &app,
        Hook::new(&t, json!({"a": 1})).delivery("d-5xx").request(),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
    assert_eq!(v["status"], "upstream_error");
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 3, "3 attempts");
    // The sender retries later: not stuck on "pending", it fires.
    api.set_fire(FireMode::Ok);
    let (s, _, v) = send(
        &app,
        Hook::new(&t, json!({"a": 1})).delivery("d-5xx").request(),
    )
    .await;
    assert_eq!(s, StatusCode::ACCEPTED, "{v}");
}

#[tokio::test]
async fn api_5xx_then_success_is_202() {
    let r = need_redis!();
    let (api, t) = setup().await;
    api.set_fire(FireMode::FailFirst(502, 2));
    let (app, _) = app(config(&api, &r.url));
    let (s, _, v) = send(&app, Hook::new(&t, json!({"a": 1})).request()).await;
    assert_eq!(s, StatusCode::ACCEPTED, "{v}");
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn api_4xx_is_not_retried() {
    let r = need_redis!();
    let (api, t) = setup().await;
    api.set_fire(FireMode::Always(409));
    let (app, _) = app(config(&api, &r.url));
    let (s, _, v) = send(&app, Hook::new(&t, json!({"a": 1})).request()).await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 1);
    api.set_fire(FireMode::Always(401)); // our service token is wrong: our problem, not the sender's
    let (s, _, _) = send(&app, Hook::new(&t, json!({"a": 2})).request()).await;
    assert_eq!(s, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn api_timeout_is_retried_then_502() {
    let r = need_redis!();
    let (api, t) = setup().await;
    *api.fire_delay.lock().unwrap() = Duration::from_millis(500);
    let mut cfg = config(&api, &r.url);
    cfg.api_timeout = Duration::from_millis(100);
    let (app, _) = app(cfg);
    let (s, _, v) = send(&app, Hook::new(&t, json!({})).request()).await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
    assert_eq!(api.fire_calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn api_unreachable_for_lookup_is_503() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let mut cfg = config(&api, &r.url);
    cfg.api_url = "http://127.0.0.1:9".into();
    let (app, _) = app(cfg);
    let (s, h, v) = send(&app, Hook::new(&t, json!({})).request()).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert!(h.contains_key("retry-after"));
}

#[tokio::test]
async fn valkey_down_fails_open_or_closed_as_configured() {
    let api = mock_api().await;
    let t = new_id();
    api.add_trigger(&t, TENANT_A, true, 900);
    let open = config(&api, "redis://127.0.0.1:9");
    let (app_open, _) = app(open.clone());
    let (s, _, v) = send(&app_open, Hook::new(&t, json!({"a": 1})).request()).await;
    assert_eq!(
        s,
        StatusCode::ACCEPTED,
        "fail-open fires; the API idempotency key still dedupes: {v}"
    );
    let (s, _, v) = send(&app_open, Hook::new(&t, json!({"a": 1})).request()).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["deduplicated"], true, "API-side dedupe reported");
    let mut closed = open;
    closed.valkey_fail_open = false;
    let (app_closed, _) = app(closed);
    let (s, _, _) = send(&app_closed, Hook::new(&t, json!({"a": 2})).request()).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn ops_endpoints_and_metrics() {
    let r = need_redis!();
    let (api, t) = setup().await;
    let (app, st) = app(config(&api, &r.url));
    send(&app, Hook::new(&t, json!({"a": 1})).request()).await;
    send(&app, Hook::new(&t, json!({"a": 1})).request()).await;
    let get = |p: &str| Request::get(p).body(Body::empty()).unwrap();
    let (s, _, v) = send(&app, get("/healthz")).await;
    assert_eq!((s, v["status"].as_str()), (StatusCode::OK, Some("ok")));
    let (s, _, v) = send(&app, get("/readyz")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["valkey"], true);
    assert_eq!(v["api"], true);
    let (_, _, m) = send(&app, get("/metrics")).await;
    let m = m.as_str().unwrap();
    for want in [
        r#"ing_requests_total{route="/hooks/{trigger_id}",status="202"} 1"#,
        r#"ing_requests_total{route="/hooks/{trigger_id}",status="200"} 1"#,
        "ing_webhook_dedup_total 1",
        "ing_sse_connections 0",
        "ing_request_duration_seconds_bucket",
        r#"ing_webhooks_total{outcome="fired"} 1"#,
    ] {
        assert!(m.contains(want), "missing {want}\n{m}");
    }
    // Draining: readiness fails first.
    st.ready.store(false, Ordering::SeqCst);
    let (s, _, _) = send(&app, get("/readyz")).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn readyz_reports_dependencies() {
    let api = mock_api().await;
    let (app, _) = app(config(&api, "redis://127.0.0.1:9"));
    let (s, _, v) = send(&app, Request::get("/readyz").body(Body::empty()).unwrap()).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(v["valkey"], false);
    assert_eq!(v["api"], true);
}
