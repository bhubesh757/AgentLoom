"""Redis Streams helpers (CONTRACTS section 6).

* ``al:runs``               - work queue, consumer group ``engine`` (written by the outbox relay)
* ``al:runs:dlq``           - poison messages
* ``al:events:{run_id}``    - per-run event log read by SSE (``type: step|status|approval|done``)

Each stream entry stores one field ``data`` holding a JSON object.
"""

from __future__ import annotations

import json
import uuid
from typing import Any

from redis.asyncio import Redis

from agentloom.core.settings import Settings

RUNS_STREAM = "al:runs"
RUNS_DLQ = "al:runs:dlq"
RUNS_GROUP = "engine"
EVENTS_MAXLEN = 1000
EVENTS_TTL_S = 24 * 3600
EVENT_TYPES = ("step", "status", "approval", "done")


def events_stream(run_id: uuid.UUID | str) -> str:
    return f"al:events:{run_id}"


def make_redis(settings: Settings) -> Redis:
    """Async client with bounded timeouts. Decoding on: ids and fields come back as ``str``."""
    return Redis.from_url(
        settings.redis_url,
        decode_responses=True,
        socket_timeout=max(10.0, settings.sse_block_ms / 1000 + 5),
        socket_connect_timeout=3.0,
        health_check_interval=30,
    )


async def publish_event(redis: Redis, run_id: uuid.UUID | str, event: dict[str, Any]) -> str:
    """Append an event to the run's stream (capped, 24 h TTL). Returns the stream id."""
    if event.get("type") not in EVENT_TYPES:
        raise ValueError(f"event type must be one of {EVENT_TYPES}")
    key = events_stream(run_id)
    payload = {"data": json.dumps({"run_id": str(run_id), **event}, default=str)}
    async with redis.pipeline(transaction=True) as pipe:
        pipe.xadd(key, payload, maxlen=EVENTS_MAXLEN, approximate=True)  # type: ignore[arg-type]
        pipe.expire(key, EVENTS_TTL_S)
        res = await pipe.execute()
    return str(res[0])


async def read_events(
    redis: Redis,
    run_id: uuid.UUID | str,
    last_id: str = "0-0",
    *,
    block_ms: int | None = None,
    count: int = 100,
) -> list[tuple[str, dict[str, Any]]]:
    """Events after ``last_id`` (exclusive). ``block_ms`` waits for new ones; ``None`` returns now."""
    resp: Any = await redis.xread({events_stream(run_id): last_id}, count=count, block=block_ms)
    out: list[tuple[str, dict[str, Any]]] = []
    for _stream, entries in resp or []:
        for entry_id, fields in entries:
            try:
                data = json.loads(fields.get("data", "{}"))
            except (TypeError, ValueError):
                data = {"type": "status", "raw": fields}
            out.append((str(entry_id), data))
    return out


async def publish_run_message(redis: Redis, message: dict[str, Any]) -> str:
    """XADD to ``al:runs`` (used by the outbox relay). ``message`` must hold ``topic`` and ids."""
    return str(await redis.xadd(RUNS_STREAM, {"data": json.dumps(message, default=str)}))


async def ensure_group(redis: Redis) -> None:
    """Create the ``engine`` consumer group if missing (idempotent)."""
    try:
        await redis.xgroup_create(RUNS_STREAM, RUNS_GROUP, id="0", mkstream=True)
    except Exception as exc:  # redis.ResponseError BUSYGROUP
        if "BUSYGROUP" not in str(exc):
            raise
