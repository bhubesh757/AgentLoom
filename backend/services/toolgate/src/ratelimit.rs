//! Per-tenant token bucket (in memory). Capacity = rate per minute; refills continuously.
//! One instance per pod: with N replicas the effective limit is N x rate. A Redis-backed
//! limiter is the follow-up if a strict global limit is needed (see README).

use dashmap::DashMap;
use std::time::{Duration, Instant};

#[derive(Debug)]
struct Bucket {
    tokens: f64,
    last: Instant,
}

pub struct RateLimiter {
    capacity: f64,
    per_sec: f64,
    buckets: DashMap<String, Bucket>,
}

impl RateLimiter {
    pub fn new(per_min: u32) -> Self {
        let capacity = f64::from(per_min.max(1));
        Self {
            capacity,
            per_sec: capacity / 60.0,
            buckets: DashMap::new(),
        }
    }

    /// Take one token. `Err(retry_after)` when the bucket is empty.
    pub fn check(&self, key: &str) -> Result<(), Duration> {
        self.check_at(key, Instant::now())
    }

    pub fn check_at(&self, key: &str, now: Instant) -> Result<(), Duration> {
        let mut b = self.buckets.entry(key.to_string()).or_insert(Bucket {
            tokens: self.capacity,
            last: now,
        });
        let elapsed = now.saturating_duration_since(b.last).as_secs_f64();
        b.tokens = (b.tokens + elapsed * self.per_sec).min(self.capacity);
        b.last = now;
        if b.tokens >= 1.0 {
            b.tokens -= 1.0;
            Ok(())
        } else {
            Err(Duration::from_secs_f64((1.0 - b.tokens) / self.per_sec))
        }
    }

    /// Drop buckets idle long enough to be full again (keeps memory bounded).
    pub fn sweep(&self, now: Instant) {
        let full_after = Duration::from_secs_f64(self.capacity / self.per_sec);
        self.buckets
            .retain(|_, b| now.saturating_duration_since(b.last) < full_after);
    }

    pub fn len(&self) -> usize {
        self.buckets.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buckets.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_empties_and_refills() {
        let rl = RateLimiter::new(60); // 1 per second
        let t0 = Instant::now();
        for _ in 0..60 {
            assert!(rl.check_at("t1", t0).is_ok());
        }
        let wait = rl.check_at("t1", t0).unwrap_err();
        assert!(
            wait <= Duration::from_secs(1) && wait > Duration::from_millis(900),
            "{wait:?}"
        );
        assert!(rl.check_at("t2", t0).is_ok(), "tenants are isolated");
        assert!(rl.check_at("t1", t0 + Duration::from_millis(1100)).is_ok());
    }

    #[test]
    fn sweep_removes_idle() {
        let rl = RateLimiter::new(60);
        let t0 = Instant::now();
        rl.check_at("a", t0).unwrap();
        rl.sweep(t0 + Duration::from_secs(30));
        assert_eq!(rl.len(), 1);
        rl.sweep(t0 + Duration::from_secs(61));
        assert!(rl.is_empty());
    }
}
