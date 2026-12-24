//! Runtime configuration, read from `TG_*` environment variables (CONTRACTS §3).

use std::time::Duration;

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    /// Bearer token every `/v1/*` caller must present. Never logged.
    pub service_token: String,
    /// Token-bucket size and refill per tenant, in calls per minute.
    pub rate_limit_per_min: u32,
    /// Hostnames `web-http-get` may reach. Empty = deny all outbound.
    /// An entry `*.example.com` allows sub-domains of example.com (not the apex).
    pub http_allowlist: Vec<String>,
    pub max_args_bytes: usize,
    /// Hard cap for any request body (guardrail text included).
    pub max_body_bytes: usize,
    pub tool_timeout: Duration,
    pub http_timeout: Duration,
    pub http_max_response_bytes: usize,
    pub http_max_redirects: usize,
    pub log_format: LogFormat,
    pub otlp_endpoint: Option<String>,
    pub blocked_topics: Vec<String>,
    pub guardrail_max_length: usize,
    pub injection_threshold: f64,
    /// Test-only escape hatch: lets `web-http-get` reach 127.0.0.0/8 and ::1.
    /// Not settable from the environment on purpose.
    pub allow_loopback_for_tests: bool,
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
            port: 8090,
            service_token: String::new(),
            rate_limit_per_min: 600,
            http_allowlist: Vec::new(),
            max_args_bytes: 65_536,
            max_body_bytes: 1_048_576,
            tool_timeout: Duration::from_millis(10_000),
            http_timeout: Duration::from_millis(5_000),
            http_max_response_bytes: 1_048_576,
            http_max_redirects: 5,
            log_format: LogFormat::Json,
            otlp_endpoint: None,
            blocked_topics: Vec::new(),
            guardrail_max_length: 8_000,
            injection_threshold: 0.5,
            allow_loopback_for_tests: false,
        }
    }
}

fn list(v: &str) -> Vec<String> {
    v.split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

impl Config {
    /// Build from an iterator of (key, value) pairs; `from_env` passes `std::env::vars()`.
    pub fn from_pairs<I, K, V>(pairs: I) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<str>,
        V: AsRef<str>,
    {
        let mut c = Config::default();
        let mut token = None;
        for (k, v) in pairs {
            let (k, v) = (k.as_ref(), v.as_ref().trim());
            match k {
                "TG_PORT" => c.port = parse(k, "TG_PORT", v)?,
                "TG_SERVICE_TOKEN" => token = Some(v.to_string()),
                "TG_RATE_LIMIT_PER_MIN" => {
                    c.rate_limit_per_min = parse(k, "TG_RATE_LIMIT_PER_MIN", v)?
                }
                "TG_HTTP_ALLOWLIST" => c.http_allowlist = list(v),
                "TG_MAX_ARGS_BYTES" => c.max_args_bytes = parse(k, "TG_MAX_ARGS_BYTES", v)?,
                "TG_MAX_BODY_BYTES" => c.max_body_bytes = parse(k, "TG_MAX_BODY_BYTES", v)?,
                "TG_TOOL_TIMEOUT_MS" => {
                    c.tool_timeout = Duration::from_millis(parse(k, "TG_TOOL_TIMEOUT_MS", v)?)
                }
                "TG_HTTP_TIMEOUT_MS" => {
                    c.http_timeout = Duration::from_millis(parse(k, "TG_HTTP_TIMEOUT_MS", v)?)
                }
                "TG_HTTP_MAX_BYTES" => {
                    c.http_max_response_bytes = parse(k, "TG_HTTP_MAX_BYTES", v)?
                }
                "TG_HTTP_MAX_REDIRECTS" => {
                    c.http_max_redirects = parse(k, "TG_HTTP_MAX_REDIRECTS", v)?
                }
                "TG_LOG_FORMAT" => {
                    c.log_format = match v.to_ascii_lowercase().as_str() {
                        "json" | "" => LogFormat::Json,
                        "pretty" | "text" => LogFormat::Pretty,
                        other => {
                            return Err(ConfigError::Invalid {
                                name: "TG_LOG_FORMAT",
                                reason: format!("expected json|pretty, got {other}"),
                            });
                        }
                    }
                }
                "TG_OTEL_EXPORTER_OTLP_ENDPOINT" => {
                    c.otlp_endpoint = (!v.is_empty()).then(|| v.to_string())
                }
                "TG_BLOCKED_TOPICS" => c.blocked_topics = list(v),
                "TG_GUARDRAIL_MAX_LENGTH" => {
                    c.guardrail_max_length = parse(k, "TG_GUARDRAIL_MAX_LENGTH", v)?
                }
                "TG_INJECTION_THRESHOLD" => {
                    c.injection_threshold = parse(k, "TG_INJECTION_THRESHOLD", v)?
                }
                _ => {}
            }
        }
        c.service_token = token
            .filter(|t| !t.is_empty())
            .ok_or(ConfigError::Missing("TG_SERVICE_TOKEN"))?;
        if c.rate_limit_per_min == 0 {
            return Err(ConfigError::Invalid {
                name: "TG_RATE_LIMIT_PER_MIN",
                reason: "must be > 0".into(),
            });
        }
        if c.tool_timeout.is_zero() {
            return Err(ConfigError::Invalid {
                name: "TG_TOOL_TIMEOUT_MS",
                reason: "must be > 0".into(),
            });
        }
        if !(0.0..=1.0).contains(&c.injection_threshold) {
            return Err(ConfigError::Invalid {
                name: "TG_INJECTION_THRESHOLD",
                reason: "must be between 0 and 1".into(),
            });
        }
        c.max_body_bytes = c.max_body_bytes.max(c.max_args_bytes + 4_096);
        Ok(c)
    }

    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_pairs(std::env::vars())
    }

    /// Defaults plus a token: handy for tests.
    pub fn for_tests(token: &str) -> Self {
        Self {
            service_token: token.to_string(),
            log_format: LogFormat::Pretty,
            ..Self::default()
        }
    }
}

fn parse<T: std::str::FromStr>(_key: &str, name: &'static str, v: &str) -> Result<T, ConfigError>
where
    T::Err: std::fmt::Display,
{
    v.parse::<T>().map_err(|e| ConfigError::Invalid {
        name,
        reason: e.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_token() {
        let e = Config::from_pairs([("TG_PORT", "9000")]).unwrap_err();
        assert!(matches!(e, ConfigError::Missing("TG_SERVICE_TOKEN")));
    }

    #[test]
    fn parses_values() {
        let c = Config::from_pairs([
            ("TG_SERVICE_TOKEN", "change-me"),
            ("TG_PORT", "9000"),
            ("TG_HTTP_ALLOWLIST", " API.example.com, *.github.com ,"),
            ("TG_TOOL_TIMEOUT_MS", "250"),
            ("TG_LOG_FORMAT", "pretty"),
            ("TG_BLOCKED_TOPICS", "weapons,Gambling"),
        ])
        .unwrap();
        assert_eq!(c.port, 9000);
        assert_eq!(c.http_allowlist, vec!["api.example.com", "*.github.com"]);
        assert_eq!(c.tool_timeout, Duration::from_millis(250));
        assert_eq!(c.log_format, LogFormat::Pretty);
        assert_eq!(c.blocked_topics, vec!["weapons", "gambling"]);
        assert!(!c.allow_loopback_for_tests);
    }

    #[test]
    fn rejects_bad_numbers() {
        assert!(Config::from_pairs([("TG_SERVICE_TOKEN", "x"), ("TG_PORT", "abc")]).is_err());
        assert!(
            Config::from_pairs([("TG_SERVICE_TOKEN", "x"), ("TG_RATE_LIMIT_PER_MIN", "0")])
                .is_err()
        );
        assert!(Config::from_pairs([("TG_SERVICE_TOKEN", "x"), ("TG_LOG_FORMAT", "xml")]).is_err());
    }
}
