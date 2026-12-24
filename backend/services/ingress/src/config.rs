//! Runtime configuration, read from `ING_*` environment variables (CONTRACTS v2 §D).

use std::time::Duration;

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    /// Base URL of the Python API, e.g. `http://api:8080` (no trailing slash needed).
    pub api_url: String,
    /// Bearer token for the API's `/internal/v1/*` routes (= the API's `AL_INTERNAL_TOKEN`).
    /// Never logged.
    pub service_token: String,
    /// `redis://` (plain TCP) or `rediss://` (TLS: managed Redis/Valkey with in-transit encryption).
    pub redis_url: String,
    /// PEM file with the CA that signed the Redis/Valkey server certificate (`rediss://` only).
    /// Unset = system roots + Mozilla (webpki) roots, enough for public CAs.
    pub redis_ca_file: Option<String>,
    /// Per-tenant webhook rate (token refill per minute), global across pods.
    pub rate_limit_per_min: u32,
    /// Bucket size (max burst). Defaults to `rate_limit_per_min`.
    pub rate_limit_burst: u32,
    /// Webhook body cap; larger bodies get 413.
    pub max_body_bytes: usize,
    /// Allowed difference between `X-AgentLoom-Timestamp` and now, both directions.
    pub max_skew_s: i64,
    pub trigger_cache_ttl: Duration,
    /// How long a cached trigger may still be used when the API cannot be reached.
    pub trigger_stale_ttl: Duration,
    /// How long an unknown trigger id is remembered (stops random-id floods hitting the API).
    pub negative_cache_ttl: Duration,
    /// How long a successful SSE authorization (token + run) is remembered. 0 = always ask the API.
    pub auth_cache_ttl: Duration,
    /// Lifetime of the "in flight" dedupe marker; a crashed pod frees the key after this.
    pub pending_ttl: Duration,
    /// How long a duplicate waits for an in-flight first delivery before answering `pending`.
    pub dedupe_wait: Duration,
    /// Per-attempt timeout for calls to the API.
    pub api_timeout: Duration,
    /// Attempts for `fire` (1 = no retry). Only connect errors, timeouts and 5xx are retried.
    pub fire_attempts: u32,
    pub retry_base: Duration,
    pub retry_max: Duration,
    pub heartbeat: Duration,
    /// `XREAD BLOCK` time for the per-run reader.
    pub sse_block: Duration,
    /// Broadcast buffer per run; a subscriber further behind catches up from Valkey.
    pub sse_buffer: usize,
    /// Runs with a live reader on this pod (each holds one Valkey connection). Over it -> 503.
    pub max_active_runs: usize,
    /// Allowed browser origins for the SSE route. Empty = no CORS headers.
    pub cors_origins: Vec<String>,
    /// When Valkey errors: true = skip dedupe/rate limit and let the API's idempotency key
    /// protect (availability), false = answer 503 (protection).
    pub valkey_fail_open: bool,
    pub log_format: LogFormat,
    pub otlp_endpoint: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogFormat {
    Json,
    Pretty,
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("{0} is required")]
    Missing(&'static str),
    #[error("{name} has an invalid value: {reason}")]
    Invalid { name: &'static str, reason: String },
}

impl Default for Config {
    fn default() -> Self {
        Self {
            port: 8070,
            api_url: String::new(),
            service_token: String::new(),
            redis_url: String::new(),
            redis_ca_file: None,
            rate_limit_per_min: 120,
            rate_limit_burst: 0,
            max_body_bytes: 262_144,
            max_skew_s: 300,
            trigger_cache_ttl: Duration::from_secs(60),
            trigger_stale_ttl: Duration::from_secs(300),
            negative_cache_ttl: Duration::from_secs(10),
            auth_cache_ttl: Duration::from_secs(30),
            pending_ttl: Duration::from_secs(60),
            dedupe_wait: Duration::from_millis(1_000),
            api_timeout: Duration::from_millis(5_000),
            fire_attempts: 3,
            retry_base: Duration::from_millis(100),
            retry_max: Duration::from_millis(2_000),
            heartbeat: Duration::from_secs(15),
            sse_block: Duration::from_millis(5_000),
            sse_buffer: 256,
            max_active_runs: 2_000,
            cors_origins: Vec::new(),
            valkey_fail_open: true,
            log_format: LogFormat::Json,
            otlp_endpoint: None,
        }
    }
}

fn list(v: &str) -> Vec<String> {
    v.split(',')
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn parse<T: std::str::FromStr>(name: &'static str, v: &str) -> Result<T, ConfigError>
where
    T::Err: std::fmt::Display,
{
    v.parse::<T>().map_err(|e| ConfigError::Invalid {
        name,
        reason: e.to_string(),
    })
}

fn ms(name: &'static str, v: &str) -> Result<Duration, ConfigError> {
    Ok(Duration::from_millis(parse(name, v)?))
}

fn secs(name: &'static str, v: &str) -> Result<Duration, ConfigError> {
    Ok(Duration::from_secs(parse(name, v)?))
}

fn boolean(name: &'static str, v: &str) -> Result<bool, ConfigError> {
    match v.to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" => Ok(false),
        other => Err(ConfigError::Invalid {
            name,
            reason: format!("expected true|false, got {other}"),
        }),
    }
}

impl Config {
    /// Build from (key, value) pairs; `from_env` passes `std::env::vars()`.
    pub fn from_pairs<I, K, V>(pairs: I) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<str>,
        V: AsRef<str>,
    {
        let mut c = Config::default();
        for (k, v) in pairs {
            let (k, v) = (k.as_ref(), v.as_ref().trim());
            match k {
                "ING_PORT" => c.port = parse("ING_PORT", v)?,
                "ING_API_URL" => c.api_url = v.trim_end_matches('/').to_string(),
                "ING_SERVICE_TOKEN" => c.service_token = v.to_string(),
                "ING_REDIS_URL" => c.redis_url = v.to_string(),
                "ING_REDIS_CA_FILE" => c.redis_ca_file = (!v.is_empty()).then(|| v.to_string()),
                "ING_RATE_LIMIT_PER_MIN" => {
                    c.rate_limit_per_min = parse("ING_RATE_LIMIT_PER_MIN", v)?
                }
                "ING_RATE_LIMIT_BURST" => c.rate_limit_burst = parse("ING_RATE_LIMIT_BURST", v)?,
                "ING_MAX_BODY_BYTES" => c.max_body_bytes = parse("ING_MAX_BODY_BYTES", v)?,
                "ING_MAX_SKEW_S" => c.max_skew_s = parse("ING_MAX_SKEW_S", v)?,
                "ING_TRIGGER_CACHE_TTL_S" => {
                    c.trigger_cache_ttl = secs("ING_TRIGGER_CACHE_TTL_S", v)?
                }
                "ING_TRIGGER_STALE_TTL_S" => {
                    c.trigger_stale_ttl = secs("ING_TRIGGER_STALE_TTL_S", v)?
                }
                "ING_AUTH_CACHE_TTL_S" => c.auth_cache_ttl = secs("ING_AUTH_CACHE_TTL_S", v)?,
                "ING_DEDUPE_WAIT_MS" => c.dedupe_wait = ms("ING_DEDUPE_WAIT_MS", v)?,
                "ING_API_TIMEOUT_MS" => c.api_timeout = ms("ING_API_TIMEOUT_MS", v)?,
                "ING_FIRE_ATTEMPTS" => c.fire_attempts = parse("ING_FIRE_ATTEMPTS", v)?,
                "ING_HEARTBEAT_S" => c.heartbeat = secs("ING_HEARTBEAT_S", v)?,
                "ING_SSE_BLOCK_MS" => c.sse_block = ms("ING_SSE_BLOCK_MS", v)?,
                "ING_MAX_ACTIVE_RUNS" => c.max_active_runs = parse("ING_MAX_ACTIVE_RUNS", v)?,
                "ING_CORS_ORIGINS" => c.cors_origins = list(v),
                "ING_VALKEY_FAIL_OPEN" => c.valkey_fail_open = boolean("ING_VALKEY_FAIL_OPEN", v)?,
                "ING_LOG_FORMAT" => {
                    c.log_format = match v.to_ascii_lowercase().as_str() {
                        "json" | "" => LogFormat::Json,
                        "pretty" | "text" => LogFormat::Pretty,
                        other => {
                            return Err(ConfigError::Invalid {
                                name: "ING_LOG_FORMAT",
                                reason: format!("expected json|pretty, got {other}"),
                            });
                        }
                    }
                }
                "ING_OTEL_EXPORTER_OTLP_ENDPOINT" => {
                    c.otlp_endpoint = (!v.is_empty()).then(|| v.to_string())
                }
                _ => {}
            }
        }
        if c.service_token.is_empty() {
            return Err(ConfigError::Missing("ING_SERVICE_TOKEN"));
        }
        if c.api_url.is_empty() {
            return Err(ConfigError::Missing("ING_API_URL"));
        }
        if !(c.api_url.starts_with("http://") || c.api_url.starts_with("https://")) {
            return Err(ConfigError::Invalid {
                name: "ING_API_URL",
                reason: "must start with http:// or https://".into(),
            });
        }
        if c.redis_url.is_empty() {
            return Err(ConfigError::Missing("ING_REDIS_URL"));
        }
        if c.redis_ca_file.is_some()
            && !c.redis_url.starts_with("rediss://")
            && !c.redis_url.starts_with("valkeys://")
        {
            return Err(ConfigError::Invalid {
                name: "ING_REDIS_CA_FILE",
                reason: "only used with a rediss:// URL".into(),
            });
        }
        c.validate()?;
        Ok(c)
    }

    fn validate(&mut self) -> Result<(), ConfigError> {
        let bad = |name, reason: &str| {
            Err(ConfigError::Invalid {
                name,
                reason: reason.into(),
            })
        };
        if self.rate_limit_per_min == 0 {
            return bad("ING_RATE_LIMIT_PER_MIN", "must be > 0");
        }
        if self.rate_limit_burst == 0 {
            self.rate_limit_burst = self.rate_limit_per_min;
        }
        if self.max_body_bytes == 0 {
            return bad("ING_MAX_BODY_BYTES", "must be > 0");
        }
        if self.max_skew_s <= 0 {
            return bad("ING_MAX_SKEW_S", "must be > 0");
        }
        if self.fire_attempts == 0 {
            return bad("ING_FIRE_ATTEMPTS", "must be >= 1");
        }
        if self.heartbeat.is_zero() || self.sse_block.is_zero() || self.api_timeout.is_zero() {
            return bad("ING_*", "heartbeat, SSE block and API timeout must be > 0");
        }
        if self.max_active_runs == 0 {
            return bad("ING_MAX_ACTIVE_RUNS", "must be > 0");
        }
        Ok(())
    }

    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_pairs(std::env::vars())
    }

    /// Defaults plus the three required values: handy for tests.
    pub fn for_tests(api_url: &str, redis_url: &str, token: &str) -> Self {
        let mut c = Self {
            api_url: api_url.trim_end_matches('/').to_string(),
            redis_url: redis_url.to_string(),
            service_token: token.to_string(),
            log_format: LogFormat::Pretty,
            retry_base: Duration::from_millis(5),
            retry_max: Duration::from_millis(20),
            ..Self::default()
        };
        c.validate().expect("valid test config");
        c
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Vec<(&'static str, &'static str)> {
        vec![
            ("ING_SERVICE_TOKEN", "change-me"),
            ("ING_API_URL", "http://api:8080/"),
            ("ING_REDIS_URL", "redis://valkey:6379"),
        ]
    }

    #[test]
    fn requires_token_api_and_redis() {
        for missing in ["ING_SERVICE_TOKEN", "ING_API_URL", "ING_REDIS_URL"] {
            let pairs: Vec<_> = base().into_iter().filter(|(k, _)| *k != missing).collect();
            let e = Config::from_pairs(pairs).unwrap_err();
            assert!(matches!(e, ConfigError::Missing(m) if m == missing), "{e}");
        }
    }

    #[test]
    fn defaults_follow_the_contract() {
        let c = Config::from_pairs(base()).unwrap();
        assert_eq!(c.port, 8070);
        assert_eq!(c.api_url, "http://api:8080");
        assert_eq!(c.rate_limit_per_min, 120);
        assert_eq!(
            c.rate_limit_burst, 120,
            "burst defaults to the per-minute rate"
        );
        assert_eq!(c.max_body_bytes, 256 * 1024);
        assert_eq!(c.max_skew_s, 300);
        assert_eq!(c.trigger_cache_ttl, Duration::from_secs(60));
        assert_eq!(c.heartbeat, Duration::from_secs(15));
        assert!(c.valkey_fail_open);
    }

    #[test]
    fn parses_values() {
        let mut p = base();
        p.extend([
            ("ING_PORT", "9070"),
            ("ING_RATE_LIMIT_PER_MIN", "30"),
            ("ING_RATE_LIMIT_BURST", "5"),
            (
                "ING_CORS_ORIGINS",
                "https://app.example.com/, http://localhost:5173 ,",
            ),
            ("ING_VALKEY_FAIL_OPEN", "false"),
            ("ING_LOG_FORMAT", "pretty"),
        ]);
        let c = Config::from_pairs(p).unwrap();
        assert_eq!(c.port, 9070);
        assert_eq!((c.rate_limit_per_min, c.rate_limit_burst), (30, 5));
        assert_eq!(
            c.cors_origins,
            vec!["https://app.example.com", "http://localhost:5173"]
        );
        assert!(!c.valkey_fail_open);
        assert_eq!(c.log_format, LogFormat::Pretty);
    }

    #[test]
    fn rejects_bad_values() {
        for (k, v) in [
            ("ING_PORT", "abc"),
            ("ING_RATE_LIMIT_PER_MIN", "0"),
            ("ING_FIRE_ATTEMPTS", "0"),
            ("ING_MAX_SKEW_S", "0"),
            ("ING_LOG_FORMAT", "xml"),
            ("ING_VALKEY_FAIL_OPEN", "maybe"),
            ("ING_API_URL", "api:8080"),
        ] {
            let mut p = base();
            p.push((k, v));
            assert!(Config::from_pairs(p).is_err(), "{k}={v} should be rejected");
        }
    }
}
