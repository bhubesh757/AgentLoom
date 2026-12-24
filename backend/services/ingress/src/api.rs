//! Calls to the Python API (CONTRACTS v2 §E): trigger lookup, fire, and SSE authorization.

use crate::config::Config;
use rand::Rng;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::fmt;
use std::time::{Duration, Instant};
use tracing::warn;

#[derive(Clone, Deserialize)]
pub struct Trigger {
    pub id: String,
    pub tenant_id: String,
    #[serde(default)]
    pub flow_id: Option<String>,
    pub secret: String,
    #[serde(default = "default_window")]
    pub dedupe_window_s: u64,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

fn default_window() -> u64 {
    900
}
fn default_enabled() -> bool {
    true
}

// Never print the secret.
impl fmt::Debug for Trigger {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Trigger")
            .field("id", &self.id)
            .field("tenant_id", &self.tenant_id)
            .field("flow_id", &self.flow_id)
            .field("dedupe_window_s", &self.dedupe_window_s)
            .field("enabled", &self.enabled)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
pub enum LookupError {
    NotFound,
    Unavailable(String),
}

#[derive(Debug, PartialEq)]
pub enum FireOutcome {
    Fired {
        run_id: String,
        deduplicated: bool,
    },
    /// The trigger is gone or disabled on the API side.
    NotFound,
    /// The API refused for a reason retrying won't fix (409 flow not published, 422, ...).
    Rejected {
        status: u16,
        body: String,
    },
    RateLimited {
        retry_after_s: u64,
    },
    /// Retries used up (5xx / connect errors / timeouts), or the API answered nonsense.
    Failed(String),
}

#[derive(Debug, PartialEq)]
pub enum AuthOutcome {
    Allowed {
        terminal: bool,
    },
    /// Pass the API's answer through unchanged.
    Denied {
        status: u16,
        content_type: Option<String>,
        body: Vec<u8>,
    },
    Unavailable(String),
}

const TERMINAL: [&str; 6] = [
    "succeeded",
    "failed",
    "blocked",
    "cancelled",
    "timed_out",
    "budget_exceeded",
];

pub fn is_terminal(status: &str) -> bool {
    TERMINAL.contains(&status)
}

pub struct ApiClient {
    http: reqwest::Client,
    base: String,
    token: String,
    timeout: Duration,
    attempts: u32,
    retry_base: Duration,
    retry_max: Duration,
    /// Total time budget for one `fire` including retries (webhook senders time out ~10 s).
    deadline: Duration,
}

/// Full-jitter backoff: uniform in [0, min(max, base * 2^attempt)].
pub fn backoff(attempt: u32, base: Duration, max: Duration) -> Duration {
    let cap = base
        .saturating_mul(1u32.checked_shl(attempt.min(16)).unwrap_or(u32::MAX))
        .min(max);
    let ms = cap.as_millis() as u64;
    Duration::from_millis(if ms == 0 {
        0
    } else {
        rand::rng().random_range(0..=ms)
    })
}

impl ApiClient {
    pub fn new(cfg: &Config) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(2))
            .pool_idle_timeout(Duration::from_secs(60))
            .user_agent(concat!("agentloom-ingress/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("http client");
        Self {
            http,
            base: cfg.api_url.clone(),
            token: cfg.service_token.clone(),
            timeout: cfg.api_timeout,
            attempts: cfg.fire_attempts,
            retry_base: cfg.retry_base,
            retry_max: cfg.retry_max,
            deadline: Duration::from_millis(8_000).max(cfg.api_timeout),
        }
    }

    fn with_ids(
        &self,
        rb: reqwest::RequestBuilder,
        request_id: &str,
        traceparent: Option<&str>,
    ) -> reqwest::RequestBuilder {
        let rb = rb.header("x-request-id", request_id);
        match traceparent {
            Some(t) => rb.header("traceparent", t),
            None => rb,
        }
    }

    pub async fn health(&self) -> bool {
        matches!(
            self.http.get(format!("{}/healthz", self.base))
                .timeout(Duration::from_secs(1))
                .send()
                .await,
            Ok(r) if r.status().is_success()
        )
    }

    pub async fn get_trigger(&self, id: &str, request_id: &str) -> Result<Trigger, LookupError> {
        let rb = self
            .http
            .get(format!("{}/internal/v1/triggers/{id}", self.base))
            .bearer_auth(&self.token)
            .timeout(self.timeout);
        let resp = self
            .with_ids(rb, request_id, None)
            .send()
            .await
            .map_err(|e| LookupError::Unavailable(e.to_string()))?;
        match resp.status().as_u16() {
            200 => resp
                .json::<Trigger>()
                .await
                .map_err(|e| LookupError::Unavailable(format!("bad trigger body: {e}"))),
            404 => Err(LookupError::NotFound),
            s => Err(LookupError::Unavailable(format!(
                "trigger lookup: HTTP {s}"
            ))),
        }
    }

    /// `POST /internal/v1/triggers/{id}/fire`. Safe to retry: the API keys the run on
    /// `hook:<dedupe_key>`, so a retry after a lost response returns the same run.
    pub async fn fire(
        &self,
        trigger_id: &str,
        payload: &RawValue,
        dedupe_key: &str,
        request_id: &str,
        traceparent: Option<&str>,
        on_retry: impl Fn(),
    ) -> FireOutcome {
        #[derive(serde::Serialize)]
        struct Body<'a> {
            payload: &'a RawValue,
            dedupe_key: &'a str,
        }
        #[derive(Deserialize)]
        struct Fired {
            run_id: String,
            #[serde(default)]
            deduplicated: bool,
        }
        let body = serde_json::to_vec(&Body {
            payload,
            dedupe_key,
        })
        .expect("fire body");
        let url = format!("{}/internal/v1/triggers/{trigger_id}/fire", self.base);
        let started = Instant::now();
        let mut last_err = String::new();
        for attempt in 0..self.attempts {
            if attempt > 0 {
                let pause = backoff(attempt - 1, self.retry_base, self.retry_max);
                if started.elapsed() + pause >= self.deadline {
                    break;
                }
                on_retry();
                tokio::time::sleep(pause).await;
            }
            let remaining = self.deadline.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                break;
            }
            let rb = self
                .http
                .post(&url)
                .bearer_auth(&self.token)
                .header("content-type", "application/json")
                .timeout(self.timeout.min(remaining))
                .body(body.clone());
            let resp = match self.with_ids(rb, request_id, traceparent).send().await {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("fire attempt {}: {e}", attempt + 1);
                    warn!(trigger_id, request_id, error = %e, attempt = attempt + 1, "fire failed, will retry");
                    continue;
                }
            };
            let status = resp.status().as_u16();
            match status {
                200..=299 => {
                    return match resp.json::<Fired>().await {
                        Ok(f) if !f.run_id.is_empty() => FireOutcome::Fired {
                            run_id: f.run_id,
                            deduplicated: f.deduplicated,
                        },
                        Ok(_) => FireOutcome::Failed("fire: empty run_id".into()),
                        Err(e) => FireOutcome::Failed(format!("fire: bad body: {e}")),
                    };
                }
                404 => return FireOutcome::NotFound,
                429 => {
                    let retry_after_s = resp
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.trim().parse().ok())
                        .unwrap_or(1);
                    return FireOutcome::RateLimited { retry_after_s };
                }
                500..=599 => {
                    last_err = format!("fire attempt {}: HTTP {status}", attempt + 1);
                    warn!(
                        trigger_id,
                        request_id,
                        status,
                        attempt = attempt + 1,
                        "fire got 5xx, will retry"
                    );
                }
                _ => {
                    let body = resp.text().await.unwrap_or_default();
                    return FireOutcome::Rejected { status, body };
                }
            }
        }
        FireOutcome::Failed(if last_err.is_empty() {
            "fire: deadline exceeded".into()
        } else {
            last_err
        })
    }

    /// Authorize an SSE subscriber by asking the API for the run with the caller's own
    /// `Authorization`. The API applies auth, roles and tenant RLS; we only relay the answer.
    pub async fn authorize_run(
        &self,
        run_id: &str,
        authorization: &str,
        request_id: &str,
        traceparent: Option<&str>,
    ) -> AuthOutcome {
        #[derive(Deserialize)]
        struct Run {
            #[serde(default)]
            status: String,
        }
        let rb = self
            .http
            .get(format!("{}/v1/runs/{run_id}", self.base))
            .header("authorization", authorization)
            .timeout(self.timeout);
        let resp = match self.with_ids(rb, request_id, traceparent).send().await {
            Ok(r) => r,
            Err(e) => return AuthOutcome::Unavailable(e.to_string()),
        };
        let status = resp.status().as_u16();
        if status == 200 {
            let terminal = resp
                .json::<Run>()
                .await
                .map(|r| is_terminal(&r.status))
                .unwrap_or(false);
            return AuthOutcome::Allowed { terminal };
        }
        if status >= 500 {
            return AuthOutcome::Unavailable(format!("run lookup: HTTP {status}"));
        }
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let body = resp.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
        AuthOutcome::Denied {
            status,
            content_type,
            body,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_is_bounded_and_jittered() {
        let base = Duration::from_millis(100);
        let max = Duration::from_millis(2_000);
        for attempt in 0..40 {
            let cap = (100u64 << attempt.min(16)).min(2_000);
            for _ in 0..50 {
                let d = backoff(attempt, base, max).as_millis() as u64;
                assert!(d <= cap, "attempt {attempt}: {d} > {cap}");
            }
        }
        let distinct: std::collections::HashSet<_> =
            (0..50).map(|_| backoff(3, base, max)).collect();
        assert!(distinct.len() > 5, "jitter should spread delays");
    }

    #[test]
    fn trigger_debug_hides_secret() {
        let t: Trigger = serde_json::from_str(
            r#"{"id":"t","tenant_id":"x","flow_id":"f","secret":"s3cr3t-value"}"#,
        )
        .unwrap();
        assert_eq!(t.dedupe_window_s, 900);
        assert!(t.enabled);
        assert!(!format!("{t:?}").contains("s3cr3t"));
    }

    #[test]
    fn terminal_states_match_contract_v2() {
        for s in [
            "succeeded",
            "failed",
            "blocked",
            "cancelled",
            "timed_out",
            "budget_exceeded",
        ] {
            assert!(is_terminal(s), "{s}");
        }
        for s in [
            "queued",
            "running",
            "waiting_approval",
            "waiting_provider",
            "",
        ] {
            assert!(!is_terminal(s), "{s}");
        }
    }
}
