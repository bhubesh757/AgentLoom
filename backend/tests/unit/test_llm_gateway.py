"""LLM gateway v2 (CONTRACTS v2 C): openai_compatible, retry rules, refusals, ProviderUnavailable, Langfuse."""

from __future__ import annotations

import json

import httpx
import pytest
import respx

from agentloom.core.llm import (
    ChatMessage,
    LangfuseTracer,
    LLMError,
    LLMRefusal,
    LLMRegistry,
    LLMRequest,
    MockProvider,
    ProviderUnavailable,
)
from agentloom.core.llm.http_providers import OpenAICompatibleProvider
from agentloom.core.llm.mock import instance_of, route

BASE = "http://ollama.test/v1"


def _req(**kw: object) -> LLMRequest:
    return LLMRequest(messages=[ChatMessage(role="user", content="hi")], **kw)  # type: ignore[arg-type]


def _ok(text: str = "hello") -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "choices": [{"message": {"content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 1},
        },
    )


@respx.mock
async def test_openai_compatible_needs_no_key() -> None:
    route_ = respx.post(f"{BASE}/chat/completions").mock(return_value=_ok("from llama"))
    p = OpenAICompatibleProvider(api_key=None, base_url=BASE)
    resp = await p.complete(_req(provider="openai_compatible", model="llama3.1:8b"))
    assert resp.text == "from llama"
    assert resp.provider == "openai_compatible"
    assert resp.usage.input == 3
    assert "authorization" not in route_.calls[0].request.headers
    assert json.loads(route_.calls[0].request.content)["model"] == "llama3.1:8b"


@respx.mock
async def test_5xx_retried_once_429_waits_400_never() -> None:
    p = OpenAICompatibleProvider(api_key=None, base_url=BASE, retries=3)
    r5 = respx.post(f"{BASE}/chat/completions").mock(return_value=httpx.Response(503, text="down"))
    with pytest.raises(LLMError) as e:
        await p.complete(_req())
    assert e.value.retryable
    assert r5.call_count == 2
    respx.reset()
    r429 = respx.post(f"{BASE}/chat/completions").mock(
        side_effect=[
            httpx.Response(429, headers={"retry-after": "0"}),
            httpx.Response(429, headers={"retry-after": "0"}),
            _ok(),
        ]
    )
    assert (await p.complete(_req())).text == "hello"
    assert r429.call_count == 3
    respx.reset()
    r400 = respx.post(f"{BASE}/chat/completions").mock(return_value=httpx.Response(400, text="bad"))
    with pytest.raises(LLMError) as e2:
        await p.complete(_req())
    assert not e2.value.retryable
    assert r400.call_count == 1


@respx.mock
async def test_refusal_is_never_retried_or_failed_over() -> None:
    respx.post(f"{BASE}/chat/completions").mock(
        return_value=httpx.Response(
            200, json={"choices": [{"message": {"content": ""}, "finish_reason": "content_filter"}]}
        )
    )
    reg = LLMRegistry(
        {"openai_compatible": OpenAICompatibleProvider(api_key=None, base_url=BASE), "mock": MockProvider()},
        default="openai_compatible",
        fallbacks=["mock"],
    )
    with pytest.raises(LLMRefusal):
        await reg.complete(_req(provider="openai_compatible"))


@respx.mock
async def test_all_down_raises_provider_unavailable_and_aliases() -> None:
    respx.post(f"{BASE}/chat/completions").mock(return_value=httpx.Response(502))
    reg = LLMRegistry(
        {"openai_compatible": OpenAICompatibleProvider(api_key=None, base_url=BASE, retries=0)},
        default="openai_compatible",
        fallbacks=[],
        default_models={"openai_compatible": "qwen2.5:7b"},
    )
    with pytest.raises(ProviderUnavailable):
        await reg.complete(_req(provider="ollama", model="llama3.1:8b"))  # front-end id -> openai_compatible
    sent = json.loads(respx.calls.last.request.content)
    assert sent["model"] == "llama3.1:8b"  # the agent's model is kept for an alias
    assert reg.resolve("gemini") == "openai_compatible"  # unknown -> default provider


@respx.mock
async def test_langfuse_tracer_batches_and_is_noop_without_keys() -> None:
    ingest = respx.post("http://langfuse.test/api/public/ingestion").mock(return_value=httpx.Response(207, json={}))
    off = LangfuseTracer(None, None, None)
    reg_off = LLMRegistry({"mock": MockProvider()}, tracer=off)
    await reg_off.complete(_req())
    assert await off.flush() == 0
    on = LangfuseTracer("http://langfuse.test", "pk-test", "sk-test", batch_size=2)
    reg = LLMRegistry({"mock": MockProvider()}, tracer=on)
    await reg.complete(_req(), trace_id="run-1", name="agent:x")
    assert ingest.call_count == 0
    await reg.complete(_req(), trace_id="run-1", name="agent:x")
    assert ingest.call_count == 1
    batch = json.loads(ingest.calls[0].request.content)["batch"]
    assert [b["type"] for b in batch] == ["generation-create"] * 2
    assert batch[0]["body"]["traceId"] == "run-1"
    assert batch[0]["body"]["usage"]["unit"] == "TOKENS"
    assert ingest.calls[0].request.headers["authorization"].startswith("Basic ")
    await on.aclose()


def test_mock_supervisor_route_and_schema_instances() -> None:
    sys = "x\n[supervisor-route]\nCandidates: Triage, Diagnosis\nAlready asked: Triage\n"
    assert route(sys)["next"] == "Diagnosis"
    assert route(sys.replace("Already asked: Triage", "Already asked: Triage, Diagnosis"))["next"] == "FINISH"
    schema = {
        "type": "object",
        "properties": {
            "cause": {"type": "string"},
            "confidence": {"type": "number", "minimum": 0, "maximum": 1},
            "evidence": {"type": "array", "items": {"type": "string"}},
            "sev": {"enum": ["P1", "P2"]},
        },
    }
    assert instance_of(schema) == {"cause": "mock", "confidence": 0.0, "evidence": ["mock"], "sev": "P1"}
