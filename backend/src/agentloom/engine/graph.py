"""Compile a published flow definition into a LangGraph ``StateGraph``.

* One graph node per flow node (graph names ``n0``, ``n1``... map to flow node ids, so any id works).
* ``START -> trigger``; every node routes through a conditional edge: to ``END`` when the run halted
  (a step was blocked or failed), else to its out-edges. A ``condition`` node only follows edges whose
  ``sourceHandle`` matches its branch (``'true'``/``'false'``) or that have no handle - exactly the
  front-end engine's rule. Nodes with several out-edges fan out in parallel (one LangGraph superstep).
* A node runs at most once per run (front end's ``seen`` set): a second activation via another path is
  a no-op. Its input is the output of its first predecessor (edge order) that produced a value on an
  active edge.
* State is checkpointed after every superstep (``thread_id = run_id``), so a crash resumes after the
  last finished step and an ``interrupt()`` pauses the run for a human.
"""

from __future__ import annotations

import time
from collections.abc import Awaitable, Callable
from typing import Annotated, Any, TypedDict

from langgraph.errors import GraphBubbleUp
from langgraph.graph import END, START, StateGraph
from langgraph.graph.state import CompiledStateGraph

from agentloom.core.llm import LLMUnavailable
from agentloom.engine.conditions import extract_vars
from agentloom.engine.context import RunContext, _jsonable
from agentloom.engine.errors import EngineError, StepFailed
from agentloom.engine.nodes import NodeResult, handle, label_of


def _merge(a: dict[str, Any] | None, b: dict[str, Any] | None) -> dict[str, Any]:
    return {**(a or {}), **(b or {})}


def _union(a: list[str] | None, b: list[str] | None) -> list[str]:
    out = list(a or [])
    out.extend(x for x in (b or []) if x not in out)
    return out


def _first(a: dict[str, Any] | None, b: dict[str, Any] | None) -> dict[str, Any] | None:
    return a or b


def _last(a: dict[str, Any] | None, b: dict[str, Any] | None) -> dict[str, Any] | None:
    return b if b is not None else a


class FlowState(TypedDict, total=False):
    values: Annotated[dict[str, Any], _merge]  # node id -> output
    vars: Annotated[dict[str, Any], _merge]  # run variables (extractVars)
    visited: Annotated[list[str], _union]
    branches: Annotated[dict[str, Any], _merge]  # condition node id -> 'true' | 'false'
    halted: Annotated[dict[str, Any] | None, _first]  # {"status": blocked|error, "node_id", "note"}
    output: Annotated[dict[str, Any] | None, _last]  # {"value": ...} from an output node
    last: Annotated[dict[str, Any] | None, _last]  # {"value": ...} last step output


class CompiledFlow:
    def __init__(self, graph: CompiledStateGraph[Any], names: dict[str, str], recursion_limit: int) -> None:
        self.graph, self.names, self.recursion_limit = graph, names, recursion_limit


def initial_state(value: Any) -> FlowState:
    variables: dict[str, Any] = {}
    extract_vars(value, variables)
    return {"values": {"__input__": value}, "vars": _jsonable(variables), "visited": [], "branches": {}}


def _active(edge: dict[str, Any], nodes: dict[str, dict[str, Any]], branches: dict[str, Any]) -> bool:
    src = nodes.get(str(edge.get("source")))
    handle_ = edge.get("sourceHandle")
    if src is None or src.get("type") != "condition" or not handle_:
        return True
    return bool(branches.get(str(src["id"])) == handle_)


def compile_flow(definition: dict[str, Any], ctx: RunContext, checkpointer: Any) -> CompiledFlow:
    nodes_list: list[dict[str, Any]] = [n for n in definition.get("nodes", []) if isinstance(n, dict)]
    edges: list[dict[str, Any]] = [e for e in definition.get("edges", []) if isinstance(e, dict)]
    nodes = {str(n["id"]): n for n in nodes_list}
    names = {nid: f"n{i}" for i, nid in enumerate(nodes)}
    incoming: dict[str, list[dict[str, Any]]] = {nid: [] for nid in nodes}
    outgoing: dict[str, list[dict[str, Any]]] = {nid: [] for nid in nodes}
    for e in edges:
        s, t = str(e.get("source")), str(e.get("target"))
        if s in nodes and t in nodes:
            outgoing[s].append(e)
            incoming[t].append(e)
    triggers = [nid for nid, n in nodes.items() if n.get("type") == "trigger"]
    if len(triggers) != 1:
        raise StepFailed(f"Flow needs exactly one trigger (has {len(triggers)}).")

    g: StateGraph[FlowState] = StateGraph(FlowState)
    for nid, node in nodes.items():
        g.add_node(names[nid], _make_node(ctx, node, nodes, incoming[nid]))  # type: ignore[call-overload]
    g.add_edge(START, names[triggers[0]])
    for nid, node in nodes.items():
        outs = outgoing[nid]
        if not outs:
            g.add_edge(names[nid], END)
            continue
        targets = sorted({names[str(e["target"])] for e in outs})
        g.add_conditional_edges(names[nid], _make_router(node, outs, names, nodes), [*targets, END])
    limit = max(50, 2 * len(nodes) + 10)
    return CompiledFlow(g.compile(checkpointer=checkpointer), names, limit)


def _make_router(
    node: dict[str, Any], outs: list[dict[str, Any]], names: dict[str, str], nodes: dict[str, dict[str, Any]]
) -> Callable[[FlowState], list[str] | str]:
    nid = str(node["id"])

    def route(state: FlowState) -> list[str] | str:
        if state.get("halted") or nid not in (state.get("values") or {}):
            return END
        branches = state.get("branches") or {}
        nxt = [names[str(e["target"])] for e in outs if _active(e, nodes, branches)]
        return sorted(set(nxt)) or END

    return route


def _make_node(
    ctx: RunContext, node: dict[str, Any], nodes: dict[str, dict[str, Any]], incoming: list[dict[str, Any]]
) -> Callable[[FlowState], Awaitable[dict[str, Any]]]:
    nid, ntype = str(node["id"]), str(node.get("type"))

    async def run(state: FlowState) -> dict[str, Any]:
        if nid in (state.get("visited") or []) or state.get("halted"):
            return {}
        values, branches = state.get("values") or {}, state.get("branches") or {}
        if ntype == "trigger":
            value = values.get("__input__")
        else:
            src = next((e for e in incoming if str(e["source"]) in values and _active(e, nodes, branches)), None)
            if src is None:
                return {}  # activated by an inactive path only
            value = values[str(src["source"])]
        variables = dict(state.get("vars") or {})

        done = ctx.recorded(nid)
        if done is not None:  # recorded before a crash: do not run it again
            result = NodeResult(
                done.status if done.status in ("ok", "blocked", "error") else "ok",
                done.output,
                done.note,
                branch=(done.note or "").rsplit("→ ", 1)[-1].strip() if ntype == "condition" else None,
            )
        else:
            await ctx.checkpoint_guard()
            t0 = time.perf_counter()
            try:
                result = await handle(ctx, node, value, variables)
            except (GraphBubbleUp, EngineError) as exc:
                if not isinstance(exc, StepFailed):
                    raise  # interrupt(), governor, cancel, SIGTERM, provider wait: the runner decides
                result = NodeResult("error", None, str(exc))
            except LLMUnavailable:
                raise  # all providers down: the run waits (waiting_provider) and retries this step
            except Exception as exc:
                result = NodeResult("error", None, f"{type(exc).__name__}: {exc}")
            await ctx.record(
                node_id=nid,
                node_type=ntype,
                label=label_of(node),
                status=result.status,
                input=value,
                output=result.output,
                note=result.note,
                latency_ms=int((time.perf_counter() - t0) * 1000),
            )
        out = _jsonable(result.output)
        extract_vars(out, variables)
        update: dict[str, Any] = {
            "values": {nid: out},
            "vars": _jsonable(variables),
            "visited": [nid],
            "last": {"value": out},
        }
        if result.branch:
            update["branches"] = {nid: result.branch}
        if ntype == "output" and result.status == "ok":
            update["output"] = {"value": out}
        if result.status in ("blocked", "error"):
            update["halted"] = {"status": result.status, "node_id": nid, "note": result.note}
        return update

    return run
