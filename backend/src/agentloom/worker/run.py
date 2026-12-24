"""Process entrypoint: build settings, DB, Redis, toolgate client, LLM registry, checkpointer, engine and
worker, then run until SIGTERM."""

from __future__ import annotations

import os

from agentloom.core import db
from agentloom.core.events import make_redis
from agentloom.core.llm import LLMRegistry
from agentloom.core.logging import configure_logging
from agentloom.core.settings import Settings
from agentloom.core.telemetry import setup_sentry, setup_tracing
from agentloom.core.toolgate_client import ToolgateClient
from agentloom.engine.checkpoint import open_checkpointer
from agentloom.engine.runner import Engine
from agentloom.worker.main import Worker, make_worker_id


async def main(settings: Settings | None = None) -> None:
    if settings is None:
        os.environ.setdefault("AL_SERVICE_NAME", "agentloom-worker")
        settings = Settings()
    configure_logging(settings.log_level, settings.log_json)
    engine_ = db.init_db(settings)
    setup_tracing(settings, engine=engine_)
    setup_sentry(settings)
    redis = make_redis(settings)
    toolgate = ToolgateClient.from_settings(settings)
    llm = LLMRegistry.from_settings(settings)
    worker_id = make_worker_id()
    try:
        async with open_checkpointer(settings) as saver:
            engine = Engine(settings, redis=redis, toolgate=toolgate, llm=llm, checkpointer=saver, worker_id=worker_id)
            await Worker(settings, redis=redis, engine=engine).run()
    finally:
        await toolgate.aclose()
        await llm.aclose()
        await redis.aclose()
        await db.dispose_db()
