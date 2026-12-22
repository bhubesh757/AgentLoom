//! Prometheus metrics (CONTRACTS v2 §D, plus a few for operating the service).

use prometheus::{
    Encoder, HistogramOpts, HistogramVec, IntCounter, IntCounterVec, IntGauge, Opts, Registry,
    TextEncoder,
};

pub struct Metrics {
    pub registry: Registry,
    /// Contract: `ing_requests_total{route,status}`.
    pub requests: IntCounterVec,
    /// Contract: `ing_request_duration_seconds{route}` (time to response headers; for SSE
    /// that is the authorization, not the stream lifetime).
    pub duration: HistogramVec,
    /// Contract: duplicates answered without firing a new run.
    pub dedup: IntCounter,
    /// Contract: open SSE connections on this pod.
    pub sse_connections: IntGauge,
    /// Webhook outcomes: fired|duplicate|pending|rate_limited|bad_signature|not_found|too_large|upstream_error|...
    pub webhooks: IntCounterVec,
    pub rate_limited: IntCounter,
    pub fire_retries: IntCounter,
    /// Runs with a live shared Valkey reader on this pod.
    pub sse_active_runs: IntGauge,
    pub sse_events: IntCounter,
    /// Subscribers that fell behind the broadcast buffer and caught up from Valkey.
    pub sse_lagged: IntCounter,
    pub valkey_errors: IntCounterVec,
}

impl Metrics {
    pub fn new() -> Self {
        let registry = Registry::new();
        let requests = IntCounterVec::new(
            Opts::new("ing_requests_total", "HTTP requests by route and status"),
            &["route", "status"],
        )
        .expect("metric");
        let duration = HistogramVec::new(
            HistogramOpts::new(
                "ing_request_duration_seconds",
                "Time to response headers by route",
            )
            .buckets(vec![
                0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0,
            ]),
            &["route"],
        )
        .expect("metric");
        let dedup = IntCounter::new(
            "ing_webhook_dedup_total",
            "Webhook deliveries answered as duplicates",
        )
        .expect("metric");
        let sse_connections =
            IntGauge::new("ing_sse_connections", "Open SSE connections").expect("metric");
        let webhooks = IntCounterVec::new(
            Opts::new("ing_webhooks_total", "Webhook deliveries by outcome"),
            &["outcome"],
        )
        .expect("metric");
        let rate_limited = IntCounter::new(
            "ing_webhook_rate_limited_total",
            "Webhook deliveries refused by the per-tenant rate limit",
        )
        .expect("metric");
        let fire_retries = IntCounter::new(
            "ing_fire_retries_total",
            "Retried calls to the API fire endpoint",
        )
        .expect("metric");
        let sse_active_runs = IntGauge::new(
            "ing_sse_active_runs",
            "Runs with a shared Valkey stream reader on this pod",
        )
        .expect("metric");
        let sse_events = IntCounter::new("ing_sse_events_total", "Events read from Valkey streams")
            .expect("metric");
        let sse_lagged = IntCounter::new(
            "ing_sse_lagged_total",
            "Subscribers that fell behind and caught up from Valkey",
        )
        .expect("metric");
        let valkey_errors = IntCounterVec::new(
            Opts::new(
                "ing_valkey_errors_total",
                "Valkey command failures by operation",
            ),
            &["op"],
        )
        .expect("metric");
        for c in [
            Box::new(requests.clone()) as Box<dyn prometheus::core::Collector>,
            Box::new(duration.clone()),
            Box::new(dedup.clone()),
            Box::new(sse_connections.clone()),
            Box::new(webhooks.clone()),
            Box::new(rate_limited.clone()),
            Box::new(fire_retries.clone()),
            Box::new(sse_active_runs.clone()),
            Box::new(sse_events.clone()),
            Box::new(sse_lagged.clone()),
            Box::new(valkey_errors.clone()),
        ] {
            registry.register(c).expect("register metric");
        }
        Self {
            registry,
            requests,
            duration,
            dedup,
            sse_connections,
            webhooks,
            rate_limited,
            fire_retries,
            sse_active_runs,
            sse_events,
            sse_lagged,
            valkey_errors,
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
