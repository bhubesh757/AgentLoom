"""LLM request/response types (mirror the front-end ``LLMRequest`` / ``LLMResponse``) and errors."""

from __future__ import annotations

from typing import Literal, Protocol, runtime_checkable

from pydantic import BaseModel, Field


class ChatMessage(BaseModel):
    role: Literal["system", "user", "assistant", "tool"]
    content: str
    name: str | None = None


class Usage(BaseModel):
    input: int = 0
    output: int = 0


class LLMRequest(BaseModel):
    provider: str = "mock"
    model: str = "mock-1"
    messages: list[ChatMessage]
    temperature: float = Field(default=0.2, ge=0, le=2)
    max_tokens: int = Field(default=1024, ge=1, le=32_000)
    json_mode: bool = Field(default=False, alias="json")

    model_config = {"populate_by_name": True}

    @property
    def system(self) -> str:
        return "\n".join(m.content for m in self.messages if m.role == "system")


class LLMResponse(BaseModel):
    text: str
    usage: Usage = Field(default_factory=Usage)
    latency_ms: int = 0
    provider: str
    model: str
    cost_usd: float = 0.0


class LLMError(Exception):
    """Base provider error. ``retryable`` errors may be retried / failed over."""

    retryable = False

    def __init__(self, message: str, *, provider: str = "?", status: int | None = None) -> None:
        super().__init__(message)
        self.provider, self.status = provider, status


class LLMRetryableError(LLMError):
    retryable = True


class LLMConfigError(LLMError):
    """Provider not configured (missing key) - fail over without counting against the breaker."""


class LLMUnavailable(LLMError):
    """Every provider in the chain failed or is open-circuited."""


class ProviderUnavailable(LLMUnavailable):
    """Raised by the registry when every provider is down (CONTRACTS v2 C).

    The engine maps it to run status ``waiting_provider`` and re-queues the run with backoff.
    """


class LLMRefusal(LLMError):
    """The provider refused for safety reasons (content filter). Never retried, never failed over."""


@runtime_checkable
class LLMProvider(Protocol):
    name: str

    async def complete(self, req: LLMRequest) -> LLMResponse: ...
