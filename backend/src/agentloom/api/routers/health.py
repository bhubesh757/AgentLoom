"""Liveness, readiness and Prometheus metrics."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest

from agentloom.core import db

router = APIRouter(tags=["health"])
log = logging.getLogger("agentloom.health")


@router.get("/healthz", summary="Process is up (and which build is running)")
async def healthz(request: Request) -> dict[str, str | None]:
    s = request.app.state.settings
    return {"status": "ok", "version": s.version, "git_sha": s.git_sha}


@router.get("/readyz", summary="Dependencies reachable (db, redis, toolgate)")
async def readyz(request: Request) -> JSONResponse:
    async def check_db() -> bool:
        await db.ping()
        return True

    async def check_redis() -> bool:
        return bool(await request.app.state.redis.ping())

    async def check_toolgate() -> bool:
        return bool(await request.app.state.toolgate.health())

    names = ("database", "redis", "toolgate")
    results = await asyncio.gather(
        *(asyncio.wait_for(c(), timeout=2.0) for c in (check_db, check_redis, check_toolgate)),
        return_exceptions=True,
    )
    checks = {n: ("ok" if r is True else "fail") for n, r in zip(names, results, strict=True)}
    for n, r in zip(names, results, strict=True):
        if isinstance(r, BaseException):
            log.warning("readiness check failed", extra={"check": n, "error": type(r).__name__})
    ok = all(v == "ok" for v in checks.values())
    return JSONResponse({"status": "ok" if ok else "unavailable", "checks": checks}, status_code=200 if ok else 503)


@router.get("/metrics", summary="Prometheus metrics", include_in_schema=False)
async def metrics() -> Response:
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)
