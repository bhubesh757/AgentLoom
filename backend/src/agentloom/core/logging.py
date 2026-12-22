"""JSON logging with correlation fields.

Context variables (``request_id_var``, ``tenant_id_var``, ``run_id_var``) are set at entrypoints
(HTTP middleware, worker job wrapper) and copied onto every log record automatically, together with
the current OpenTelemetry ``trace_id``. Never pass them as function arguments.
"""

from __future__ import annotations

import json
import logging
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

request_id_var: ContextVar[str | None] = ContextVar("request_id", default=None)
tenant_id_var: ContextVar[str | None] = ContextVar("tenant_id", default=None)
run_id_var: ContextVar[str | None] = ContextVar("run_id", default=None)

_RESERVED = set(logging.makeLogRecord({}).__dict__) | {"message", "asctime"}
_CONTEXT_KEYS = ("request_id", "tenant_id", "run_id", "trace_id")
_SECRET_KEYS = ("authorization", "token", "password", "secret", "api_key", "cookie")


def _trace_id() -> str | None:
    try:
        from opentelemetry import trace

        ctx = trace.get_current_span().get_span_context()
        return format(ctx.trace_id, "032x") if ctx.is_valid else None
    except Exception:  # pragma: no cover - otel missing or misconfigured
        return None


class ContextFilter(logging.Filter):
    """Adds request_id, tenant_id, run_id and trace_id to every record."""

    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = request_id_var.get()
        record.tenant_id = tenant_id_var.get()
        record.run_id = run_id_var.get()
        record.trace_id = _trace_id()
        return True


class JsonFormatter(logging.Formatter):
    """One JSON object per line. Extra fields are included; secret-looking keys are masked."""

    def format(self, record: logging.LogRecord) -> str:
        out: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds"),
            "level": record.levelname.lower(),
            "logger": record.name,
            "msg": record.getMessage(),
        }
        for key in _CONTEXT_KEYS:
            val = getattr(record, key, None)
            if val:
                out[key] = val
        for key, val in record.__dict__.items():
            if key in _RESERVED or key in out or key in _CONTEXT_KEYS or key.startswith("_"):
                continue
            out[key] = "***" if any(s in key.lower() for s in _SECRET_KEYS) else val
        if record.exc_info:
            out["exc"] = self.formatException(record.exc_info)
        return json.dumps(out, default=str)


def configure_logging(level: str = "INFO", json_output: bool = True) -> None:
    """Install one stdout handler on the root logger (idempotent)."""
    root = logging.getLogger()
    for h in list(root.handlers):
        if getattr(h, "_agentloom", False):
            root.removeHandler(h)
    handler = logging.StreamHandler(sys.stdout)
    handler._agentloom = True  # type: ignore[attr-defined]
    handler.addFilter(ContextFilter())
    handler.setFormatter(
        JsonFormatter()
        if json_output
        else logging.Formatter("%(levelname)s [rid=%(request_id)s tenant=%(tenant_id)s] %(name)s: %(message)s")
    )
    root.addHandler(handler)
    root.setLevel(level.upper())
    for noisy in ("uvicorn.access", "httpx", "httpcore"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


@contextmanager
def bound(*, request_id: str | None = None, tenant_id: str | None = None, run_id: str | None = None) -> Iterator[None]:
    """Temporarily bind correlation fields (use in worker jobs: ``with bound(run_id=...):``)."""
    tokens = []
    if request_id is not None:
        tokens.append((request_id_var, request_id_var.set(request_id)))
    if tenant_id is not None:
        tokens.append((tenant_id_var, tenant_id_var.set(tenant_id)))
    if run_id is not None:
        tokens.append((run_id_var, run_id_var.set(run_id)))
    try:
        yield
    finally:
        for var, tok in reversed(tokens):
            var.reset(tok)
