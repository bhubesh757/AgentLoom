"""Flow graph validation (used by ``POST /v1/flows/{id}/publish``; the engine may reuse it).

Rules: unique node ids, exactly one ``trigger``, at least one ``output``, every edge points at real
nodes, no edge into the trigger, no self-loops, every non-trigger node reachable from the trigger
(no orphans), acyclic, and ``condition`` out-edges use ``sourceHandle`` ``"true"``/``"false"``
(or none). Returns a list of problems; empty means valid.
"""

from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import asdict, dataclass

from agentloom.core.schemas import FlowDefinition


@dataclass(frozen=True, slots=True)
class FlowIssue:
    code: str
    message: str
    node_id: str | None = None
    edge_id: str | None = None

    def as_dict(self) -> dict[str, str | None]:
        return asdict(self)


def validate_flow(flow: FlowDefinition) -> list[FlowIssue]:
    issues: list[FlowIssue] = []
    ids: set[str] = set()
    for n in flow.nodes:
        if n.id in ids:
            issues.append(FlowIssue("duplicate_node", f"Node id '{n.id}' is used twice.", node_id=n.id))
        ids.add(n.id)
    types = {n.id: n.type for n in flow.nodes}
    triggers = [n.id for n in flow.nodes if n.type == "trigger"]
    if len(triggers) != 1:
        issues.append(FlowIssue("trigger_count", f"A flow needs exactly one trigger node, found {len(triggers)}."))
    if not any(n.type == "output" for n in flow.nodes):
        issues.append(FlowIssue("no_output", "A flow needs at least one output node."))

    adj: dict[str, list[str]] = defaultdict(list)
    indeg: dict[str, int] = dict.fromkeys(ids, 0)
    edge_ids: set[str] = set()
    for e in flow.edges:
        if e.id in edge_ids:
            issues.append(FlowIssue("duplicate_edge", f"Edge id '{e.id}' is used twice.", edge_id=e.id))
        edge_ids.add(e.id)
        bad = [end for end in (e.source, e.target) if end not in ids]
        if bad:
            issues.append(FlowIssue("dangling_edge", f"Edge '{e.id}' points to unknown node(s) {bad}.", edge_id=e.id))
            continue
        if e.source == e.target:
            issues.append(FlowIssue("self_loop", f"Edge '{e.id}' connects a node to itself.", edge_id=e.id))
            continue
        if types[e.target] == "trigger":
            issues.append(FlowIssue("edge_into_trigger", f"Edge '{e.id}' points into the trigger.", edge_id=e.id))
        if types[e.source] == "output":
            issues.append(FlowIssue("edge_from_output", f"Edge '{e.id}' leaves an output node.", edge_id=e.id))
        if types[e.source] == "condition" and e.source_handle not in (None, "true", "false"):
            issues.append(
                FlowIssue(
                    "bad_condition_handle",
                    f"Edge '{e.id}' from a condition must use sourceHandle 'true' or 'false'.",
                    edge_id=e.id,
                )
            )
        adj[e.source].append(e.target)
        indeg[e.target] += 1

    if len(triggers) == 1:
        seen = {triggers[0]}
        queue = deque([triggers[0]])
        while queue:
            for nxt in adj[queue.popleft()]:
                if nxt not in seen:
                    seen.add(nxt)
                    queue.append(nxt)
        for n in flow.nodes:
            if n.id not in seen:
                issues.append(
                    FlowIssue("orphan_node", f"Node '{n.id}' is not reachable from the trigger.", node_id=n.id)
                )

    # Kahn's algorithm: anything left with in-degree > 0 is on a cycle.
    remaining = dict(indeg)
    queue = deque(i for i, d in remaining.items() if d == 0)
    visited = 0
    while queue:
        cur = queue.popleft()
        visited += 1
        for nxt in adj[cur]:
            remaining[nxt] -= 1
            if remaining[nxt] == 0:
                queue.append(nxt)
    if visited < len(remaining):
        cyclic = sorted(i for i, d in remaining.items() if d > 0)
        issues.append(FlowIssue("cycle", f"The flow has a cycle through {cyclic}."))
    return issues
