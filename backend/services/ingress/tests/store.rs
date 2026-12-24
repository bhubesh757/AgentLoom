//! Valkey store against a real redis-server: the Lua claim script, release, replay guard,
//! and fast failure when Valkey is down.

mod common;

use common::*;
use ingress::ratelimit::{Decision, step};
use ingress::store::{self, Claim, Store};
use std::time::{Duration, Instant};

fn store(url: &str) -> Store {
    Store::new(url, Duration::from_secs(1)).unwrap()
}

#[tokio::test]
async fn claim_then_duplicate_then_complete() {
    let r = need_redis!();
    let s = store(&r.url);
    let k = store::keys(TENANT_A, "trg", "key-1");
    let ttl = Duration::from_secs(60);
    assert_eq!(
        s.claim(&k, 10, 60, "~pending:a", ttl).await.unwrap(),
        Claim::Claimed { remaining: 9 }
    );
    assert_eq!(
        s.claim(&k, 10, 60, "~pending:b", ttl).await.unwrap(),
        Claim::Pending
    );
    s.complete(&k.dedupe, "run-1", ttl).await.unwrap();
    assert_eq!(
        s.claim(&k, 10, 60, "~pending:c", ttl).await.unwrap(),
        Claim::Duplicate("run-1".into())
    );
}

#[tokio::test]
async fn release_only_deletes_our_own_marker() {
    let r = need_redis!();
    let s = store(&r.url);
    let k = store::keys(TENANT_A, "trg", "key-2");
    let ttl = Duration::from_secs(60);
    s.claim(&k, 10, 60, "~pending:mine", ttl).await.unwrap();
    s.release(&k.dedupe, "~pending:other").await.unwrap();
    assert_eq!(
        s.get(&k.dedupe).await.unwrap().as_deref(),
        Some("~pending:mine")
    );
    s.release(&k.dedupe, "~pending:mine").await.unwrap();
    assert_eq!(s.get(&k.dedupe).await.unwrap(), None);
    // After a completed run, a late release from a stale attempt must not delete it.
    s.complete(&k.dedupe, "run-9", ttl).await.unwrap();
    s.release(&k.dedupe, "~pending:mine").await.unwrap();
    assert_eq!(s.get(&k.dedupe).await.unwrap().as_deref(), Some("run-9"));
}

#[tokio::test]
async fn pending_marker_expires_so_a_crashed_pod_frees_the_key() {
    let r = need_redis!();
    let s = store(&r.url);
    let k = store::keys(TENANT_A, "trg", "key-3");
    s.claim(&k, 10, 60, "~pending:x", Duration::from_millis(80))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(matches!(
        s.claim(&k, 10, 60, "~pending:y", Duration::from_secs(5))
            .await
            .unwrap(),
        Claim::Claimed { .. }
    ));
}

#[tokio::test]
async fn lua_bucket_matches_the_rust_model() {
    let r = need_redis!();
    let s = store(&r.url);
    // capacity 3, 60/min: the 4th distinct claim in the same instant is limited ~1 s.
    let mut model = None;
    for i in 0..4 {
        let k = store::keys(TENANT_B, "trg", &format!("k{i}"));
        let got = s
            .claim(&k, 3, 60, "~pending:z", Duration::from_secs(5))
            .await
            .unwrap();
        let (want, b) = step(model, 0, 3.0, 60.0);
        model = Some(b);
        match (got, want) {
            (Claim::Claimed { remaining }, Decision::Allowed { remaining: w }) => {
                assert_eq!(remaining, w, "claim {i}")
            }
            (Claim::Limited { retry_after_ms }, Decision::Limited { retry_after_ms: w }) => {
                // The server clock moved a few ms between calls; allow for it.
                assert!(
                    retry_after_ms <= w && retry_after_ms + 50 >= w,
                    "{retry_after_ms} vs {w}"
                );
            }
            (g, w) => panic!("claim {i}: lua {g:?} vs model {w:?}"),
        }
    }
    // The limited claim left no dedupe marker behind.
    let k = store::keys(TENANT_B, "trg", "k3");
    assert_eq!(s.get(&k.dedupe).await.unwrap(), None);
}

#[tokio::test]
async fn replay_guard_returns_the_first_key() {
    let r = need_redis!();
    let s = store(&r.url);
    let sk = store::sig_key(TENANT_A, "trg", "abcd");
    let ttl = Duration::from_secs(60);
    assert_eq!(s.replay_guard(&sk, "first", ttl).await.unwrap(), None);
    assert_eq!(
        s.replay_guard(&sk, "second", ttl).await.unwrap().as_deref(),
        Some("first")
    );
}

#[tokio::test]
async fn valkey_down_fails_fast_and_the_breaker_skips_retries() {
    let s = store("redis://127.0.0.1:9");
    let t = Instant::now();
    assert!(s.ping().await.is_err());
    assert!(
        t.elapsed() < Duration::from_millis(1_500),
        "first failure took {:?}",
        t.elapsed()
    );
    let t = Instant::now();
    for _ in 0..20 {
        assert!(s.ping().await.is_err());
    }
    assert!(
        t.elapsed() < Duration::from_millis(100),
        "breaker open: no new connects, took {:?}",
        t.elapsed()
    );
}

#[tokio::test]
async fn store_recovers_when_valkey_comes_back() {
    let r = need_redis!();
    let port = r.port;
    let s = Store::with_timeouts(
        &r.url,
        Duration::from_secs(1),
        Duration::from_millis(300),
        Duration::from_millis(200),
    )
    .unwrap();
    s.ping().await.unwrap();
    drop(r); // Valkey dies
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(s.ping().await.is_err());
    let _back = redis_on(port); // ... and comes back
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if s.ping().await.is_ok() {
            break;
        }
        assert!(Instant::now() < deadline, "store did not recover");
    }
}
