"""Governor, contracts/envelopes, graph compile/routing, guardrail mapping, checkpointer URL."""

from __future__ import annotations

from typing import Any

import pytest
from pydantic import ValidationError

from agentloom.engine.agents import policy_kinds
from agentloom.engine.checkpoint import psycopg_url
from agentloom.engine.contracts import HandoffContract, ResultEnvelope, schema_errors
from agentloom.engine.errors import BudgetExceeded, RunTimedOut, StepFailed
from agentloom.engine.governor import Governor, Limits
from agentloom.engine.graph import _make_router, compile_flow, initial_state
from agentloom.engine.runner import agent_definition


def test_governor_limits() -> None:
    g = Governor(Limits(max_tokens=100, max_cost_usd=0.01, max_wall_s=10, max_turns=2))
    g.charge(60, 0.001)
    with pytest.raises(BudgetExceeded) as e:
        g.charge(60, 0.0)
    assert e.value.status == "budget_exceeded"
    assert e.value.limit == "tokens"
    g = Governor(Limits(max_cost_usd=0.01))
    with pytest.raises(BudgetExceeded, match="cost"):
        g.charge(1, 0.02)
    g = Governor(Limits(max_wall_s=10), active_ms_before=9_000)
    g.segment_start -= 2
    with pytest.raises(RunTimedOut) as t:
        g.check()
    assert t.value.status == "timed_out"
    g = Governor(Limits(max_turns=2))
    g.check_turn(2)
    with pytest.raises(BudgetExceeded, match="turns"):
        g.check_turn(3)


def test_governor_repeated_tool_call() -> None:
    g = Governor(Limits())
    g.note_call("devops-restart-service", {"service": "a"}, "run:n1")
    g.note_call("devops-restart-service", {"service": "a"}, "run:n1")  # same key = same call (approved retry)
    g.note_call("devops-restart-service", {"service": "b"}, "run:n2")
    with pytest.raises(BudgetExceeded, match="same call"):
        g.note_call("devops-restart-service", {"service": "a"}, "run:n3")


def test_envelope_is_strict_and_compact() -> None:
    env = ResultEnvelope(agent="triage", status="ok", output={"x": "y" * 5000}, confidence=0.8, evidence=["c1"])
    c = env.compact(100)
    assert c["output"].endswith("[truncated]")
    assert c["evidence"] == ["c1"]
    with pytest.raises(ValidationError):
        ResultEnvelope.model_validate({"agent": "a", "status": "ok", "chat_history": ["leak"]})
    with pytest.raises(ValidationError):
        ResultEnvelope(agent="a", status="done")  # type: ignore[arg-type]
    with pytest.raises(ValidationError):
        HandoffContract(goal="", inputs={})
    schema = {"type": "object", "properties": {"cause": {"type": "string"}}, "required": ["cause"]}
    assert schema_errors({"cause": "deploy"}, schema) == []
    assert schema_errors({}, schema) == ["<root>: 'cause' is a required property"]
    assert "not a valid JSON schema" in schema_errors({}, {"type": 7})[0]


def test_policy_kinds() -> None:
    assert policy_kinds(["gr-injection", "gr-pii", "gr-secret", "gr-toxicity"], "input") == [
        "pii-redaction",
        "prompt-injection",
    ]
    assert policy_kinds(["gr-injection", "gr-pii", "gr-secret"], "output") == ["pii-redaction", "secret-leak"]


FLOW: dict[str, Any] = {
    "nodes": [
        {"id": "t", "type": "trigger", "data": {"label": "in"}},
        {"id": "c", "type": "condition", "data": {"label": "c", "config": {"expression": "x == 1"}}},
        {"id": "yes", "type": "transform", "data": {"label": "y"}},
        {"id": "no", "type": "transform", "data": {"label": "n"}},
        {"id": "any", "type": "transform", "data": {"label": "a"}},
        {"id": "o", "type": "output", "data": {"label": "out"}},
    ],
    "edges": [
        {"id": "1", "source": "t", "target": "c"},
        {"id": "2", "source": "c", "target": "yes", "sourceHandle": "true"},
        {"id": "3", "source": "c", "target": "no", "sourceHandle": "false"},
        {"id": "4", "source": "c", "target": "any"},
        {"id": "5", "source": "yes", "target": "o"},
        {"id": "6", "source": "no", "target": "o"},
        {"id": "7", "source": "any", "target": "o"},
    ],
}


def test_compile_and_route() -> None:
    from langgraph.checkpoint.memory import InMemorySaver

    compiled = compile_flow(FLOW, ctx=None, checkpointer=InMemorySaver())  # type: ignore[arg-type]
    names = compiled.names
    assert set(names) == {"t", "c", "yes", "no", "any", "o"}
    graph_nodes = set(compiled.graph.get_graph().nodes)
    assert {names[n] for n in names} <= graph_nodes
    nodes = {n["id"]: n for n in FLOW["nodes"]}
    outs = [e for e in FLOW["edges"] if e["source"] == "c"]
    route = _make_router(nodes["c"], outs, names, nodes)
    base: dict[str, Any] = {"values": {"c": 1}}
    assert route({**base, "branches": {"c": "true"}}) == sorted([names["yes"], names["any"]])  # type: ignore[typeddict-item]
    assert route({**base, "branches": {"c": "false"}}) == sorted([names["no"], names["any"]])  # type: ignore[typeddict-item]
    assert route({**base, "halted": {"status": "blocked"}}) == "__end__"  # type: ignore[typeddict-item]
    assert route({"values": {}}) == "__end__"


def test_compile_rejects_bad_trigger_count_and_builds_initial_state() -> None:
    with pytest.raises(StepFailed, match="exactly one trigger"):
        compile_flow({"nodes": [], "edges": []}, ctx=None, checkpointer=None)  # type: ignore[arg-type]
    st = initial_state({"severity": "critical", "service": "api"})
    assert st["vars"] == {"severity": "high", "service": "api"}
    assert st["values"]["__input__"]["service"] == "api"
    d = agent_definition(__import__("uuid").UUID(int=1))
    assert [n["type"] for n in d["nodes"]] == ["trigger", "agent", "output"]


def test_psycopg_url() -> None:
    assert psycopg_url("postgresql+asyncpg://u:p@h:5/db") == "postgresql://u:p@h:5/db"
    assert psycopg_url("postgresql://u@h/db") == "postgresql://u@h/db"
