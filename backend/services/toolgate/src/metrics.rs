//! Prometheus metrics (CONTRACTS §10).

use prometheus::{
    Encoder, HistogramOpts, HistogramVec, IntCounter, IntCounterVec, Opts, Registry, TextEncoder,
};

pub struct Metrics {
    pub registry: Registry,
    pub execute_total: IntCounterVec,
    pub execute_duration: HistogramVec,
    pub guardrail_findings: IntCounterVec,
    pub rate_limited: IntCounter,
    pub http_requests: IntCounterVec,
    pub http_duration: HistogramVec,
}

impl Metrics {
    pub fn new() -> Self {
        let registry = Registry::new();
        let execute_total = IntCounterVec::new(
            Opts::new(
                "tg_execute_total",
                "Tool executions by tool and outcome status",
            ),
            &["tool", "status"],
        )
        .expect("metric");
        let execute_duration = HistogramVec::new(
            HistogramOpts::new("tg_execute_duration_seconds", "Tool execution latency").buckets(
                vec![
                    0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0,
                    10.0,
                ],
            ),
            // mode = native|simulated|http, so the native-tool SLO can select mode="native".
            &["tool", "mode"],
        )
        .expect("metric");
        let guardrail_findings = IntCounterVec::new(
            Opts::new("tg_guardrail_findings_total", "Guardrail findings by kind"),
            &["kind"],
        )
        .expect("metric");
        let rate_limited = IntCounter::new(
            "tg_rate_limited_total",
            "Requests refused by the per-tenant rate limit",
        )
        .expect("metric");
        let http_requests = IntCounterVec::new(
            Opts::new(
                "tg_http_requests_total",
                "HTTP requests by route, method and status",
            ),
            &["route", "method", "status"],
        )
        .expect("metric");
        let http_duration = HistogramVec::new(
            HistogramOpts::new("tg_http_request_duration_seconds", "HTTP request latency").buckets(
                vec![
                    0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 10.0,
                ],
            ),
            &["route", "method"],
        )
        .expect("metric");
        for c in [
            Box::new(execute_total.clone()) as Box<dyn prometheus::core::Collector>,
            Box::new(execute_duration.clone()),
            Box::new(guardrail_findings.clone()),
            Box::new(rate_limited.clone()),
            Box::new(http_requests.clone()),
            Box::new(http_duration.clone()),
        ] {
            registry.register(c).expect("register metric");
        }
        Self {
            registry,
            execute_total,
            execute_duration,
            guardrail_findings,
            rate_limited,
            http_requests,
            http_duration,
        }
    }

    pub fn render(&self) -> String {
        let mut buf = Vec::new();
        TextEncoder::new()
            .encode(&self.registry.gather(), &mut buf)
            .expect("encode metrics");
        String::from_utf8(buf).unwrap_or_default()
    }
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}
