//! Per-tenant token bucket kept in Valkey so the limit is global across ingress pods.
//!
//! The bucket logic runs inside one Lua script (atomic, server clock via `TIME`, so pod clock
//! skew does not matter). [`step`] is the same math in Rust: unit tests pin it, and the Lua
//! version is checked against it by the integration tests.

/// Bucket state: tokens left (fractional) and the time of the last refill in ms.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bucket {
    pub tokens: f64,
    pub ts_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Decision {
    Allowed {
        remaining: u64,
    },
    /// Wait this many ms before one token is available.
    Limited {
        retry_after_ms: u64,
    },
}

/// One request against the bucket. `capacity` = burst size, `per_min` = refill rate.
pub fn step(state: Option<Bucket>, now_ms: u64, capacity: f64, per_min: f64) -> (Decision, Bucket) {
    let rate = per_min / 60_000.0; // tokens per ms
    let mut b = state.unwrap_or(Bucket {
        tokens: capacity,
        ts_ms: now_ms,
    });
    if now_ms > b.ts_ms {
        b.tokens = (b.tokens + (now_ms - b.ts_ms) as f64 * rate).min(capacity);
        b.ts_ms = now_ms;
    }
    if b.tokens < 1.0 {
        let wait = ((1.0 - b.tokens) / rate).ceil() as u64;
        return (
            Decision::Limited {
                retry_after_ms: wait.max(1),
            },
            b,
        );
    }
    b.tokens -= 1.0;
    (
        Decision::Allowed {
            remaining: b.tokens.floor() as u64,
        },
        b,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_bucket_starts_full() {
        let (d, b) = step(None, 1_000, 120.0, 120.0);
        assert_eq!(d, Decision::Allowed { remaining: 119 });
        assert_eq!(
            b,
            Bucket {
                tokens: 119.0,
                ts_ms: 1_000
            }
        );
    }

    #[test]
    fn empties_then_limits_with_retry_after() {
        let mut s = None;
        for _ in 0..3 {
            let (d, b) = step(s, 0, 3.0, 60.0);
            assert!(matches!(d, Decision::Allowed { .. }));
            s = Some(b);
        }
        let (d, b) = step(s, 0, 3.0, 60.0);
        // 60/min = 1 token per 1000 ms.
        assert_eq!(
            d,
            Decision::Limited {
                retry_after_ms: 1_000
            }
        );
        assert_eq!(b.tokens, 0.0);
        // Half a second later only half a token: still limited, 500 ms to go.
        let (d, b) = step(Some(b), 500, 3.0, 60.0);
        assert_eq!(
            d,
            Decision::Limited {
                retry_after_ms: 500
            }
        );
        let (d, _) = step(Some(b), 1_000, 3.0, 60.0);
        assert_eq!(d, Decision::Allowed { remaining: 0 });
    }

    #[test]
    fn refill_is_capped_at_capacity() {
        let (_, b) = step(
            Some(Bucket {
                tokens: 0.0,
                ts_ms: 0,
            }),
            10 * 60_000,
            5.0,
            60.0,
        );
        assert_eq!(b.tokens, 4.0, "refilled to 5, then one taken");
    }

    #[test]
    fn clock_going_backwards_does_not_refill_or_panic() {
        let start = Bucket {
            tokens: 1.0,
            ts_ms: 5_000,
        };
        let (d, b) = step(Some(start), 4_000, 5.0, 60.0);
        assert_eq!(d, Decision::Allowed { remaining: 0 });
        assert_eq!(b.ts_ms, 5_000);
    }
}
