"""Prometheus metrics (CONTRACTS section 10) and optional OpenTelemetry / Sentry setup.

Metrics live in the default registry, so ``prometheus_client.generate_latest()`` exposes them in any
process (api on /metrics, worker on :9100). Label values must stay low-cardinality: use route
templates, never raw paths or ids.
"""

from __future__ import annotations

import logging
from typing import Any

from prometheus_client import Counter, Gauge, Histogram

from agentloom.core.settings import Settings

log = logging.getLogger("agentloom.telemetry")

HTTP_REQUESTS = Counter("al_http_requests_total", "HTTP requests", ["route", "method", "status"])
HTTP_DURATION = Histogram(
    "al_http_request_duration_seconds",
    "HTTP request latency",
    ["route", "method"],
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2.5, 5, 10),
)
RUNS = Counter("al_runs_total", "Runs by status transition", ["status"])
RUN_DURATION = Histogram("al_run_duration_seconds", "Run wall time", buckets=(0.5, 1, 2, 5, 10, 30, 60, 120, 300, 900))
RUN_STEPS = Counter("al_run_steps_total", "Run steps", ["node_type", "status"])
APPROVALS_PENDING = Gauge("al_approvals_pending", "Pending approvals (all tenants)")
OUTBOX_LAG = Gauge("al_outbox_lag_seconds", "Age of the oldest unpublished outbox row")
QUEUE_DEPTH = Gauge("al_queue_depth", "Entries waiting or unacked in a run stream for the engine group", ["stream"])
LLM_TOKENS = Counter("al_llm_tokens_total", "LLM tokens", ["provider", "direction"])
LLM_COST = Counter("al_llm_cost_usd_total", "LLM cost in USD", ["provider"])
LLM_REQUESTS = Counter("al_llm_requests_total", "LLM provider calls", ["provider", "outcome"])
LLM_ERRORS = Counter("al_llm_errors_total", "LLM provider errors", ["provider", "kind"])
# engine worker (wave 2)
RUN_START_LATENCY = Histogram(
    "al_run_start_latency_seconds",
    "Run start latency: created (queued) -> first claimed by a worker (running)",
    buckets=(0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 30, 60),
)
APPROVALS_OLDEST_AGE = Gauge("al_approvals_oldest_pending_age_seconds", "Age of the oldest pending approval")
WORKER_MESSAGES = Counter("al_worker_messages_total", "Queue messages handled by the worker", ["topic", "outcome"])
OUTBOX_RELAYED = Counter("al_outbox_relayed_total", "Outbox rows relayed to Redis")
RUNS_DLQ = Counter("al_runs_dlq_total", "Messages moved to the dead-letter stream al:runs:dlq")

_tracing_on = False


def setup_tracing(settings: Settings, app: Any | None = None, engine: Any | None = None) -> bool:
    """Enable OTel export when ``AL_OTEL_EXPORTER_OTLP_ENDPOINT`` is set. Returns True if enabled."""
    global _tracing_on
    if not settings.otel_exporter_otlp_endpoint:
        return False
    try:
        from opentelemetry import trace
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
        from opentelemetry.instrumentation.redis import RedisInstrumentor
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor

        if not _tracing_on:
            provider = TracerProvider(
                resource=Resource.create(
                    {
                        "service.name": settings.service_name,
                        "deployment.environment": settings.env,
                    }
                )
            )
            endpoint = settings.otel_exporter_otlp_endpoint.rstrip("/") + "/v1/traces"
            provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=endpoint)))
            trace.set_tracer_provider(provider)
            HTTPXClientInstrumentor().instrument()
            RedisInstrumentor().instrument()
            _tracing_on = True
        if app is not None:
            from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

            FastAPIInstrumentor.instrument_app(app, excluded_urls="healthz,readyz,metrics")
        if engine is not None:
            from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor

            SQLAlchemyInstrumentor().instrument(engine=engine.sync_engine)
        return True
    except Exception:  # never let telemetry take the service down
        log.exception("tracing setup failed")
        return False


def setup_sentry(settings: Settings) -> bool:
    if not settings.sentry_dsn:
        return False
    import sentry_sdk

    sentry_sdk.init(
        dsn=settings.sentry_dsn.get_secret_value(),
        environment=settings.env,
        traces_sample_rate=0.0,
    )
    return True
