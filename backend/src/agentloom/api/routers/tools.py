"""Tool catalog proxied from toolgate, cached in-process for ``AL_TOOLS_CACHE_TTL_S`` (60 s)."""

from __future__ import annotations

import asyncio
import time

from fastapi import APIRouter, Request

from agentloom.api.deps import AppSettings, Reader, ToolgateDep
from agentloom.core.errors import ServiceUnavailable
from agentloom.core.schemas import ToolOut
from agentloom.core.toolgate_client import ToolgateClient, ToolgateUnavailable, ToolInfo

router = APIRouter(prefix="/v1/tools", tags=["tools"])


class ToolCatalogCache:
    """Shared by the tools endpoint and agent generation. Serves stale data if toolgate is down."""

    def __init__(self, ttl_s: float) -> None:
        self.ttl_s = ttl_s
        self._items: list[ToolInfo] | None = None
        self._at = 0.0
        self._lock = asyncio.Lock()

    async def get(self, client: ToolgateClient) -> list[ToolInfo]:
        if self._items is not None and time.monotonic() - self._at < self.ttl_s:
            return self._items
        async with self._lock:
            if self._items is not None and time.monotonic() - self._at < self.ttl_s:
                return self._items
            try:
                self._items, self._at = await client.list_tools(), time.monotonic()
            except ToolgateUnavailable:
                if self._items is None:
                    raise
        return self._items


@router.get("", response_model=list[ToolOut], summary="Tool catalog (from toolgate)")
async def list_tools(request: Request, _: Reader, toolgate: ToolgateDep, settings: AppSettings) -> list[ToolOut]:
    cache: ToolCatalogCache = request.app.state.tool_cache
    try:
        items = await cache.get(toolgate)
    except ToolgateUnavailable as exc:
        raise ServiceUnavailable("The tool catalog is unavailable right now.", headers={"Retry-After": "5"}) from exc
    return [ToolOut.model_validate(t.model_dump()) for t in items]
