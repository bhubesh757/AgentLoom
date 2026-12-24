"""Deterministic offline provider (default; used by every test).

* Plain requests -> ``"mock reply: <first 200 chars of the last user message>"``.
* ``json`` requests whose system prompt contains :data:`AGENTSPEC_MARKER` -> a valid AgentSpec draft
  built from the description (same idea as the front-end ``generateAgentSpec``). Tools are picked by
  keyword overlap from catalog lines ``- <tool-id>: <description>`` found in the system prompt.
* ``json`` requests whose system prompt contains :data:`SUPERVISOR_MARKER` -> a routing decision
  ``{"next": <first candidate not yet asked> | "FINISH", "reason": ...}`` read from the ``Candidates:`` and
  ``Already asked:`` lines (the engine's supervisor prompt), so supervisor routing is testable offline.
* ``json`` requests whose system prompt contains ``Reply as JSON matching: <schema>`` -> a minimal
  instance of that JSON schema (strings say ``mock``), so output-schema validation is testable.
* Other ``json`` requests -> ``{"reply": ...}``.
Token usage is estimated as ``len(text) // 4``.
"""

from __future__ import annotations

import json
import re
import time

from agentloom.core.llm.base import LLMRequest, LLMResponse, Usage

AGENTSPEC_MARKER = "[agentspec-draft]"
SUPERVISOR_MARKER = "[supervisor-route]"
SCHEMA_PREFIX = "Reply as JSON matching: "
_STOP_WORDS = (
    "a an the and or to for of in on with that which who is are be it this my our me us please can will "
    "should agent agents create make build new"
)
_STOP = set(_STOP_WORDS.split())
_CATALOG_LINE = re.compile(r"^- ([a-z0-9][a-z0-9-]+): (.*)$", re.MULTILINE)
_PII = re.compile(r"customer|user|email|phone|patient|citizen|personal", re.IGNORECASE)


def _words(text: str) -> list[str]:
    return [w for w in re.split(r"[^a-z0-9]+", text.lower()) if len(w) > 2 and w not in _STOP]


def pick_tools(description: str, catalog: list[tuple[str, str]], limit: int = 6) -> list[str]:
    words = _words(description)
    scored: list[tuple[int, str]] = []
    for tool_id, desc in catalog:
        hay = f"{tool_id} {desc}".lower()
        score = sum((3 if w in tool_id else 1) for w in words if w in hay)
        if score > 0:
            scored.append((score, tool_id))
    scored.sort(key=lambda s: (-s[0], s[1]))
    return [t for _, t in scored[:limit]]


def name_from(description: str) -> str:
    words = [w for w in re.sub(r"[^\w\s-]", "", description).split() if w.lower() not in _STOP][:3]
    return (" ".join(w[:1].upper() + w[1:] for w in words) or "Helper") + " Agent"


def draft_agent_spec(description: str, catalog: list[tuple[str, str]], role: str = "solo") -> dict[str, object]:
    name = name_from(description)
    task = description.strip().rstrip(".")
    guide = (
        "You are a supervisor. Break the task into parts, hand each part to the right sub agent, then combine "
        "their answers."
        if role == "super"
        else "Work step by step. Use a tool when it is more reliable than guessing."
    )
    return {
        "name": name,
        "role": role,
        "description": description[:280],
        "provider": "mock",
        "model": "mock-1",
        "systemPrompt": f"You are {name}. Your job: {task}.\n{guide}\n"
        "If information is missing, say what you need instead of inventing it.",
        "temperature": 0.2,
        "tools": pick_tools(description, catalog),
        "subAgents": [],
        "guardrails": ["gr-injection", *(["gr-pii"] if _PII.search(description) else []), "gr-secret"],
        "memory": "conversation",
        "context": {
            "maxTokens": 8000,
            "strategy": "summarize" if role == "super" else "sliding-window",
            "knowledge": [],
        },
        "tags": ["from-chat"],
    }


def _names(system: str, label: str) -> list[str]:
    m = re.search(rf"^{label}:[ \t]*(.*)$", system, re.MULTILINE)
    return [n.strip() for n in m.group(1).split(",") if n.strip()] if m else []


def route(system: str) -> dict[str, str]:
    asked = set(_names(system, "Already asked"))
    nxt = next((c for c in _names(system, "Candidates") if c not in asked), "FINISH")
    return {"next": nxt, "reason": "mock: next agent not yet asked" if nxt != "FINISH" else "mock: all done"}


def instance_of(schema: object, depth: int = 0) -> object:
    """A small value that satisfies simple JSON schemas (type/properties/required/enum/items/minItems)."""
    if not isinstance(schema, dict) or depth > 6:
        return None
    if "const" in schema:
        const: object = schema["const"]
        return const
    if schema.get("enum"):
        return schema["enum"][0]
    t = schema.get("type")
    if isinstance(t, list):
        t = next((x for x in t if x != "null"), "null")
    if t == "object" or "properties" in schema:
        props = schema.get("properties", {})
        return {k: instance_of(v, depth + 1) for k, v in props.items()}
    if t == "array":
        return [instance_of(schema.get("items", {}), depth + 1) for _ in range(int(schema.get("minItems", 1)))]
    if t == "string":
        return "mock".ljust(int(schema.get("minLength", 0)), "x")
    if t == "integer":
        return int(schema.get("minimum", 1))
    if t == "number":
        return float(schema.get("minimum", 0.5))
    if t == "boolean":
        return True
    return None


def _schema_from(system: str) -> object | None:
    idx = system.find(SCHEMA_PREFIX)
    if idx < 0:
        return None
    try:
        obj: object = json.JSONDecoder().raw_decode(system[idx + len(SCHEMA_PREFIX) :])[0]
    except ValueError:
        return None
    return obj


class MockProvider:
    name = "mock"

    async def complete(self, req: LLMRequest) -> LLMResponse:
        start = time.perf_counter()
        user = next((m.content for m in reversed(req.messages) if m.role == "user"), "")
        system = req.system
        if req.json_mode and AGENTSPEC_MARKER in system:
            catalog = _CATALOG_LINE.findall(system)
            role = "super" if "role: super" in system else "solo"
            text = json.dumps(draft_agent_spec(user, catalog, role))
        elif req.json_mode and SUPERVISOR_MARKER in system:
            text = json.dumps(route(system))
        elif req.json_mode and (schema := _schema_from(system)) is not None:
            text = json.dumps(instance_of(schema))
        elif req.json_mode:
            text = json.dumps({"reply": f"mock reply: {user[:200]}"})
        else:
            text = f"mock reply: {user[:200]}"
        prompt_chars = sum(len(m.content) for m in req.messages)
        return LLMResponse(
            text=text,
            usage=Usage(input=max(1, prompt_chars // 4), output=max(1, len(text) // 4)),
            latency_ms=int((time.perf_counter() - start) * 1000),
            provider=self.name,
            model=req.model,
            cost_usd=0.0,
        )
