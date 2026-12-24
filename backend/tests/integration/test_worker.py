"""Worker: relay, lanes, DLQ, gauges, SIGTERM drain, and the real loop on a real redis-server."""

from __future__ import annotations

import asyncio
import json
import shutil
import socket
import subprocess
from collections.abc import AsyncIterator, Iterator
from typing import Any

import httpx
import pytest
from fakeredis import FakeAsyncRedis
from prometheus_client import REGISTRY
from redis.asyncio import Redis

from agentloom.core.events import RUNS_DLQ, RUNS_GROUP, RUNS_STREAM
from agentloom.core.llm import LLMRegistry, LLMRequest, LLMResponse, MockProvider
from agentloom.engine.checkpoint import open_checkpointer
from agentloom.worker.main import Worker
from tests.integration.engine_kit import FakeToolgate, create_incident_copilot, drain, make_engine, run_of, start_run


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="module")
async def saver(settings) -> AsyncIterator[Any]:  # type: ignore[no-untyped-def]
    async with open_checkpointer(settings) as s:
        yield s


@pytest.fixture
async def team(client, login) -> dict[str, Any]:  # type: ignore[no-untyped-def]
    owner = await login("owner")
    return {"owner": owner, **(await create_incident_copilot(client, owner["headers"]))}


async def test_relay_lanes_and_payload(client, team, settings, saver) -> None:  # type: ignore[no-untyped-def]
    r = FakeAsyncRedis(decode_responses=True)
    s = settings.model_copy(update={"lane_routing": True, "worker_lane": "fast"})
    w = Worker(s, redis=r, engine=make_engine(s, r, checkpointer=saver))
    await w.ensure_groups()
    h = team["owner"]["headers"]
    agent_run = await start_run(client, h, agent=team["triage"], input={"text": "x"})
    flow_run = await start_run(client, h, flow=team["flow"])
    while await w.relay_once():
        pass
    fast = [json.loads(f["data"]) for _, f in await r.xrange("al:runs:fast")]
    flow = [json.loads(f["data"]) for _, f in await r.xrange("al:runs:flow")]
    assert agent_run in [m["run_id"] for m in fast]
    assert flow_run in [m["run_id"] for m in flow]
    msg = next(m for m in fast if m["run_id"] == agent_run)
    assert msg["topic"] == "runs.start"
    assert msg["tenant_id"] == team["owner"]["tenant_id"]
    assert msg["outbox_id"] > 0
    assert await w.relay_once() == 0  # published rows are not relayed twice
    assert w.stream == "al:runs:fast"
    await w.consume_once(block_ms=None, wait=True)  # the fast-lane worker only sees agent runs
    assert (await run_of(client, h, agent_run))["status"] == "succeeded"
    assert (await run_of(client, h, flow_run))["status"] == "queued"
    await r.aclose()


async def test_relay_sends_lanes_without_workers_to_flow(client, team, settings, saver) -> None:  # type: ignore[no-untyped-def]
    """Small Helm profiles run only the flow lane: agent runs (tagged fast) must still be consumed."""
    r = FakeAsyncRedis(decode_responses=True)
    s = settings.model_copy(update={"lane_routing": True, "worker_lane": "flow", "lanes_enabled": ["flow"]})
    w = Worker(s, redis=r, engine=make_engine(s, r, checkpointer=saver))
    await w.ensure_groups()
    h = team["owner"]["headers"]
    agent_run = await start_run(client, h, agent=team["triage"], input={"text": "x"})
    while await w.relay_once():
        pass
    assert await r.xlen("al:runs:fast") == 0
    flow = [json.loads(f["data"]) for _, f in await r.xrange("al:runs:flow")]
    assert agent_run in [m["run_id"] for m in flow]
    await w.consume_once(block_ms=None, wait=True)
    assert (await run_of(client, h, agent_run))["status"] == "succeeded"
    await w.update_gauges()
    assert REGISTRY.get_sample_value("al_queue_depth", {"stream": "al:runs:flow"}) == 0
    await r.aclose()


def test_route_stream_fallbacks() -> None:
    from agentloom.worker.main import route_stream

    assert route_stream("fast", ["fast", "flow", "batch"]) == "al:runs:fast"
    assert route_stream("fast", ["flow"]) == "al:runs:flow"
    assert route_stream("batch", ["fast"]) == "al:runs:fast"
    assert route_stream("bogus", ["flow", "batch"]) == "al:runs:flow"


async def test_poison_and_malformed_messages_go_to_dlq(client, team, settings, saver) -> None:  # type: ignore[no-untyped-def]
    r = FakeAsyncRedis(decode_responses=True)
    w = Worker(settings, redis=r, engine=make_engine(settings, r, checkpointer=saver))
    await w.ensure_groups()
    h = team["owner"]["headers"]
    run_id = await start_run(client, h, flow=team["flow"])
    data = json.dumps({"topic": "runs.start", "run_id": run_id, "tenant_id": team["owner"]["tenant_id"]})
    mid = await r.xadd(RUNS_STREAM, {"data": data})
    await r.xreadgroup(RUNS_GROUP, w.worker_id, {RUNS_STREAM: ">"})
    assert await w.handle(mid, {"data": data}, deliveries=6) == "dlq"
    bad = await r.xadd(RUNS_STREAM, {"data": "{not json"})
    await r.xreadgroup(RUNS_GROUP, w.worker_id, {RUNS_STREAM: ">"})
    assert await w.handle(bad, {"data": "{not json"}, deliveries=1) == "dlq"
    dlq = await r.xrange(RUNS_DLQ)
    assert [f["reason"] for _, f in dlq] == ["delivered 6 times", "malformed message"]
    assert (await r.xpending(RUNS_STREAM, RUNS_GROUP))["pending"] == 0
    run = await run_of(client, h, run_id)
    assert run["status"] == "failed"
    assert "engine gave up" in run["error"]
    await r.aclose()


async def test_gauges(client, team, settings, saver) -> None:  # type: ignore[no-untyped-def]
    r = FakeAsyncRedis(decode_responses=True)
    w = Worker(settings, redis=r, engine=make_engine(settings, r, FakeToolgate(), checkpointer=saver))
    h = team["owner"]["headers"]
    await start_run(client, h, flow=team["flow"])
    await drain(w)  # reaches the approval gate
    await start_run(client, h, flow=team["flow"])  # one unrelayed outbox row
    await w.update_gauges()
    assert REGISTRY.get_sample_value("al_approvals_pending") >= 1
    assert REGISTRY.get_sample_value("al_approvals_oldest_pending_age_seconds") >= 0
    assert REGISTRY.get_sample_value("al_outbox_lag_seconds") >= 0
    await w.relay_once()
    await w.update_gauges()
    assert REGISTRY.get_sample_value("al_queue_depth", {"stream": "al:runs"}) >= 1
    assert REGISTRY.get_sample_value("al_run_start_latency_seconds_count") >= 1
    await r.aclose()


class _Gate:
    """A provider that blocks until released, to stop a worker in the middle of a step."""

    name = "mock"

    def __init__(self) -> None:
        self.entered, self.release = asyncio.Event(), asyncio.Event()
        self.mock = MockProvider()

    async def complete(self, req: LLMRequest) -> LLMResponse:
        self.entered.set()
        await self.release.wait()
        return await self.mock.complete(req)


async def test_sigterm_finishes_the_step_and_requeues(client, team, settings, saver) -> None:  # type: ignore[no-untyped-def]
    r = FakeAsyncRedis(decode_responses=True)
    gate = _Gate()
    a = Worker(
        settings,
        redis=r,
        engine=make_engine(
            settings, r, FakeToolgate(), checkpointer=saver, llm=LLMRegistry({"mock": gate}, fallbacks=[])
        ),
    )
    await a.ensure_groups()
    h = team["owner"]["headers"]
    run_id = await start_run(client, h, agent=team["triage"], input={"text": "hello"})
    await a.relay_once()
    await a.consume_once(block_ms=None)
    await asyncio.wait_for(gate.entered.wait(), 10)
    a.request_stop()  # SIGTERM while the agent step is running
    gate.release.set()
    await asyncio.wait_for(a.drain(), 20)
    assert (await run_of(client, h, run_id))["status"] == "running"
    entries = [json.loads(f["data"]) for _, f in await r.xrange(RUNS_STREAM)]
    assert any(e.get("continuation") and e["run_id"] == run_id for e in entries)
    b = Worker(settings, redis=r, engine=make_engine(settings, r, FakeToolgate(), checkpointer=saver))
    await drain(b)
    run = await run_of(client, h, run_id)
    assert run["status"] == "succeeded", run
    steps = (await client.get(f"/v1/runs/{run_id}/steps", headers=h)).json()
    assert [s["nodeId"] for s in steps] == ["trigger", "agent", "output"]  # the finished step was not redone
    await r.aclose()


# ---------------------------------------------------------------- real redis-server + the real loops
@pytest.fixture(scope="module")
def real_redis_url() -> Iterator[str]:
    exe = shutil.which("redis-server")
    if not exe:
        pytest.skip("redis-server not installed")
    port = _free_port()
    proc = subprocess.Popen(
        [exe, "--port", str(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(50):
            with socket.socket() as s:
                if s.connect_ex(("127.0.0.1", port)) == 0:
                    break
            subprocess.run(["sleep", "0.1"], check=True)
        yield f"redis://127.0.0.1:{port}/0"
    finally:
        proc.terminate()
        proc.wait(5)


async def test_real_loop_on_redis_server(client, team, settings, saver, real_redis_url) -> None:  # type: ignore[no-untyped-def]
    port = _free_port()
    s = settings.model_copy(
        update={"redis_url": real_redis_url, "worker_metrics_port": port, "worker_relay_interval_s": 0.05}
    )
    r = Redis.from_url(real_redis_url, decode_responses=True)
    w = Worker(s, redis=r, engine=make_engine(s, r, FakeToolgate(), checkpointer=saver))
    task = asyncio.create_task(w.run(install_signals=False, http=True))
    h = team["owner"]["headers"]
    run_id = await start_run(client, h, agent=team["triage"], input={"text": "real loop"})
    status = ""
    for _ in range(100):
        status = (await run_of(client, h, run_id))["status"]
        if status == "succeeded":
            break
        await asyncio.sleep(0.1)
    assert status == "succeeded"
    async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}") as hc:
        for _ in range(50):
            try:
                health = await hc.get("/healthz")
                break
            except httpx.ConnectError:
                await asyncio.sleep(0.1)
        assert health.status_code == 200
        assert health.json()["status"] == "ok"
        assert (await hc.get("/readyz")).status_code == 200
        metrics = (await hc.get("/metrics")).text
        assert "al_run_start_latency_seconds_bucket" in metrics
        assert "al_queue_depth" in metrics
    w.request_stop()
    await asyncio.wait_for(task, 15)
    events = await r.xrange(f"al:events:{run_id}")
    assert json.loads(events[-1][1]["data"])["type"] == "done"
    await r.aclose()


async def test_a_long_message_is_kept_claimed(settings, saver) -> None:  # type: ignore[no-untyped-def]
    """Review R-5: a healthy long run must not be XAUTOCLAIMed (and later dead-lettered) by other workers."""
    r = FakeAsyncRedis(decode_responses=True)
    s = settings.model_copy(update={"worker_claim_idle_ms": 300})
    a = Worker(s, redis=r, engine=make_engine(s, r, checkpointer=saver), worker_id="a")
    b = Worker(s, redis=r, engine=make_engine(s, r, checkpointer=saver), worker_id="b")
    await a.ensure_groups()
    await r.xadd("al:runs", {"data": json.dumps({"topic": "noop", "run_id": "x", "tenant_id": "y"})})
    started = asyncio.Event()

    async def slow(msg_id: str, fields: dict[str, Any], deliveries: int) -> str:
        started.set()
        await asyncio.sleep(1.2)
        return "ok"

    a.handle = slow  # type: ignore[method-assign]
    await a.consume_once(block_ms=None)
    await started.wait()
    claimed = 0
    for _ in range(4):
        await asyncio.sleep(0.3)
        claimed += await b.reclaim_once()
    assert claimed == 0
    await asyncio.gather(*a.inflight, return_exceptions=True)
    await r.aclose()
