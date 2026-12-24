"""Provider registry with a fallback chain and a per-provider circuit breaker.

    registry = LLMRegistry.from_settings(settings)
    resp = await registry.complete(LLMRequest(provider="openai", model="gpt-4o-mini", messages=[...]))

Order tried: the requested provider, then ``AL_LLM_FALLBACK_PROVIDERS`` (default ``mock``). When
failing over to another provider, its default model is used. A provider whose breaker is open
(``failure_threshold`` consecutive retryable failures, ``reset_after_s`` cool-down, then one
half-open trial) is skipped. Non-retryable errors (bad request, auth) are raised immediately
without failover, because another provider would not fix the request. Metrics
``al_llm_tokens_total`` / ``al_llm_cost_usd_total`` / ``al_llm_errors_total`` are recorded here.
"""

from __future__ import annotations

import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from agentloom.core.llm.base import (
    LLMConfigError,
    LLMError,
    LLMProvider,
    LLMRequest,
    LLMResponse,
    ProviderUnavailable,
)
from agentloom.core.llm.http_providers import AnthropicProvider, OpenAICompatibleProvider, OpenAIProvider
from agentloom.core.llm.mock import MockProvider
from agentloom.core.llm.routing import ModelChoice, ModelRouter
from agentloom.core.llm.tracing import LangfuseTracer
from agentloom.core.settings import Settings
from agentloom.core.telemetry import LLM_COST, LLM_ERRORS, LLM_REQUESTS, LLM_TOKENS

DEFAULT_MODELS = {"mock": "mock-1", "openai": "gpt-4o-mini", "anthropic": "claude-haiku-4-5"}
# Front-end provider ids that are served by the OpenAI-compatible gateway (self-hosted open-weight models).
PROVIDER_ALIASES = {"ollama": "openai_compatible", "vllm": "openai_compatible"}


@dataclass
class CircuitBreaker:
    failure_threshold: int = 5
    reset_after_s: float = 30.0
    failures: int = 0
    opened_at: float | None = None
    clock: object = field(default=time.monotonic, repr=False)

    def _now(self) -> float:
        return self.clock()  # type: ignore[operator, no-any-return]

    @property
    def state(self) -> str:
        if self.opened_at is None:
            return "closed"
        return "half_open" if self._now() - self.opened_at >= self.reset_after_s else "open"

    def allow(self) -> bool:
        return self.state != "open"

    def success(self) -> None:
        self.failures, self.opened_at = 0, None

    def failure(self) -> None:
        self.failures += 1
        if self.state == "half_open" or self.failures >= self.failure_threshold:
            self.opened_at = self._now()


class LLMRegistry:
    def __init__(
        self,
        providers: dict[str, LLMProvider],
        *,
        default: str = "mock",
        fallbacks: list[str] | None = None,
        breaker_threshold: int = 5,
        breaker_reset_s: float = 30.0,
        default_models: dict[str, str] | None = None,
        tracer: LangfuseTracer | None = None,
        router: ModelRouter | None = None,
    ) -> None:
        self.providers = providers
        self.default = default
        self.fallbacks = fallbacks if fallbacks is not None else ["mock"]
        self.breakers = {n: CircuitBreaker(breaker_threshold, breaker_reset_s) for n in providers}
        self.default_models = {**DEFAULT_MODELS, **(default_models or {})}
        self.tracer = tracer or LangfuseTracer(None, None, None)
        self.router = router or ModelRouter.from_config(default)

    @classmethod
    def from_settings(cls, settings: Settings) -> LLMRegistry:
        providers: dict[str, LLMProvider] = {"mock": MockProvider()}
        providers["openai"] = OpenAIProvider(
            api_key=settings.openai_api_key.get_secret_value() if settings.openai_api_key else None,
            base_url=settings.openai_base_url,
            timeout_s=settings.llm_timeout_s,
        )
        providers["anthropic"] = AnthropicProvider(
            api_key=settings.anthropic_api_key.get_secret_value() if settings.anthropic_api_key else None,
            base_url=settings.anthropic_base_url,
            timeout_s=settings.llm_timeout_s,
        )
        providers["openai_compatible"] = OpenAICompatibleProvider(
            api_key=settings.llm_api_key.get_secret_value() if settings.llm_api_key else None,
            base_url=settings.llm_base_url,
            timeout_s=settings.llm_timeout_s,
        )
        return cls(
            providers,
            default=settings.llm_default_provider,
            fallbacks=settings.llm_fallback_providers,
            default_models={"openai_compatible": settings.llm_model},
            tracer=LangfuseTracer.from_settings(settings),
            router=ModelRouter.from_config(settings.llm_default_provider, settings.llm_routes, settings.llm_model),
        )

    def resolve(self, provider: str | None) -> str:
        """Map a front-end provider id to a registered provider (unknown -> the default)."""
        name = PROVIDER_ALIASES.get(provider or "", provider or "")
        return name if name in self.providers else self.default

    def available(self, provider: str) -> bool:
        return PROVIDER_ALIASES.get(provider, provider) in self.providers

    def route(self, agent: Mapping[str, Any], task: str | None = None) -> tuple[ModelChoice, str, str]:
        """Pick provider/model for one call of ``agent`` (see core/llm/routing.py).

        A choice naming a provider this deployment has no key for falls back to the tenant table, then to
        the default provider's model, so a cloud model name is never sent to a local gateway.
        """
        choice, task, source = self.router.pick(agent, task)
        if self.available(choice.provider):
            return choice, task, source
        table = self.router.table[task]
        if self.available(table.provider):
            return table, task, "fallback"
        last = ModelChoice(provider=self.default, model=self.default_models.get(self.default, "mock-1"))
        return last, task, "fallback"

    def health(self) -> list[dict[str, object]]:
        """Provider list with breaker state, for the models API and the ops page."""
        return [
            {
                "provider": n,
                "defaultModel": self.default_models.get(n, ""),
                "breaker": self.breakers[n].state,
                "failures": self.breakers[n].failures,
                "isDefault": n == self.default,
                "isFallback": n in self.fallbacks,
            }
            for n in self.providers
        ]

    def chain(self, requested: str | None) -> list[str]:
        order = [requested or self.default, *self.fallbacks]
        seen: list[str] = []
        for p in order:
            if p in self.providers and p not in seen:
                seen.append(p)
        return seen

    async def complete(
        self, req: LLMRequest, *, trace_id: str | None = None, name: str = "llm", metadata: dict[str, str] | None = None
    ) -> LLMResponse:
        """Complete with failover. Raises ``ProviderUnavailable`` when every provider failed or is open."""
        errors: list[str] = []
        requested = self.resolve(req.provider)
        if requested != req.provider:
            req = req.model_copy(
                update={
                    "provider": requested,
                    "model": req.model
                    if req.provider in PROVIDER_ALIASES
                    else self.default_models.get(requested, req.model),
                }
            )
        for name in self.chain(requested):
            breaker = self.breakers[name]
            if not breaker.allow():
                errors.append(f"{name}: circuit open")
                continue
            attempt = (
                req
                if name == requested
                else req.model_copy(update={"provider": name, "model": self.default_models.get(name, req.model)})
            )
            try:
                resp = await self.providers[name].complete(attempt)
            except LLMConfigError as exc:
                errors.append(str(exc))
                LLM_ERRORS.labels(name, "config").inc()
                continue
            except LLMError as exc:
                LLM_REQUESTS.labels(name, "error").inc()
                LLM_ERRORS.labels(name, "retryable" if exc.retryable else "fatal").inc()
                if not exc.retryable:
                    raise
                breaker.failure()
                errors.append(str(exc))
                continue
            breaker.success()
            LLM_REQUESTS.labels(name, "ok").inc()
            LLM_TOKENS.labels(name, "input").inc(resp.usage.input)
            LLM_TOKENS.labels(name, "output").inc(resp.usage.output)
            LLM_COST.labels(name).inc(resp.cost_usd)
            await self.tracer.generation(attempt, resp, trace_id=trace_id, name=name, metadata=metadata)
            return resp
        raise ProviderUnavailable("; ".join(errors) or "no LLM provider available", provider=requested)

    async def aclose(self) -> None:
        await self.tracer.aclose()
        for p in self.providers.values():
            close = getattr(p, "aclose", None)
            if close is not None:
                await close()
