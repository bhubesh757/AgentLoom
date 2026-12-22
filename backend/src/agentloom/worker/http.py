"""Worker HTTP endpoints on ``AL_WORKER_METRICS_PORT`` (9100): ``/healthz`` (liveness: the loops are
alive), ``/readyz`` (503 while draining after SIGTERM) and ``/metrics`` (Prometheus)."""

from __future__ import annotations

import contextlib
from collections.abc import Iterator
from typing import TYPE_CHECKING

import uvicorn
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

if TYPE_CHECKING:
    from agentloom.worker.main import Worker


def build_app(worker: Worker) -> Starlette:
    async def healthz(_: Request) -> JSONResponse:
        ok = worker.healthy()
        return JSONResponse(
            {"status": "ok" if ok else "degraded", "worker_id": worker.worker_id, "inflight": len(worker.inflight)},
            status_code=200 if ok else 503,
        )

    async def readyz(_: Request) -> JSONResponse:
        draining = worker.stopping.is_set()
        return JSONResponse({"status": "draining" if draining else "ok"}, status_code=503 if draining else 200)

    async def metrics(_: Request) -> Response:
        return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)

    return Starlette(
        routes=[Route("/healthz", healthz), Route("/readyz", readyz), Route("/metrics", metrics)],
    )


async def serve(worker: Worker) -> None:
    config = uvicorn.Config(
        build_app(worker),
        host="0.0.0.0",  # noqa: S104 - container port; NetworkPolicy keeps it cluster-internal
        port=worker.settings.worker_metrics_port,
        log_level="warning",
        access_log=False,
        lifespan="off",
    )
    await _QuietServer(config).serve()


class _QuietServer(uvicorn.Server):
    """uvicorn's ``capture_signals`` would take over SIGTERM; the worker owns signal handling."""

    @contextlib.contextmanager
    def capture_signals(self) -> Iterator[None]:
        yield
