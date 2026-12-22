from agentloom.core.flows import validate_flow
from agentloom.core.schemas import FlowDefinition


def _flow(nodes: list[tuple[str, str]], edges: list[tuple[str, str, str | None]]) -> FlowDefinition:
    return FlowDefinition.model_validate(
        {
            "nodes": [{"id": i, "type": t, "position": {"x": 0, "y": 0}, "data": {"label": i}} for i, t in nodes],
            "edges": [
                {"id": f"e{n}", "source": s, "target": d, "sourceHandle": h} for n, (s, d, h) in enumerate(edges)
            ],
        }
    )


def _codes(flow: FlowDefinition) -> set[str]:
    return {i.code for i in validate_flow(flow)}


def test_valid_linear_flow_has_no_issues() -> None:
    flow = _flow([("t", "trigger"), ("a", "agent"), ("o", "output")], [("t", "a", None), ("a", "o", None)])
    assert validate_flow(flow) == []


def test_valid_condition_branches() -> None:
    flow = _flow(
        [("t", "trigger"), ("c", "condition"), ("y", "tool"), ("n", "llm"), ("o", "output")],
        [("t", "c", None), ("c", "y", "true"), ("c", "n", "false"), ("y", "o", None), ("n", "o", None)],
    )
    assert validate_flow(flow) == []


def test_missing_trigger_and_output() -> None:
    assert _codes(_flow([("a", "agent")], [])) >= {"trigger_count", "no_output"}


def test_two_triggers() -> None:
    flow = _flow([("t1", "trigger"), ("t2", "trigger"), ("o", "output")], [("t1", "o", None), ("t2", "o", None)])
    assert "trigger_count" in _codes(flow)


def test_dangling_edge() -> None:
    flow = _flow([("t", "trigger"), ("o", "output")], [("t", "o", None), ("t", "ghost", None)])
    assert "dangling_edge" in _codes(flow)


def test_orphan_node() -> None:
    flow = _flow([("t", "trigger"), ("o", "output"), ("lonely", "tool")], [("t", "o", None)])
    issues = validate_flow(flow)
    assert [(i.code, i.node_id) for i in issues] == [("orphan_node", "lonely")]


def test_cycle_detected() -> None:
    flow = _flow(
        [("t", "trigger"), ("a", "agent"), ("b", "tool"), ("o", "output")],
        [("t", "a", None), ("a", "b", None), ("b", "a", None), ("b", "o", None)],
    )
    assert "cycle" in _codes(flow)


def test_self_loop_and_bad_handle() -> None:
    flow = _flow(
        [("t", "trigger"), ("c", "condition"), ("o", "output")],
        [("t", "c", None), ("c", "c", None), ("c", "o", "maybe")],
    )
    assert {"self_loop", "bad_condition_handle"} <= _codes(flow)


def test_duplicate_node_ids() -> None:
    flow = _flow([("t", "trigger"), ("t", "output")], [])
    assert "duplicate_node" in _codes(flow)
