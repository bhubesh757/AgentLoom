"""Optional Langfuse tracing (self-hosted Langfuse, CONTRACTS v2 A). No-op without keys.

Uses Langfuse's public ingestion API directly (``POST {host}/api/public/ingestion``, basic auth with the
public/secret key pair), so no SDK is needed. Events are buffered in memory and sent in batches by
:meth:`LangfuseTracer.flush` (the engine flushes at the end of every run segment; the buffer also
flushes itself when it reaches ``batch_size``). Tracing is best-effort: failures are logged and dropped,
they never fail an LLM call. Prompts and completions are truncated to ``max_chars``.
"""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime
from typing import Any

import httpx

from agentloom.core.llm.base import LLMRequest, LLMResponse
from agentloom.core.settings import Settings

log = logging.getLogger("agentloom.llm.tracing")


class LangfuseTracer:
    def __init__(
        self,
        host: str | None,
        public_key: str | None,
        secret_key: str | None,
        *,
        batch_size: int = 20,
        max_chars: int = 4000,
        max_buffer: int = 1000,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.enabled = bool(host and public_key and secret_key)
        self.batch_size, self.max_chars, self.max_buffer = batch_size, max_chars, max_buffer
        self._buffer: list[dict[str, Any]] = []
        self._client: httpx.AsyncClient | None = None
        if self.enabled:
            assert host
            assert public_key
            assert secret_key
            self._client = httpx.AsyncClient(
                base_url=host.rstrip("/"),
                auth=(public_key, secret_key),
                timeout=httpx.Timeout(5.0, connect=2.0),
                transport=transport,
            )

    @classmethod
    def from_settings(cls, settings: Settings, transport: httpx.AsyncBaseTransport | None = None) -> LangfuseTracer:
        return cls(
            settings.langfuse_host,
            settings.langfuse_public_key.get_secret_value() if settings.langfuse_public_key else None,
            settings.langfuse_secret_key.get_secret_value() if settings.langfuse_secret_key else None,
            transport=transport,
        )

    def _cut(self, value: str) -> str:
        return value if len(value) <= self.max_chars else value[: self.max_chars] + "...[truncated]"

    async def generation(
        self,
        req: LLMRequest,
        resp: LLMResponse,
        *,
        trace_id: str | None = None,
        name: str = "llm",
        metadata: dict[str, Any] | None = None,
    ) -> None:
        if not self.enabled:
            return
        now = datetime.now(UTC).isoformat()
        tid = trace_id or uuid.uuid4().hex
        if len(self._buffer) >= self.max_buffer:  # never grow without bound if Langfuse is down
            self._buffer.pop(0)
        self._buffer.append(
            {
                "id": uuid.uuid4().hex,
                "timestamp": now,
                "type": "generation-create",
                "body": {
                    "id": uuid.uuid4().hex,
                    "traceId": tid,
                    "name": name,
                    "model": resp.model,
                    "input": [{"role": m.role, "content": self._cut(m.content)} for m in req.messages],
                    "output": self._cut(resp.text),
                    "usage": {"input": resp.usage.input, "output": resp.usage.output, "unit": "TOKENS"},
                    "metadata": {"provider": resp.provider, "latency_ms": resp.latency_ms, **(metadata or {})},
                    "endTime": now,
                },
            }
        )
        if len(self._buffer) >= self.batch_size:
            await self.flush()

    async def flush(self) -> int:
        """Send buffered events. Returns how many were accepted (0 when disabled or on error)."""
        if not self.enabled or not self._buffer or self._client is None:
            return 0
        batch, self._buffer = self._buffer, []
        try:
            resp = await self._client.post("/api/public/ingestion", json={"batch": batch})
            if resp.status_code >= 300 and resp.status_code != 207:
                log.warning("langfuse ingestion returned %s", resp.status_code)
                return 0
            return len(batch)
        except httpx.HTTPError:
            log.warning("langfuse ingestion failed", exc_info=True)
            return 0

    async def aclose(self) -> None:
        await self.flush()
        if self._client is not None:
            await self._client.aclose()
