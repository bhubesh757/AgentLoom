//! Logging (JSON by default) and optional OpenTelemetry export (cargo feature `otel`).

use crate::config::{Config, LogFormat};
use http::Request;
use tracing::Span;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer, fmt};

/// Keeps the OTel provider alive; flushes spans on drop.
pub struct TelemetryGuard {
    #[cfg(feature = "otel")]
    provider: Option<opentelemetry_sdk::trace::SdkTracerProvider>,
}

impl Drop for TelemetryGuard {
    fn drop(&mut self) {
        #[cfg(feature = "otel")]
        if let Some(p) = self.provider.take() {
            let _ = p.shutdown();
        }
    }
}

pub fn init(cfg: &Config) -> TelemetryGuard {
    let filter = EnvFilter::try_from_env("TG_LOG_LEVEL")
        .or_else(|_| EnvFilter::try_new("info,tower_http=info,hyper=warn,reqwest=warn"))
        .expect("log filter");
    let fmt_layer = match cfg.log_format {
        LogFormat::Json => fmt::layer()
            .json()
            .with_current_span(true)
            .with_span_list(false)
            .flatten_event(true)
            .boxed(),
        LogFormat::Pretty => fmt::layer().compact().boxed(),
    };
    let registry = tracing_subscriber::registry().with(filter).with(fmt_layer);

    #[cfg(feature = "otel")]
    {
        let (layer, provider) = otel::layer(cfg);
        registry.with(layer).init();
        TelemetryGuard { provider }
    }
    #[cfg(not(feature = "otel"))]
    {
        if cfg.otlp_endpoint.is_some() {
            eprintln!(
                "TG_OTEL_EXPORTER_OTLP_ENDPOINT is set but toolgate was built without the `otel` feature"
            );
        }
        registry.init();
        TelemetryGuard {}
    }
}

/// Request span: request id (set by SetRequestIdLayer), W3C traceparent, method, path.
pub fn make_span<B>(req: &Request<B>) -> Span {
    let h = |name: &str| {
        req.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    };
    let span = tracing::info_span!(
        "request",
        method = %req.method(),
        path = %req.uri().path(),
        request_id = %h(crate::app::REQUEST_ID),
        traceparent = %h("traceparent"),
    );
    #[cfg(feature = "otel")]
    otel::set_parent(&span, req.headers());
    span
}

#[cfg(feature = "otel")]
mod otel {
    use super::Config;
    use opentelemetry::propagation::Extractor;
    use opentelemetry::trace::TracerProvider as _;
    use opentelemetry_otlp::WithExportConfig;
    use opentelemetry_sdk::trace::SdkTracerProvider;
    use tracing_opentelemetry::OpenTelemetrySpanExt;

    struct HeaderExtractor<'a>(&'a http::HeaderMap);
    impl Extractor for HeaderExtractor<'_> {
        fn get(&self, key: &str) -> Option<&str> {
            self.0.get(key).and_then(|v| v.to_str().ok())
        }
        fn keys(&self) -> Vec<&str> {
            self.0.keys().map(|k| k.as_str()).collect()
        }
    }

    pub fn set_parent(span: &tracing::Span, headers: &http::HeaderMap) {
        let cx = opentelemetry::global::get_text_map_propagator(|p| {
            p.extract(&HeaderExtractor(headers))
        });
        span.set_parent(cx);
    }

    pub fn layer<S>(
        cfg: &Config,
    ) -> (
        Option<tracing_opentelemetry::OpenTelemetryLayer<S, opentelemetry_sdk::trace::Tracer>>,
        Option<SdkTracerProvider>,
    )
    where
        S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
    {
        opentelemetry::global::set_text_map_propagator(
            opentelemetry_sdk::propagation::TraceContextPropagator::new(),
        );
        let Some(endpoint) = cfg.otlp_endpoint.clone() else {
            return (None, None);
        };
        let exporter = match opentelemetry_otlp::SpanExporter::builder()
            .with_tonic()
            .with_endpoint(endpoint)
            .build()
        {
            Ok(e) => e,
            Err(e) => {
                eprintln!("OTLP exporter disabled: {e}");
                return (None, None);
            }
        };
        let resource = opentelemetry_sdk::Resource::builder()
            .with_service_name("toolgate")
            .build();
        let provider = SdkTracerProvider::builder()
            .with_batch_exporter(exporter)
            .with_resource(resource)
            .build();
        let tracer = provider.tracer("toolgate");
        (
            Some(tracing_opentelemetry::layer().with_tracer(tracer)),
            Some(provider),
        )
    }
}
