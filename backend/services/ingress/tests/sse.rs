//! SSE fan-out over a real TCP listener, real redis-server, mock API for authorization.

mod common;

use common::*;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::time::Duration;

const T: Duration = Duration::from_secs(5);

async fn setup(
    r: &Redis,
) -> (
    String,
    std::sync::Arc<ingress::AppState>,
    std::sync::Arc<MockApi>,
    String,
) {
    let api = mock_api().await;
    let run = new_id();
    api.add_run(&run, TENANT_A, "running");
    let (base, st) = serve(config(&api, &r.url)).await;
    (base, st, api, run)
}

fn data(f: &Frame) -> Value {
    serde_json::from_str(&f.data).unwrap()
}

#[tokio::test]
async fn two_subscribers_share_one_reader_and_get_the_same_events() {
    let r = need_redis!();
    let (base, st, _api, run) = setup(&r).await;
    let mut a = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    let mut b = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    assert_eq!((a.status, b.status), (200, 200));
    assert_eq!(a.headers["content-type"], "text/event-stream");
    assert_eq!(a.headers["cache-control"], "no-store");
    assert!(
        wait_until(|| st.hubs.active_runs() == 1, T).await,
        "one reader for the run"
    );
    // Give both subscribers time to finish their (empty) history read.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let id1 = xadd(&r.url, &run, json!({"type": "step", "seq": 1})).await;
    let id2 = xadd(&r.url, &run, json!({"type": "status", "status": "running"})).await;
    let id3 = xadd(&r.url, &run, json!({"type": "done", "status": "succeeded"})).await;
    for c in [&mut a, &mut b] {
        let got = c.collect_until_end(T).await;
        let ids: Vec<_> = got.iter().map(|f| f.id.clone().unwrap()).collect();
        assert_eq!(ids, vec![id1.clone(), id2.clone(), id3.clone()]);
        let kinds: Vec<_> = got.iter().map(|f| f.event.clone().unwrap()).collect();
        assert_eq!(kinds, ["step", "status", "done"]);
        assert_eq!(data(&got[0])["seq"], 1);
    }
    assert!(
        wait_until(|| st.hubs.active_runs() == 0, T).await,
        "reader cleaned up"
    );
    assert_eq!(st.metrics.sse_connections.get(), 0);
}

#[tokio::test]
async fn late_subscriber_gets_history_first() {
    let r = need_redis!();
    let (base, _st, _api, run) = setup(&r).await;
    let id1 = xadd(&r.url, &run, json!({"type": "step", "seq": 1})).await;
    let mut c = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    let f = c.next_event(T).await.unwrap();
    assert_eq!(f.id.as_deref(), Some(id1.as_str()));
    let id2 = xadd(&r.url, &run, json!({"type": "done"})).await;
    let rest = c.collect_until_end(T).await;
    assert_eq!(rest.len(), 1);
    assert_eq!(rest[0].id.as_deref(), Some(id2.as_str()));
}

#[tokio::test]
async fn last_event_id_resumes_after_that_event() {
    let r = need_redis!();
    let (base, _st, _api, run) = setup(&r).await;
    let id1 = xadd(&r.url, &run, json!({"type": "step", "seq": 1})).await;
    let id2 = xadd(&r.url, &run, json!({"type": "step", "seq": 2})).await;
    let id3 = xadd(&r.url, &run, json!({"type": "step", "seq": 3})).await;
    let mut c = SseClient::connect(&base, &run, Some(USER_TOKEN), Some(&id1)).await;
    assert_eq!(c.next_event(T).await.unwrap().id.unwrap(), id2);
    assert_eq!(c.next_event(T).await.unwrap().id.unwrap(), id3);
    let id4 = xadd(&r.url, &run, json!({"type": "done"})).await;
    let rest = c.collect_until_end(T).await;
    assert_eq!(
        rest.iter()
            .map(|f| f.id.clone().unwrap())
            .collect::<Vec<_>>(),
        vec![id4]
    );
}

#[tokio::test]
async fn bad_last_event_id_is_400() {
    let r = need_redis!();
    let (base, _st, _api, run) = setup(&r).await;
    let c = SseClient::connect(&base, &run, Some(USER_TOKEN), Some("$")).await;
    assert_eq!(c.status, 400);
}

#[tokio::test]
async fn authorization_is_passed_through_from_the_api() {
    let r = need_redis!();
    let (base, _st, api, run) = setup(&r).await;
    // No header: refused locally, no API call.
    let c = SseClient::connect(&base, &run, None, None).await;
    assert_eq!(c.status, 401);
    assert_eq!(c.headers["www-authenticate"], "Bearer");
    assert_eq!(api.run_calls.load(Ordering::SeqCst), 0);
    // Bad token: the API's 401 problem+json is relayed.
    let c = SseClient::connect(&base, &run, Some("Bearer nope"), None).await;
    assert_eq!(c.status, 401);
    assert_eq!(c.headers["content-type"], "application/problem+json");
    assert!(c.body.contains("Not authenticated"), "{}", c.body);
    // Other tenant's run: the API's 404 (RLS) is relayed.
    let c = SseClient::connect(&base, &run, Some("Bearer user-tenant-b"), None).await;
    assert_eq!(c.status, 404);
    assert!(c.body.contains("Run not found"));
    // Malformed run id: 404 without an API call.
    let before = api.run_calls.load(Ordering::SeqCst);
    let c = SseClient::connect(&base, "not-a-uuid", Some(USER_TOKEN), None).await;
    assert_eq!(c.status, 404);
    assert_eq!(api.run_calls.load(Ordering::SeqCst), before);
}

#[tokio::test]
async fn authorization_is_cached_per_token_and_run() {
    let r = need_redis!();
    let (base, _st, api, run) = setup(&r).await;
    for _ in 0..3 {
        let c = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
        assert_eq!(c.status, 200);
        drop(c);
    }
    assert_eq!(api.run_calls.load(Ordering::SeqCst), 1);
    // A different token is checked on its own.
    let c = SseClient::connect(&base, &run, Some("Bearer user-tenant-b"), None).await;
    assert_eq!(c.status, 404);
    assert_eq!(api.run_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn api_down_during_authorization_is_503() {
    let r = need_redis!();
    let api = mock_api().await;
    let mut cfg = config(&api, &r.url);
    cfg.api_url = "http://127.0.0.1:9".into();
    let (base, _st) = serve(cfg).await;
    let c = SseClient::connect(&base, &new_id(), Some(USER_TOKEN), None).await;
    assert_eq!(c.status, 503);
    assert!(c.headers.contains_key("retry-after"));
}

#[tokio::test]
async fn finished_run_without_done_event_replays_and_closes() {
    let r = need_redis!();
    let (base, _st, api, _) = setup(&r).await;
    let run = new_id();
    api.add_run(&run, TENANT_A, "succeeded");
    let id1 = xadd(&r.url, &run, json!({"type": "step", "seq": 1})).await;
    let mut c = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    let got = c.collect_until_end(T).await;
    assert_eq!(
        got.iter()
            .map(|f| f.id.clone().unwrap())
            .collect::<Vec<_>>(),
        vec![id1]
    );
}

#[tokio::test]
async fn heartbeat_comments_keep_the_connection_alive() {
    let r = need_redis!();
    let api = mock_api().await;
    let run = new_id();
    api.add_run(&run, TENANT_A, "running");
    let mut cfg = config(&api, &r.url);
    cfg.heartbeat = Duration::from_millis(150);
    let (base, _st) = serve(cfg).await;
    let mut c = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    let first = c.next_frame(T).await.unwrap();
    assert_eq!(
        first.retry,
        Some(3000),
        "first frame sets the reconnect delay"
    );
    let hb = c.next_frame(T).await.unwrap();
    assert!(hb.comment, "{hb:?}");
}

#[tokio::test]
async fn reader_stops_when_the_last_subscriber_leaves() {
    let r = need_redis!();
    let (base, st, _api, run) = setup(&r).await;
    let a = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    let b = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    assert!(wait_until(|| st.metrics.sse_connections.get() == 2, T).await);
    assert_eq!(st.hubs.active_runs(), 1);
    drop(a);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(st.hubs.active_runs(), 1, "still one subscriber");
    drop(b);
    assert!(
        wait_until(|| st.hubs.active_runs() == 0, T).await,
        "reader released"
    );
    assert!(wait_until(|| st.metrics.sse_connections.get() == 0, T).await);
    assert_eq!(metric_value(&base, "ing_sse_active_runs").await, 0.0);
}

#[tokio::test]
async fn shutdown_ends_streams_politely() {
    let r = need_redis!();
    let (base, st, _api, run) = setup(&r).await;
    let mut c = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    assert_eq!(c.next_frame(T).await.unwrap().retry, Some(3000));
    st.shutdown.cancel();
    let bye = c.next_frame(T).await.unwrap();
    assert!(bye.comment && bye.retry == Some(1000), "{bye:?}");
    assert!(
        c.next_frame(T).await.is_none(),
        "stream closed after the goodbye"
    );
}

#[tokio::test]
async fn cors_allows_only_configured_origins() {
    let r = need_redis!();
    let api = mock_api().await;
    let mut cfg = config(&api, &r.url);
    cfg.cors_origins = vec!["https://app.example.com".into()];
    let (base, _st) = serve(cfg).await;
    let http = reqwest::Client::new();
    let pre = |origin: &str| {
        http.request(
            reqwest::Method::OPTIONS,
            format!("{base}/v1/runs/{}/events", new_id()),
        )
        .header("origin", origin)
        .header("access-control-request-method", "GET")
        .header(
            "access-control-request-headers",
            "authorization,last-event-id",
        )
        .send()
    };
    let ok = pre("https://app.example.com").await.unwrap();
    assert_eq!(
        ok.headers()["access-control-allow-origin"],
        "https://app.example.com"
    );
    let allowed = ok.headers()["access-control-allow-headers"]
        .to_str()
        .unwrap()
        .to_ascii_lowercase();
    assert!(
        allowed.contains("authorization") && allowed.contains("last-event-id"),
        "{allowed}"
    );
    let bad = pre("https://evil.example.com").await.unwrap();
    assert!(!bad.headers().contains_key("access-control-allow-origin"));
}

#[tokio::test]
async fn slow_subscriber_that_lags_catches_up_from_valkey() {
    let r = need_redis!();
    let api = mock_api().await;
    let run = new_id();
    api.add_run(&run, TENANT_A, "running");
    let mut cfg = config(&api, &r.url);
    cfg.sse_buffer = 16; // tiny broadcast buffer
    let (base, st) = serve(cfg).await;
    let mut c = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    assert!(wait_until(|| st.hubs.active_runs() == 1, T).await);
    tokio::time::sleep(Duration::from_millis(100)).await;
    // Burst far more events than the buffer holds before the client reads anything.
    let mut conn = redis_conn(&r.url).await;
    let mut pipe = redis::pipe();
    for i in 0..300 {
        pipe.cmd("XADD")
            .arg(format!("al:events:{run}"))
            .arg("*")
            .arg("data")
            .arg(json!({"type": "step", "seq": i}).to_string());
    }
    pipe.cmd("XADD")
        .arg(format!("al:events:{run}"))
        .arg("*")
        .arg("data")
        .arg(json!({"type": "done"}).to_string());
    let _: Vec<String> = pipe.query_async(&mut conn).await.unwrap();
    let got = c.collect_until_end(Duration::from_secs(10)).await;
    assert_eq!(got.len(), 301, "every event exactly once");
    let seqs: Vec<i64> = got[..300]
        .iter()
        .map(|f| data(f)["seq"].as_i64().unwrap())
        .collect();
    assert_eq!(
        seqs,
        (0..300).collect::<Vec<_>>(),
        "in order, no gaps or duplicates"
    );
}

#[tokio::test]
async fn joining_mid_stream_gives_every_event_once_in_order() {
    let r = need_redis!();
    let (base, st, _api, run) = setup(&r).await;
    // A first subscriber keeps the shared reader running.
    let mut first = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
    assert!(wait_until(|| st.hubs.active_runs() == 1, T).await);
    let url = r.url.clone();
    let run2 = run.clone();
    let writer = tokio::spawn(async move {
        let mut conn = redis_conn(&url).await;
        for i in 0..2000 {
            let _: String = redis::cmd("XADD")
                .arg(format!("al:events:{run2}"))
                .arg("*")
                .arg("data")
                .arg(json!({"type": "step", "seq": i}).to_string())
                .query_async(&mut conn)
                .await
                .unwrap();
            if i % 50 == 0 {
                tokio::task::yield_now().await;
            }
        }
        let _: String = redis::cmd("XADD")
            .arg(format!("al:events:{run2}"))
            .arg("*")
            .arg("data")
            .arg(json!({"type": "done"}).to_string())
            .query_async(&mut conn)
            .await
            .unwrap();
    });
    // Several subscribers join while events are being written.
    let mut joiners = Vec::new();
    for k in 0..8 {
        let base = base.clone();
        let run = run.clone();
        joiners.push(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(3 * k)).await;
            let mut c = SseClient::connect(&base, &run, Some(USER_TOKEN), None).await;
            c.collect_until_end(Duration::from_secs(20)).await
        }));
    }
    writer.await.unwrap();
    for j in joiners {
        let got = j.await.unwrap();
        assert_eq!(got.len(), 2001, "history + live = every event once");
        let seqs: Vec<i64> = got[..2000]
            .iter()
            .map(|f| data(f)["seq"].as_i64().unwrap())
            .collect();
        assert_eq!(seqs, (0..2000).collect::<Vec<_>>());
    }
    assert_eq!(
        first.collect_until_end(Duration::from_secs(20)).await.len(),
        2001
    );
}
