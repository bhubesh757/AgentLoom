"""Engine ``mcp`` nodes: call one tool on an external MCP server over Streamable HTTP (``mcp`` SDK).

Only hosts in ``AL_MCP_ALLOWLIST`` are called (checked by the node before this runs). The result is
returned as data (structured content when the server sends it, else the text blocks) and is treated
as untrusted, like any tool result. Tests replace :func:`call_mcp_tool` with a fake.
"""

from __future__ import annotations

from typing import Any

import anyio


async def call_mcp_tool(server_url: str, tool: str, args: dict[str, Any], timeout_s: float) -> Any:
    from mcp import Client

    with anyio.fail_after(timeout_s):
        async with Client(server_url, read_timeout_seconds=timeout_s) as client:
            result = await client.call_tool(tool, args)
    if getattr(result, "is_error", False) or getattr(result, "isError", False):
        texts = [getattr(c, "text", "") for c in (result.content or [])]
        raise RuntimeError("MCP tool returned an error: " + " ".join(t for t in texts if t)[:500])
    structured = getattr(result, "structured_content", None) or getattr(result, "structuredContent", None)
    if structured is not None:
        return structured
    return [getattr(c, "text", None) or getattr(c, "type", "content") for c in (result.content or [])]
