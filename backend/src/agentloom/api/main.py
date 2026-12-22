"""App factory. ``uvicorn agentloom.api.main:app`` (or ``create_app(settings)`` in tests)."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from redis.asyncio import Redis

from agentloom import __version__
from agentloom.api.middleware import RequestContextMiddleware, RouteTemplates
from agentloom.api.routers import (
    agents,
    api_keys,
    approvals,
    auth,
    events,
    flows,
    health,
    internal,
    mcp_servers,
    models,
    runs,
    tools,
    triggers,
)
from agentloom.api.routers.tools import ToolCatalogCache
from agentloom.core import db
from agentloom.core.errors import install_error_handlers
from agentloom.core.events import make_redis
from agentloom.core.llm import LLMRegistry
from agentloom.core.logging import configure_logging
from agentloom.core.security import Authenticator
from agentloom.core.settings import Settings, get_settings
from agentloom.core.telemetry import setup_sentry, setup_tracing
from agentloom.core.toolgate_client import ToolgateClient
from agentloom.engine.mcp_client import list_mcp_tools


def create_app(
    settings: Settings | None = None,
    *,
    redis: Redis | None = None,
    toolgate_transport: httpx.AsyncBaseTransport | None = None,
    llm: LLMRegistry | None = None,
) -> FastAPI:
    """Build the API. Tests inject ``redis`` (fakeredis), a toolgate transport (respx/mock) and ``llm``."""
    settings = settings or get_settings()
    configure_logging(settings.log_level, settings.log_json)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        owns_engine = not db.is_initialised()  # a second app in the same process shares the engine
        engine = db.init_db(settings)
        setup_tracing(settings, app, engine)
        setup_sentry(settings)
        app.state.redis = redis or make_redis(settings)
        app.state.toolgate = ToolgateClient.from_settings(settings, transport=toolgate_transport)
        app.state.llm = llm or LLMRegistry.from_settings(settings)
        try:
            yield
        finally:
            await app.state.toolgate.aclose()
            if llm is None:
                await app.state.llm.aclose()
            if redis is None:
                await app.state.redis.aclose()
            if owns_engine:
                await db.dispose_db()

    app = FastAPI(
        title="AgentLoom API",
        version=__version__,
        lifespan=lifespan,
        docs_url="/docs" if settings.env in ("local", "test") else None,
        redoc_url=None,
    )
    app.state.settings = settings
    app.state.authenticator = Authenticator(settings)
    app.state.tool_cache = ToolCatalogCache(settings.tools_cache_ttl_s)
    app.state.mcp_list = list_mcp_tools  # tests swap in a fake

    install_error_handlers(app)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "Idempotency-Key", "Last-Event-ID", "X-Request-ID"],
        expose_headers=["X-Request-ID", "Location", "Idempotent-Replayed", "Retry-After"],
        max_age=600,
    )
    routers = [
        health.router,
        auth.router,
        agents.router,
        flows.router,
        runs.router,
        approvals.router,
        tools.router,
        api_keys.router,
        triggers.router,
        models.router,
        mcp_servers.router,
        events.router,
        internal.router,
    ]
    # outermost: sees every request, even CORS rejections
    app.add_middleware(RequestContextMiddleware, templates=RouteTemplates.from_routers(routers))
    for r in routers:
        app.include_router(r)
    return app


def __getattr__(name: str) -> FastAPI:
    """Lazy ``app`` so importing this module never reads the environment (``uvicorn ...main:app``)."""
    if name == "app":
        instance = create_app()
        globals()["app"] = instance
        return instance
    raise AttributeError(name)
