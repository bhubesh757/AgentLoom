"""Model routing: pick a provider/model per *task* instead of one model per agent.

Each LLM call in the engine has a task kind (an agent's own job, a supervisor's routing decision,
the final summary). The model is chosen in this order:

1. the agent's ``model_routes[task]`` (per-agent override, ``{"provider", "model"}``),
2. the agent's own ``provider``/``model`` unless the model is ``auto``,
3. the tenant-wide table: ``AL_LLM_ROUTES`` (``task=provider:model`` pairs) over built-in defaults
   for ``AL_LLM_DEFAULT_PROVIDER`` (cheap models for routing/classifying, stronger ones for plans/code).

So a supervisor can route with a small model and write its answer with a large one, and a
"code" sub-agent can use a coding model while a "summarize" sub-agent uses a cheap one.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any, Literal, get_args

from pydantic import BaseModel, Field

TaskKind = Literal["chat", "plan", "code", "summarize", "extract", "classify", "route"]
TASK_KINDS: tuple[str, ...] = get_args(TaskKind)
AUTO = "auto"

TASK_HELP: dict[str, str] = {
    "chat": "General answers and conversation",
    "plan": "Multi-step reasoning, planning, investigation",
    "code": "Writing or reviewing code, SQL, configs",
    "summarize": "Summaries, reports, final answers",
    "extract": "Pull structured fields / JSON out of text",
    "classify": "Labels, triage, yes/no decisions",
    "route": "Supervisor choosing the next sub-agent",
}

# Small/fast tier for routing, classification and extraction; strong tier for planning and code.
_TIERS: dict[str, dict[str, str]] = {
    "anthropic": {"small": "claude-haiku-5-5", "mid": "claude-sonnet-5-6", "large": "claude-opus-5-6"},
    "openai": {"small": "gpt-4.1-mini", "mid": "gpt-4.1", "large": "gpt-4.1"},
}
_TASK_TIER = {
    "route": "small",
    "classify": "small",
    "extract": "small",
    "summarize": "small",
    "chat": "mid",
    "plan": "large",
    "code": "mid",
}


class ModelChoice(BaseModel):
    provider: str = Field(min_length=1, max_length=40)
    model: str = Field(min_length=1, max_length=120)

    def label(self) -> str:
        return f"{self.provider}:{self.model}"


def parse_choice(value: str) -> ModelChoice:
    """``"anthropic:claude-haiku-5-5"`` -> ModelChoice. The model part may itself contain ``:``."""
    provider, sep, model = value.strip().partition(":")
    if not sep or not provider or not model:
        raise ValueError(f"expected provider:model, got {value!r}")
    return ModelChoice(provider=provider.strip(), model=model.strip())


def default_routes(default_provider: str, local_model: str = "llama3.1:8b") -> dict[str, ModelChoice]:
    """Built-in table for one provider. Self-hosted gateways use the one configured model everywhere."""
    tiers = _TIERS.get(default_provider)
    out: dict[str, ModelChoice] = {}
    for task in TASK_KINDS:
        if tiers is not None:
            out[task] = ModelChoice(provider=default_provider, model=tiers[_TASK_TIER[task]])
        elif default_provider in ("openai_compatible", "ollama", "vllm"):
            out[task] = ModelChoice(provider=default_provider, model=local_model)
        else:
            out[task] = ModelChoice(provider=default_provider or "mock", model="mock-1")
    return out


_HINTS: list[tuple[str, re.Pattern[str]]] = [
    ("code", re.compile(r"\b(code|coder|coding|program|script|sql|regex|refactor|debug|developer|terraform)\b")),
    ("extract", re.compile(r"\b(extract|parse|parser|json|fields?|entities|ocr|scrape)\b")),
    ("classify", re.compile(r"\b(classif\w*|triage|categor\w*|label\w*|sentiment|detect\w*|moderat\w*)\b")),
    ("summarize", re.compile(r"\b(summar\w*|digest|report\w*|brief\w*|recap|writer|draft\w*)\b")),
    ("plan", re.compile(r"\b(plan\w*|research\w*|investigat\w*|analy[sz]\w*|root cause|strateg\w*|reason\w*)\b")),
]


def infer_task(agent: Mapping[str, Any]) -> str:
    """The agent's declared ``task_kind``, else a keyword guess from its name, tags and description."""
    declared = agent.get("task_kind")
    if declared in TASK_KINDS:
        return str(declared)
    if agent.get("role") == "super":
        return "plan"
    tags = " ".join(str(t) for t in agent.get("tags") or [])
    blob = f"{agent.get('name', '')} {tags} {agent.get('description', '')}".lower()
    for task, pattern in _HINTS:
        if pattern.search(blob):
            return task
    return "chat"


class ModelRouter:
    """Resolves (agent, task) -> ModelChoice. Stateless apart from the tenant-wide table."""

    def __init__(self, table: Mapping[str, ModelChoice]) -> None:
        missing = [t for t in TASK_KINDS if t not in table]
        if missing:
            raise ValueError(f"route table misses tasks: {missing}")
        self.table: dict[str, ModelChoice] = dict(table)

    @classmethod
    def from_config(
        cls, default_provider: str, overrides: Mapping[str, str] | None = None, local_model: str = "llama3.1:8b"
    ) -> ModelRouter:
        table = default_routes(default_provider, local_model)
        for task, value in (overrides or {}).items():
            if task not in TASK_KINDS:
                raise ValueError(f"unknown task kind {task!r}; expected one of {TASK_KINDS}")
            table[task] = parse_choice(value)
        return cls(table)

    def pick(self, agent: Mapping[str, Any], task: str | None = None) -> tuple[ModelChoice, str, str]:
        """Return ``(choice, task, source)``; ``source`` is ``agent-route`` | ``agent`` | ``default``."""
        task = task if task in TASK_KINDS else infer_task(agent)
        routes = agent.get("model_routes") or {}
        override = routes.get(task) if isinstance(routes, Mapping) else None
        if isinstance(override, Mapping) and override.get("provider") and override.get("model"):
            return ModelChoice(provider=str(override["provider"]), model=str(override["model"])), task, "agent-route"
        model = str(agent.get("model") or "")
        provider = str(agent.get("provider") or "")
        if model and model != AUTO and provider and provider != AUTO:
            return ModelChoice(provider=provider, model=model), task, "agent"
        return self.table[task], task, "default"

    def describe(self) -> list[dict[str, str]]:
        return [
            {"task": t, "provider": self.table[t].provider, "model": self.table[t].model, "help": TASK_HELP[t]}
            for t in TASK_KINDS
        ]
