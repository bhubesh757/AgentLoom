"""Engine ``mcp`` nodes: call one tool on an external MCP server over Streamable HTTP (``mcp`` SDK).

Only hosts in ``AL_MCP_ALLOWLIST`` are called (checked by the node before this runs). The result is
returned as data (structured content when the server sends it, else the text blocks) and is treated
as untrusted, like any tool result. Tests replace :func:`call_mcp_tool` with a fake.

A tenant's registered server (``mcp_servers``) may carry a bearer token. The token is never stored:
the row names an environment variable (``AL_MCP_TOKEN_*``) mounted on the worker, read by
:func:`token_from_env` at call time.
"""

from __future__ import annotations

import os
import re
from typing import Any
from urllib.parse import urlparse

import anyio

AUTH_ENV_PATTERN = r"^AL_MCP_TOKEN_[A-Z0-9_]{1,80}$"
_AUTH_ENV_RE = re.compile(AUTH_ENV_PATTERN)


def token_from_env(auth_env: str | None) -> str | None:
    """The bearer token named by ``auth_env``. Only ``AL_MCP_TOKEN_*`` names are read, so a server row
    can never point the worker at another secret (``AL_JWT_SECRET``, database URLs)."""
    if not auth_env:
        return None
    if not _AUTH_ENV_RE.match(auth_env):
        raise ValueError(f"auth_env must match {AUTH_ENV_PATTERN}")
    return os.environ.get(auth_env) or None


def insecure_http_allowed(server_url: str) -> bool:
    """Whether a token may go to this server over plain ``http://``: only hosts named in
    ``AL_MCP_INSECURE_HOSTS`` (comma list, default none), meant for a private container network."""
    allowed = {h.strip().lower() for h in os.environ.get("AL_MCP_INSECURE_HOSTS", "").split(",") if h.strip()}
    return (urlparse(server_url).hostname or "").lower() in allowed


def _client(server_url: str, timeout_s: float, token: str | None) -> Any:
    from mcp import Client

    if token:
        from mcp.client.oauth import BearerAuth

        auth = BearerAuth(token, allow_insecure_http=insecure_http_allowed(server_url))
        return Client(server_url, read_timeout_seconds=timeout_s, auth=auth)
    return Client(server_url, read_timeout_seconds=timeout_s)


async def call_mcp_tool(
    server_url: str, tool: str, args: dict[str, Any], timeout_s: float, *, token: str | None = None
) -> Any:
    with anyio.fail_after(timeout_s):
        async with _client(server_url, timeout_s, token) as client:
            result = await client.call_tool(tool, args)
    if getattr(result, "is_error", False) or getattr(result, "isError", False):
        texts = [getattr(c, "text", "") for c in (result.content or [])]
        raise RuntimeError("MCP tool returned an error: " + " ".join(t for t in texts if t)[:500])
    structured = getattr(result, "structured_content", None) or getattr(result, "structuredContent", None)
    if structured is not None:
        return structured
    return [getattr(c, "text", None) or getattr(c, "type", "content") for c in (result.content or [])]


async def list_mcp_tools(server_url: str, timeout_s: float, *, token: str | None = None) -> list[dict[str, Any]]:
    """``tools/list`` (all pages) as ``[{name, description, inputSchema}]`` for the server's health check."""
    out: list[dict[str, Any]] = []
    with anyio.fail_after(timeout_s):
        async with _client(server_url, timeout_s, token) as client:
            cursor: str | None = None
            for _ in range(20):
                page = await client.list_tools(cursor=cursor)
                for t in page.tools:
                    schema = getattr(t, "input_schema", None) or getattr(t, "inputSchema", None) or {}
                    out.append({"name": t.name, "description": (t.description or "")[:500], "inputSchema": schema})
                cursor = getattr(page, "next_cursor", None) or getattr(page, "nextCursor", None)
                if not cursor:
                    break
    return out
