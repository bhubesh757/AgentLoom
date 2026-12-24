"""Engine worker (``python -m agentloom.worker``), CONTRACTS section 6 + v2 B.

Loops (all in one asyncio process):

* **relay** - outbox rows -> Redis: ``agentloom_outbox_claim`` (FOR UPDATE SKIP LOCKED) -> ``XADD`` ->
  ``agentloom_outbox_mark_published``, in one transaction (at-least-once).
* **consumer** - ``XREADGROUP GROUP engine <worker-id>`` on the lane's stream; ``runs.start`` /
  ``runs.resume`` / ``runs.cancel`` -> :class:`agentloom.engine.runner.Engine`. A message is acked only
  after it was handled; an unexpected error leaves it pending for redelivery.
* **reclaimer** - ``XAUTOCLAIM`` of messages idle > 60 s (a dead worker's); after 5 deliveries the
  message goes to ``al:runs:dlq`` and its run is failed.
* **sweeper** - approvals past their TTL -> ``expired`` + ``runs.resume {decision: expired}`` (the run
  becomes ``blocked``, never auto-approved); ``waiting_provider`` runs whose backoff elapsed are re-queued.
* **gauges** - ``al_outbox_lag_seconds``, ``al_queue_depth``, ``al_approvals_pending``,
  ``al_approvals_oldest_pending_age_seconds``.
* **http** on ``AL_WORKER_METRICS_PORT`` (9100): ``/healthz``, ``/readyz``, ``/metrics``.

Lanes: ``AL_WORKER_LANE`` = ``all`` (default; stream ``al:runs``) or ``fast|flow|batch`` (stream
``al:runs:<lane>``). The relay writes lane streams only when ``AL_LANE_ROUTING=true``.

SIGTERM: stop reading, let every in-flight run finish its current step (the engine stops at the next
step boundary and the run is re-queued from its checkpoint), wait up to ``AL_WORKER_DRAIN_S``, exit.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import signal
import socket
import uuid
from typing import Any

from redis.asyncio import Redis
from sqlalchemy import text

from agentloom.core import outbox
from agentloom.core.db import system_session
from agentloom.core.events import RUNS_DLQ, RUNS_GROUP, RUNS_STREAM, publish_event
from agentloom.core.settings import Settings
from agentloom.core.telemetry import (
    APPROVALS_OLDEST_AGE,
    APPROVALS_PENDING,
    OUTBOX_LAG,
    OUTBOX_RELAYED,
    QUEUE_DEPTH,
    RUNS,
    WORKER_MESSAGES,
)
from agentloom.core.telemetry import RUNS_DLQ as DLQ_TOTAL
from agentloom.engine import store
from agentloom.engine.runner import BUSY, REQUEUE, Engine

log = logging.getLogger("agentloom.worker")
LANES = ("fast", "flow", "batch")


def lane_stream(lane: str) -> str:
    return RUNS_STREAM if lane in ("all", "", None) else f"{RUNS_STREAM}:{lane}"


def route_stream(lane: str, enabled: list[str]) -> str:
    """Stream for a run tagged ``lane`` when lane routing is on. A lane without workers falls back to
    ``flow`` (then to the first enabled lane), so a run is never parked on a stream nobody reads."""
    if lane in enabled and lane in LANES:
        return lane_stream(lane)
    fallback = "flow" if "flow" in enabled else next((x for x in enabled if x in LANES), "flow")
    return lane_stream(fallback)


def make_worker_id() -> str:
    return f"{socket.gethostname()}-{os.getpid()}-{uuid.uuid4().hex[:6]}"


class Worker:
    def __init__(self, settings: Settings, *, redis: Redis, engine: Engine, worker_id: str | None = None) -> None:
        self.settings, self.redis, self.engine = settings, redis, engine
        self.worker_id = worker_id or engine.worker_id
        self.stream = lane_stream(settings.worker_lane)
        self.stopping = asyncio.Event()
        self.inflight: set[asyncio.Task[None]] = set()
        self.slots = asyncio.Semaphore(settings.worker_concurrency)
        self.loops: list[asyncio.Task[None]] = []
        self.busy_wait_s = 20.0

    # ------------------------------------------------------------------ lifecycle
    async def run(self, *, install_signals: bool = True, http: bool = True) -> None:
        await self.ensure_groups()
        if install_signals:
            loop = asyncio.get_running_loop()
            for sig in (signal.SIGTERM, signal.SIGINT):
                with contextlib.suppress(NotImplementedError):
                    loop.add_signal_handler(sig, self.request_stop)
        self.loops = [
            asyncio.create_task(self._forever("relay", self.relay_once, self.settings.worker_relay_interval_s)),
            asyncio.create_task(self._consume_loop()),
            asyncio.create_task(self._forever("reclaim", self.reclaim_once, self.settings.worker_claim_idle_ms / 4000)),
            asyncio.create_task(self._forever("sweep", self.sweep_once, self.settings.worker_sweep_interval_s)),
            asyncio.create_task(self._forever("gauges", self.update_gauges, 15.0)),
        ]
        server = None
        if http:
            from agentloom.worker.http import serve

            server = asyncio.create_task(serve(self))
        log.info("worker started", extra={"worker_id": self.worker_id, "stream": self.stream})
        await self.stopping.wait()
        await self.drain()
        for t in self.loops:
            t.cancel()
        await asyncio.gather(*self.loops, return_exceptions=True)
        if server is not None:
            server.cancel()
            await asyncio.gather(server, return_exceptions=True)
        log.info("worker stopped")

    def request_stop(self) -> None:
        if not self.stopping.is_set():
            log.info("stop requested: finishing in-flight steps")
            self.stopping.set()
            self.engine.stop_event.set()

    async def drain(self) -> None:
        if self.inflight:
            _done, pending = await asyncio.wait(self.inflight, timeout=self.settings.worker_drain_s)
            for t in pending:
                t.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

    def healthy(self) -> bool:
        return all(not t.done() or t.cancelled() for t in self.loops) or self.stopping.is_set()

    async def _forever(self, name: str, fn: Any, interval: float) -> None:
        while not self.stopping.is_set():
            try:
                busy = await fn()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("%s loop failed; retrying", name)
                busy = 0
            if not busy:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self.stopping.wait(), timeout=interval)

    async def ensure_groups(self) -> None:
        streams = {self.stream} | ({lane_stream(x) for x in LANES} if self.settings.lane_routing else set())
        for s in streams:
            try:
                await self.redis.xgroup_create(s, RUNS_GROUP, id="0", mkstream=True)
            except Exception as exc:
                if "BUSYGROUP" not in str(exc):
                    raise

    # ------------------------------------------------------------------ relay
    async def relay_once(self, limit: int = 100) -> int:
        async with system_session() as db:
            rows = await outbox.claim_batch(db, limit=limit)
            if not rows:
                return 0
            for r in rows:
                msg = {"topic": r.topic, "outbox_id": r.id, "tenant_id": str(r.tenant_id), **r.payload}
                lane = str(r.payload.get("lane") or "flow")
                target = route_stream(lane, self.settings.lanes_enabled) if self.settings.lane_routing else RUNS_STREAM
                await self.redis.xadd(target, {"data": json.dumps(msg, default=str)})
            await outbox.mark_published(db, [r.id for r in rows])
        OUTBOX_RELAYED.inc(len(rows))
        return len(rows)

    # ------------------------------------------------------------------ consumer
    async def _consume_loop(self) -> None:
        while not self.stopping.is_set():
            try:
                await self.consume_once(block_ms=2000)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("consumer read failed; retrying")
                await asyncio.sleep(1.0)

    async def consume_once(self, block_ms: int | None = 2000, *, wait: bool = False) -> int:
        """Read new messages (as many as free slots) and start handling them. ``wait`` = finish them."""
        free = self.free_slots()
        if free <= 0:
            await asyncio.sleep(0.05)
            return 0
        try:
            resp: Any = await self.redis.xreadgroup(
                RUNS_GROUP, self.worker_id, {self.stream: ">"}, count=free, block=block_ms
            )
        except Exception as exc:
            if "NOGROUP" not in str(exc):
                raise
            await self.ensure_groups()  # Valkey restarted empty or the stream was trimmed away
            return 0
        n = 0
        tasks = []
        for _stream, entries in resp or []:
            for msg_id, fields in entries:
                tasks.append(self._spawn(str(msg_id), fields, deliveries=1))
                n += 1
        if wait and tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        return n

    def free_slots(self) -> int:
        return max(0, self.settings.worker_concurrency - len(self.inflight))

    def _spawn(self, msg_id: str, fields: dict[str, Any], deliveries: int) -> asyncio.Task[None]:
        task = asyncio.create_task(self._guarded(msg_id, fields, deliveries))
        self.inflight.add(task)
        task.add_done_callback(self.inflight.discard)
        return task

    async def _guarded(self, msg_id: str, fields: dict[str, Any], deliveries: int) -> None:
        async with self.slots:
            keepalive = asyncio.create_task(self._keep_claimed(msg_id))
            try:
                await self.handle(msg_id, fields, deliveries)
            except Exception:
                WORKER_MESSAGES.labels("?", "error").inc()
                log.exception("message handling failed; it stays pending for redelivery", extra={"msg_id": msg_id})
            finally:
                keepalive.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await keepalive

    async def _keep_claimed(self, msg_id: str) -> None:
        """While a message is being handled, re-claim it (JUSTID: no delivery count bump) well before
        ``AL_WORKER_CLAIM_IDLE_MS``, so other workers do not XAUTOCLAIM a long, healthy run and
        dead-letter it after ``AL_WORKER_MAX_DELIVERIES`` reclaims (review R-5)."""
        every = max(0.05, self.settings.worker_claim_idle_ms / 3000)
        while True:
            await asyncio.sleep(every)
            try:
                await self.redis.xclaim(self.stream, RUNS_GROUP, self.worker_id, 0, [msg_id], justid=True)
            except Exception:
                log.debug("keep-claim failed", exc_info=True, extra={"msg_id": msg_id})

    async def handle(self, msg_id: str, fields: dict[str, Any], deliveries: int) -> str:
        try:
            data = json.loads(fields.get("data", "{}"))
            topic = str(data["topic"])
            run_id, tenant_id = uuid.UUID(str(data["run_id"])), uuid.UUID(str(data["tenant_id"]))
        except (KeyError, ValueError, TypeError):
            await self._dead_letter(msg_id, fields, "malformed message", None)
            return "dlq"
        if deliveries > self.settings.worker_max_deliveries:
            if await store.lease_active(tenant_id, run_id):  # alive elsewhere: a duplicate, not poison
                WORKER_MESSAGES.labels(topic, "busy").inc()
                return BUSY
            await self._dead_letter(msg_id, fields, f"delivered {deliveries} times", (run_id, tenant_id))
            return "dlq"
        if topic == outbox.TOPIC_RUN_CANCEL:
            outcome = await self.engine.cancel(run_id, tenant_id)
        elif topic in (outbox.TOPIC_RUN_START, outbox.TOPIC_RUN_RESUME):
            resume = None
            if topic == outbox.TOPIC_RUN_RESUME:
                resume = {"approval_id": str(data.get("approval_id")), "decision": str(data.get("decision"))}
            outcome = await self.engine.execute(run_id, tenant_id, resume=resume)
            waited = 0.0
            while outcome == BUSY and waited < self.busy_wait_s and not self.stopping.is_set():
                await asyncio.sleep(0.5)  # another worker is finishing a step of this run
                waited += 0.5
                outcome = await self.engine.execute(run_id, tenant_id, resume=resume)
            if outcome == BUSY:
                WORKER_MESSAGES.labels(topic, "busy").inc()
                return BUSY  # stays pending; reclaimed after the idle timeout
            if outcome == REQUEUE:
                await self.redis.xadd(self.stream, {"data": json.dumps({**data, "continuation": True})})
        else:
            outcome = "ignored"
        await self.redis.xack(self.stream, RUNS_GROUP, msg_id)
        WORKER_MESSAGES.labels(topic, outcome).inc()
        return outcome

    async def _dead_letter(
        self, msg_id: str, fields: dict[str, Any], reason: str, ids: tuple[uuid.UUID, uuid.UUID] | None
    ) -> None:
        entry: dict[Any, Any] = {**fields, "reason": reason, "msg_id": msg_id, "worker": self.worker_id}
        await self.redis.xadd(RUNS_DLQ, entry)
        DLQ_TOTAL.inc()
        if ids is not None:
            run_id, tenant_id = ids
            changed, _, _ = await store.transition(tenant_id, run_id, "failed", error=f"engine gave up: {reason}")
            if changed:
                RUNS.labels("failed").inc()
                for ev in ({"type": "status", "status": "failed"}, {"type": "done", "status": "failed"}):
                    with contextlib.suppress(Exception):
                        await publish_event(self.redis, run_id, ev)
        await self.redis.xack(self.stream, RUNS_GROUP, msg_id)
        log.error("message moved to the DLQ", extra={"msg_id": msg_id, "reason": reason})

    async def reclaim_once(self, *, wait: bool = False) -> int:
        """XAUTOCLAIM messages idle longer than ``AL_WORKER_CLAIM_IDLE_MS`` (a crashed worker's)."""
        if self.free_slots() <= 0:
            return 0
        resp: Any = await self.redis.xautoclaim(
            self.stream,
            RUNS_GROUP,
            self.worker_id,
            self.settings.worker_claim_idle_ms,
            start_id="0-0",
            count=self.free_slots(),
        )
        entries = resp[1] if resp else []
        tasks = []
        for msg_id, fields in entries:
            if fields is None:  # deleted from the stream meanwhile
                await self.redis.xack(self.stream, RUNS_GROUP, msg_id)
                continue
            info: Any = await self.redis.xpending_range(self.stream, RUNS_GROUP, min=msg_id, max=msg_id, count=1)
            deliveries = int(info[0]["times_delivered"]) if info else 1
            tasks.append(self._spawn(str(msg_id), fields, deliveries))
        if wait and tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        return len(tasks)

    # ------------------------------------------------------------------ sweeper + gauges
    async def sweep_once(self) -> int:
        async with system_session() as db:
            expired = (await db.execute(text("SELECT * FROM agentloom_expire_approvals_enqueue(500)"))).all()
            retries = (await db.execute(text("SELECT * FROM agentloom_due_provider_retries(100)"))).all()
        if expired:
            log.info("expired %s approvals", len(expired))
        return len(expired) + len(retries)

    async def update_gauges(self) -> int:
        async with system_session() as db:
            _pending, lag = await outbox.stats(db)
            row = (await db.execute(text("SELECT pending, oldest_age_s FROM agentloom_approvals_stats()"))).one()
        OUTBOX_LAG.set(lag)
        APPROVALS_PENDING.set(int(row.pending))
        APPROVALS_OLDEST_AGE.set(float(row.oldest_age_s or 0.0))
        # one series per run stream (B-DEP-5): al:runs, or al:runs:<lane> with lane routing
        streams = {self.stream}
        if self.settings.lane_routing:
            streams |= {lane_stream(x) for x in self.settings.lanes_enabled if x in LANES}
        for stream in sorted(streams):
            depth = 0
            try:
                groups: Any = await self.redis.xinfo_groups(stream)
                for g in groups:
                    if g.get("name") == RUNS_GROUP:
                        depth = int(g.get("pending") or 0) + int(g.get("lag") or 0)
            except Exception:
                log.debug("xinfo groups failed for %s", stream, exc_info=True)
            QUEUE_DEPTH.labels(stream).set(depth)
        return 0
