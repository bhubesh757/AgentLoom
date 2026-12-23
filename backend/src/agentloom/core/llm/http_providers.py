"""OpenAI, OpenAI-compatible (vLLM / Ollama) and Anthropic providers over raw httpx (no SDKs).

Retry rules (CONTRACTS v2 C): 429 waits ``Retry-After`` (capped at 30 s) and retries up to ``retries``
times; 5xx / 408 / transport errors retry ONCE, then the registry fails over; 400/401/403/404 and safety
refusals (``LLMRefusal``) are never retried. Bounded timeouts, typed errors."""

from __future__ import annotations

import asyncio
import random
import re
import time
from typing import Any

import httpx

from agentloom.core.llm.base import (
    LLMConfigError,
    LLMError,
    LLMRefusal,
    LLMRequest,
    LLMResponse,
    LLMRetryableError,
    Usage,
)
from agentloom.core.llm.costs import cost_usd

_RETRY_STATUS = {408, 409, 429, 500, 502, 503, 504, 529}
_SERVER_RETRIES = 1  # 5xx / transport: retry once, then fail over


class _HTTPProvider:
    name = "http"
    requires_key = True

    def __init__(
        self,
        *,
        api_key: str | None,
        base_url: str,
        timeout_s: float = 60.0,
        retries: int = 2,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.api_key, self.retries = api_key, retries
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"), timeout=httpx.Timeout(timeout_s, connect=5.0), transport=transport
        )

    def _headers(self) -> dict[str, str]:  # pragma: no cover - overridden
        raise NotImplementedError

    async def aclose(self) -> None:
        await self._client.aclose()

    async def _post(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        if self.requires_key and not self.api_key:
            raise LLMConfigError(f"{self.name} API key is not configured", provider=self.name)
        attempt = 0
        server_failures = 0
        while True:
            delay = min(8.0, 0.5 * 2**attempt) * (0.5 + random.random())  # noqa: S311
            try:
                resp = await self._client.post(path, json=body, headers=self._headers())
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                err: LLMError = LLMRetryableError(f"{self.name} transport error: {exc!r}", provider=self.name)
                server_failures += 1
            else:
                if resp.status_code == 200:
                    data: dict[str, Any] = resp.json()
                    return data
                msg = f"{self.name} HTTP {resp.status_code}: {resp.text[:300]}"
                if resp.status_code in _RETRY_STATUS:
                    err = LLMRetryableError(msg, provider=self.name, status=resp.status_code)
                    ra = resp.headers.get("retry-after")
                    if resp.status_code == 429 and ra and ra.isdigit():
                        delay = min(30.0, float(ra))
                    if resp.status_code != 429:
                        server_failures += 1
                else:
                    raise LLMError(msg, provider=self.name, status=resp.status_code)
            if attempt >= self.retries or server_failures > _SERVER_RETRIES:
                raise err
            attempt += 1
            await asyncio.sleep(delay)


class OpenAIProvider(_HTTPProvider):
    """Chat Completions API (also works for OpenAI-compatible gateways via ``base_url``)."""

    name = "openai"

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}"}

    async def complete(self, req: LLMRequest) -> LLMResponse:
        start = time.perf_counter()
        body: dict[str, Any] = {
            "model": req.model,
            "messages": [m.model_dump(exclude_none=True) for m in req.messages],
            "temperature": req.temperature,
            "max_tokens": req.max_tokens,
        }
        if req.json_mode:
            body["response_format"] = {"type": "json_object"}
        data = await self._post("/chat/completions", body)
        choice = (data.get("choices") or [{}])[0]
        if choice.get("finish_reason") == "content_filter":
            raise LLMRefusal(f"{self.name} refused the request (content filter)", provider=self.name)
        text = choice.get("message", {}).get("content") or ""
        u = data.get("usage") or {}
        usage = Usage(input=int(u.get("prompt_tokens", 0)), output=int(u.get("completion_tokens", 0)))
        return LLMResponse(
            text=text,
            usage=usage,
            latency_ms=int((time.perf_counter() - start) * 1000),
            provider=self.name,
            model=req.model,
            cost_usd=cost_usd(req.model, usage.input, usage.output),
        )


class OpenAICompatibleProvider(OpenAIProvider):
    """Any OpenAI-compatible ``/v1/chat/completions`` server: vLLM, Ollama, TGI, LiteLLM (CONTRACTS v2 C).

    ``AL_LLM_BASE_URL`` (e.g. ``http://ollama:11434/v1``), ``AL_LLM_MODEL``, optional ``AL_LLM_API_KEY``.
    Self-hosted open-weight models cost 0 in the price table unless listed.
    """

    name = "openai_compatible"
    requires_key = False

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}


# Claude models that reject sampling parameters (temperature/top_p/top_k -> 400) and always think:
# Opus 4.7/4.8, and every 5.x model (Opus, Sonnet, Haiku, Fable, Mythos).
_THINKING_ONLY = re.compile(r"^claude-(?:opus-4-[78]|(?:opus|sonnet|haiku|fable|mythos)-5)(?:\b|-)")
# Thinking tokens count against max_tokens, so a small cap can leave no room for the answer.
THINKING_MIN_MAX_TOKENS = 4096


def thinking_only(model: str) -> bool:
    return bool(_THINKING_ONLY.match(model))


class AnthropicProvider(_HTTPProvider):
    """Messages API. System messages are joined into the top-level ``system`` field."""

    name = "anthropic"
    api_version = "2023-06-01"

    def _headers(self) -> dict[str, str]:
        return {"x-api-key": self.api_key or "", "anthropic-version": self.api_version}

    async def complete(self, req: LLMRequest) -> LLMResponse:
        start = time.perf_counter()
        system = req.system
        if req.json_mode:
            system = (system + "\n" if system else "") + "Reply with one JSON object only, no prose."
        msgs = [
            {"role": "assistant" if m.role == "assistant" else "user", "content": m.content}
            for m in req.messages
            if m.role != "system"
        ]
        body: dict[str, Any] = {"model": req.model, "messages": msgs, "max_tokens": req.max_tokens}
        if thinking_only(req.model):
            body["max_tokens"] = max(req.max_tokens, THINKING_MIN_MAX_TOKENS)
        else:
            body["temperature"] = min(req.temperature, 1.0)
        if system:
            body["system"] = system
        data = await self._post("/v1/messages", body)
        if data.get("stop_reason") == "refusal":
            raise LLMRefusal(f"{self.name} refused the request", provider=self.name)
        text = "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
        u = data.get("usage") or {}
        usage = Usage(input=int(u.get("input_tokens", 0)), output=int(u.get("output_tokens", 0)))
        return LLMResponse(
            text=text,
            usage=usage,
            latency_ms=int((time.perf_counter() - start) * 1000),
            provider=self.name,
            model=req.model,
            cost_usd=cost_usd(req.model, usage.input, usage.output),
        )
