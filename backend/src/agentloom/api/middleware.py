"""Pure ASGI middleware (safe for SSE streaming, unlike BaseHTTPMiddleware).

Sets ``request_id_var`` (from ``X-Request-ID`` or a new uuid4), echoes it on the response, records
``al_http_requests_total`` / ``al_http_request_duration_seconds`` by route template and writes one
access log line per request.
"""

from __future__ import annotations

import logging
import re
import time
import uuid
from typing import Any

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from agentloom.core.logging import request_id_var, tenant_id_var
from agentloom.core.telemetry import HTTP_DURATION, HTTP_REQUESTS

log = logging.getLogger("agentloom.access")
_VALID_RID = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_UNTRACKED = {"/metrics", "/healthz", "/readyz"}


class RouteTemplates:
    """Maps a concrete path to its route template (``/v1/runs/{run_id}``) for metric labels.

    Built from the routers we include, so it does not depend on framework-internal scope keys.
    Literal segments win over parameters (``/v1/agents/generate`` before ``/v1/agents/{agent_id}``).
    """

    def __init__(self, templates: list[str]) -> None:
        uniq = sorted(set(templates), key=lambda t: (t.count("{"), -len(t)))
        self._compiled = [(re.compile("^" + re.sub(r"\\{[^/]+?\\}", "[^/]+", re.escape(t)) + "$"), t) for t in uniq]

    @classmethod
    def from_routers(cls, routers: list[Any]) -> RouteTemplates:
        return cls([route.path for r in routers for route in r.routes])  # APIRouter paths include the prefix

    def match(self, path: str) -> str:
        for rx, template in self._compiled:
            if rx.match(path):
                return template
        return "unmatched"


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp, templates: RouteTemplates | None = None) -> None:
        self.app = app
        self.templates = templates or RouteTemplates([])

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = {k.decode().lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        incoming = headers.get("x-request-id", "")
        rid = incoming if _VALID_RID.match(incoming) else str(uuid.uuid4())
        rid_token = request_id_var.set(rid)
        tenant_token = tenant_id_var.set(None)
        start = time.perf_counter()
        status_holder: dict[str, Any] = {"status": 500}

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                status_holder["status"] = message["status"]
                hdrs = list(message.get("headers", []))
                hdrs.append((b"x-request-id", rid.encode()))
                message["headers"] = hdrs
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            elapsed = time.perf_counter() - start
            template = self.templates.match(scope.get("path", ""))
            method, status = scope["method"], status_holder["status"]
            if template not in _UNTRACKED:
                HTTP_REQUESTS.labels(template, method, str(status)).inc()
                if not template.endswith("/events"):
                    HTTP_DURATION.labels(template, method).observe(elapsed)
                log.info(
                    "request",
                    extra={
                        "method": method,
                        "route": template,
                        "status": status,
                        "duration_ms": round(elapsed * 1000, 1),
                    },
                )
            request_id_var.reset(rid_token)
            tenant_id_var.reset(tenant_token)
