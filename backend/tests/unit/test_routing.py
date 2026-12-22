"""Model routing per task (core/llm/routing.py) and the registry's availability fallback."""

from __future__ import annotations

import pytest

from agentloom.core.llm import LLMRegistry, MockProvider
from agentloom.core.llm.routing import TASK_KINDS, ModelRouter, default_routes, infer_task, parse_choice
from agentloom.core.settings import Settings
from agentloom.engine.mcp_client import token_from_env


def test_parse_choice_keeps_colons_in_model() -> None:
    c = parse_choice(" openai_compatible:llama3.1:8b ")
    assert (c.provider, c.model) == ("openai_compatible", "llama3.1:8b")
    for bad in ("anthropic", ":m", "p:", ""):
        with pytest.raises(ValueError, match="provider:model"):
            parse_choice(bad)


def test_default_routes_tiers() -> None:
    t = default_routes("anthropic")
    assert set(t) == set(TASK_KINDS)
    assert t["route"].model == "claude-haiku-5-5"
    assert t["plan"].model == "claude-opus-5-6"
    assert t["code"].model == "claude-sonnet-5-6"
    local = default_routes("ollama", "qwen2.5:14b")
    assert {c.model for c in local.values()} == {"qwen2.5:14b"}
    assert {c.model for c in default_routes("mock").values()} == {"mock-1"}


@pytest.mark.parametrize(
    ("agent", "task"),
    [
        ({"task_kind": "extract", "name": "SQL coder"}, "extract"),  # declared wins over keywords
        ({"role": "super", "name": "Lead"}, "plan"),
        ({"name": "SQL helper"}, "code"),
        ({"name": "Ticket triage"}, "classify"),
        ({"name": "x", "description": "Writes the weekly report"}, "summarize"),
        ({"name": "x", "tags": ["json"]}, "extract"),
        ({"name": "Root cause investigator"}, "plan"),
        ({"name": "Friendly helper"}, "chat"),
        ({"task_kind": "bogus", "name": "Helper"}, "chat"),
    ],
)
def test_infer_task(agent: dict[str, object], task: str) -> None:
    assert infer_task(agent) == task


def test_pick_order() -> None:
    r = ModelRouter.from_config("anthropic", {"route": "openai:gpt-4.1-mini"})
    auto = {"name": "Lead", "role": "super", "provider": "auto", "model": "auto"}
    assert r.pick(auto) == (r.table["plan"], "plan", "default")
    choice, task, src = r.pick(auto, "route")
    assert (choice.label(), task, src) == ("openai:gpt-4.1-mini", "route", "default")

    fixed = {**auto, "provider": "anthropic", "model": "claude-sonnet-5-6"}
    assert r.pick(fixed, "route")[0].model == "claude-sonnet-5-6"
    assert r.pick(fixed, "route")[2] == "agent"

    routed = {**fixed, "model_routes": {"route": {"provider": "mock", "model": "mock-1"}}}
    choice, _, src = r.pick(routed, "route")
    assert (choice.label(), src) == ("mock:mock-1", "agent-route")
    assert r.pick(routed, "summarize")[2] == "agent"  # override is per task
    assert r.pick(auto, "nonsense")[1] == "plan"  # unknown task -> inferred


def test_from_config_rejects_unknown_task() -> None:
    with pytest.raises(ValueError, match="unknown task kind"):
        ModelRouter.from_config("mock", {"poetry": "mock:mock-1"})
    with pytest.raises(ValueError, match="misses tasks"):
        ModelRouter({})
    assert [d["task"] for d in ModelRouter.from_config("mock").describe()] == list(TASK_KINDS)


def test_registry_route_falls_back_when_provider_missing() -> None:
    reg = LLMRegistry(
        {"mock": MockProvider()},
        default="mock",
        fallbacks=[],
        router=ModelRouter.from_config("mock", {"plan": "anthropic:claude-opus-5-6"}),
    )
    agent = {"name": "x", "provider": "auto", "model": "auto"}
    choice, task, src = reg.route(agent, "plan")  # anthropic has no key here: never send its model to mock
    assert (choice.label(), task, src) == ("mock:mock-1", "plan", "fallback")
    choice, _, src = reg.route({"name": "x", "provider": "openai", "model": "gpt-4.1"}, "chat")
    assert (choice.label(), src) == ("mock:mock-1", "fallback")
    assert reg.route(agent, "chat")[2] == "default"
    health = reg.health()
    assert health[0]["provider"] == "mock"
    assert health[0]["isDefault"] is True
    assert health[0]["breaker"] == "closed"


def test_registry_route_accepts_aliases() -> None:
    reg = LLMRegistry({"openai_compatible": MockProvider()}, default="openai_compatible", fallbacks=[])
    choice, _, src = reg.route({"provider": "ollama", "model": "qwen2.5:7b"})
    assert (choice.label(), src) == ("ollama:qwen2.5:7b", "agent")


def test_settings_parse_llm_routes() -> None:
    s = Settings(llm_routes="plan=anthropic:claude-opus-5-6, route=openai:gpt-4.1-mini ,junk")
    assert s.llm_routes == {"plan": "anthropic:claude-opus-5-6", "route": "openai:gpt-4.1-mini"}
    reg = LLMRegistry.from_settings(s)
    assert reg.router.table["route"].label() == "openai:gpt-4.1-mini"


def test_token_from_env_only_reads_mcp_tokens(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AL_MCP_TOKEN_GITHUB", "t0k")
    monkeypatch.setenv("AL_JWT_SECRET", "secret")
    assert token_from_env("AL_MCP_TOKEN_GITHUB") == "t0k"
    assert token_from_env(None) is None
    assert token_from_env("AL_MCP_TOKEN_MISSING") is None
    with pytest.raises(ValueError, match="AL_MCP_TOKEN_"):
        token_from_env("AL_JWT_SECRET")
