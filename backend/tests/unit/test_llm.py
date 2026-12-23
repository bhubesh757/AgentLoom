import json

import httpx
import pytest

from agentloom.core.llm import (
    AGENTSPEC_MARKER,
    ChatMessage,
    CircuitBreaker,
    LLMError,
    LLMRegistry,
    LLMRequest,
    LLMResponse,
    LLMRetryableError,
    LLMUnavailable,
    MockProvider,
)
from agentloom.core.llm.costs import cost_usd
from agentloom.core.llm.http_providers import THINKING_MIN_MAX_TOKENS, AnthropicProvider, OpenAIProvider


def _req(provider: str = "mock", *, json_mode: bool = False, system: str = "") -> LLMRequest:
    msgs = [ChatMessage(role="system", content=system)] if system else []
    msgs.append(ChatMessage(role="user", content="summarise server logs and find errors"))
    return LLMRequest(provider=provider, model="mock-1", messages=msgs, json=json_mode)


async def test_mock_is_deterministic() -> None:
    a, b = await MockProvider().complete(_req()), await MockProvider().complete(_req())
    assert a.text == b.text == "mock reply: summarise server logs and find errors"
    assert a.usage.input > 0
    assert a.cost_usd == 0


async def test_mock_drafts_agentspec_with_catalog_tools() -> None:
    system = f"{AGENTSPEC_MARKER}\nrole: solo\n- devops-log-parse: Parse server logs\n- math-calculate: Do maths"
    resp = await MockProvider().complete(_req(json_mode=True, system=system))
    spec = json.loads(resp.text)
    assert spec["name"] == "Summarise Server Logs Agent"
    assert spec["tools"] == ["devops-log-parse"]
    assert "gr-injection" in spec["guardrails"]


class _Flaky:
    name = "flaky"

    def __init__(self, exc: Exception) -> None:
        self.exc, self.calls = exc, 0

    async def complete(self, req: LLMRequest) -> LLMResponse:
        self.calls += 1
        raise self.exc


async def test_registry_falls_back_to_mock_on_retryable_error() -> None:
    flaky = _Flaky(LLMRetryableError("boom", provider="flaky"))
    reg = LLMRegistry({"flaky": flaky, "mock": MockProvider()}, default="flaky", fallbacks=["mock"])
    resp = await reg.complete(_req("flaky"))
    assert resp.provider == "mock"
    assert resp.model == "mock-1"


async def test_registry_does_not_fail_over_on_fatal_error() -> None:
    flaky = _Flaky(LLMError("bad request", provider="flaky", status=400))
    reg = LLMRegistry({"flaky": flaky, "mock": MockProvider()}, default="flaky", fallbacks=["mock"])
    with pytest.raises(LLMError, match="bad request"):
        await reg.complete(_req("flaky"))


async def test_registry_opens_breaker_and_skips_provider() -> None:
    flaky = _Flaky(LLMRetryableError("down", provider="flaky"))
    reg = LLMRegistry(
        {"flaky": flaky, "mock": MockProvider()}, default="flaky", fallbacks=["mock"], breaker_threshold=2
    )
    for _ in range(4):
        await reg.complete(_req("flaky"))
    assert flaky.calls == 2
    assert reg.breakers["flaky"].state == "open"


async def test_registry_raises_when_everything_fails() -> None:
    flaky = _Flaky(LLMRetryableError("down", provider="flaky"))
    reg = LLMRegistry({"flaky": flaky}, default="flaky", fallbacks=[])
    with pytest.raises(LLMUnavailable):
        await reg.complete(_req("flaky"))


def test_breaker_half_opens_after_cooldown() -> None:
    now = [0.0]
    br = CircuitBreaker(failure_threshold=1, reset_after_s=10, clock=lambda: now[0])
    br.failure()
    assert not br.allow()
    now[0] = 11
    assert br.state == "half_open"
    assert br.allow()
    br.failure()  # half-open trial fails -> open again
    assert br.state == "open"
    now[0] = 30
    br.success()
    assert br.state == "closed"


async def test_openai_provider_parses_reply_and_retries_429() -> None:
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if len(calls) == 1:
            return httpx.Response(429, headers={"retry-after": "0"}, json={"error": "slow down"})
        body = json.loads(request.content)
        assert body["response_format"] == {"type": "json_object"}
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": '{"ok": true}'}}],
                "usage": {"prompt_tokens": 1000, "completion_tokens": 500},
            },
        )

    p = OpenAIProvider(api_key="sk-test", base_url="https://openai.test/v1", transport=httpx.MockTransport(handler))
    resp = await p.complete(
        LLMRequest(provider="openai", model="gpt-4o-mini", messages=[ChatMessage(role="user", content="hi")], json=True)
    )
    assert resp.text == '{"ok": true}'
    assert calls[1].headers["authorization"] == "Bearer sk-test"
    assert resp.cost_usd == pytest.approx(cost_usd("gpt-4o-mini", 1000, 500))
    await p.aclose()


async def test_anthropic_provider_moves_system_prompt() -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(json.loads(request.content))
        seen["key"] = request.headers["x-api-key"]
        return httpx.Response(
            200, json={"content": [{"type": "text", "text": "hello"}], "usage": {"input_tokens": 3, "output_tokens": 1}}
        )

    p = AnthropicProvider(api_key="test-key", base_url="https://anthropic.test", transport=httpx.MockTransport(handler))
    req = LLMRequest(
        provider="anthropic",
        model="claude-haiku-4-5",
        messages=[ChatMessage(role="system", content="be brief"), ChatMessage(role="user", content="hi")],
    )
    resp = await p.complete(req)
    assert resp.text == "hello"
    assert seen["system"] == "be brief"
    assert seen["messages"] == [{"role": "user", "content": "hi"}]
    assert seen["key"] == "test-key"
    await p.aclose()


@pytest.mark.parametrize(
    ("model", "sends_temperature"),
    [
        ("claude-opus-5-6", False),
        ("claude-sonnet-5-6", False),
        ("claude-haiku-5-5", False),
        ("claude-fable-5-2", False),
        ("claude-opus-4-8", False),
        ("claude-opus-5", False),
        ("claude-haiku-4-5", True),
        ("claude-sonnet-4-6", True),
    ],
)
async def test_anthropic_provider_omits_sampling_for_thinking_models(model: str, sends_temperature: bool) -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(json.loads(request.content))
        return httpx.Response(
            200, json={"content": [{"type": "text", "text": "ok"}], "usage": {"input_tokens": 1, "output_tokens": 1}}
        )

    p = AnthropicProvider(api_key="k", base_url="https://anthropic.test", transport=httpx.MockTransport(handler))
    msgs = [ChatMessage(role="user", content="hi")]
    req = LLMRequest(provider="anthropic", model=model, messages=msgs, max_tokens=300)
    await p.complete(req)
    assert ("temperature" in seen) is sends_temperature
    assert seen["max_tokens"] == (300 if sends_temperature else THINKING_MIN_MAX_TOKENS)
    await p.aclose()


async def test_http_provider_without_key_fails_over_to_mock() -> None:
    reg = LLMRegistry(
        {"openai": OpenAIProvider(api_key=None, base_url="https://x.test"), "mock": MockProvider()},
        default="openai",
        fallbacks=["mock"],
    )
    resp = await reg.complete(_req("openai"))
    assert resp.provider == "mock"
    assert reg.breakers["openai"].failures == 0  # config errors do not trip the breaker
    await reg.aclose()


def test_cost_table_handles_dated_snapshots() -> None:
    assert cost_usd("gpt-4o-2024-08-06", 1_000_000, 0) == pytest.approx(2.5)
    assert cost_usd("unknown-model", 10, 10) == 0
