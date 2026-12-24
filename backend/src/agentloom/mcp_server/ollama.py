"""Ollama as an MCP server: ``uvicorn agentloom.mcp_server.ollama:app --port 8082``.

Lets AgentLoom ``mcp`` flow nodes (and any other MCP client) use the models of a self-hosted Ollama.
Streamable HTTP at ``/mcp`` (stateless, JSON responses) plus ``/healthz``. Tools: ``ask_model``,
``list_models``, ``embed_text``. It can use models but never pull, change or delete them.

Environment: ``OLLAMA_URL``, ``OLLAMA_MODEL``, ``OLLAMA_EMBED_MODEL``, ``OLLAMA_TIMEOUT_S`` and
``OLLAMA_MCP_TOKEN`` (required, 32+ characters: clients send it as ``Authorization: Bearer``).
"""

from __future__ import annotations

import asyncio
import hmac
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Annotated, Any

import httpx
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import Field
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp, Receive, Scope, Send

from agentloom import __version__

MIN_TOKEN_CHARS = 32
Text = Annotated[str, Field(min_length=1, max_length=20_000)]


@dataclass(frozen=True)
class OllamaConfig:
    token: str
    url: str = "http://localhost:11434"
    model: str = "llama3.2:1b"
    embed_model: str = "nomic-embed-text"
    timeout_s: float = 300.0

    @classmethod
    def from_env(cls) -> OllamaConfig:
        env = os.environ
        return cls(
            token=env.get("OLLAMA_MCP_TOKEN", ""),
            url=env.get("OLLAMA_URL", cls.url),
            model=env.get("OLLAMA_MODEL", cls.model),
            embed_model=env.get("OLLAMA_EMBED_MODEL", cls.embed_model),
            timeout_s=float(env.get("OLLAMA_TIMEOUT_S", cls.timeout_s)),
        )


def build_server(cfg: OllamaConfig, http: httpx.AsyncClient) -> MCPServer:
    server = MCPServer(name="ollama", instructions="Local models served by Ollama.", version=__version__)
    one_at_a_time = asyncio.Semaphore(1)  # a CPU-only host answers one prompt at a time

    async def call(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            resp = await http.request(method, path, json=body)
        except httpx.TimeoutException as exc:
            raise ToolError(f"Ollama did not answer in {cfg.timeout_s:.0f}s; send less text.") from exc
        except httpx.HTTPError as exc:
            raise ToolError(f"Ollama is not reachable: {type(exc).__name__}") from exc
        if resp.status_code != 200:
            raise ToolError(f"Ollama HTTP {resp.status_code}: {resp.text[:300]}")
        data: dict[str, Any] = resp.json()
        return data

    @server.tool()
    async def ask_model(
        input: Text,
        system: Annotated[str, Field(max_length=4000)] = "Answer briefly and only from what you are given.",
        model: str | None = None,
        max_tokens: Annotated[int, Field(ge=1, le=2048)] = 256,
    ) -> dict[str, Any]:
        """Send text to a local model and return its reply, model name, token counts and speed.

        input is the question or text to work on; system says how to answer. Leave model empty for the
        default, or use a name from list_models. Small CPU models are slow: keep input and max_tokens low.
        """
        body = {
            "model": model or cfg.model,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": input}],
            "stream": False,
            "options": {"num_predict": max_tokens, "temperature": 0.2},
        }
        async with one_at_a_time:
            d = await call("POST", "/api/chat", body)
        tokens, seconds = int(d.get("eval_count", 0)), d.get("eval_duration", 0) / 1e9
        return {
            "reply": d.get("message", {}).get("content", ""),
            "model": d.get("model", body["model"]),
            "tokens_in": int(d.get("prompt_eval_count", 0)),
            "tokens_out": tokens,
            "tokens_per_second": round(tokens / seconds, 1) if seconds else None,
        }

    @server.tool()
    async def list_models() -> dict[str, Any]:
        """List the models installed in Ollama (name and size in MB)."""
        d = await call("GET", "/api/tags")
        models = [{"name": m["name"], "size_mb": round(m.get("size", 0) / 1e6)} for m in d.get("models", [])]
        return {"default": cfg.model, "models": models}

    @server.tool()
    async def embed_text(input: Text) -> dict[str, Any]:
        """Turn text into an embedding vector for search or similarity."""
        async with one_at_a_time:
            d = await call("POST", "/api/embed", {"model": cfg.embed_model, "input": input})
        vector = (d.get("embeddings") or [[]])[0]
        return {"model": cfg.embed_model, "dimensions": len(vector), "embedding": vector}

    async def healthz(_: Request) -> Response:
        return JSONResponse({"status": "ok", "version": __version__})

    server.custom_route("/healthz", methods=["GET"])(healthz)
    return server


class RequireToken:
    """401 for everything except ``/healthz`` without the shared bearer token."""

    def __init__(self, app: ASGIApp, token: str) -> None:
        self.app, self.expected = app, f"Bearer {token}".encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"] != "/healthz":
            got = dict(scope.get("headers", [])).get(b"authorization", b"")
            if not hmac.compare_digest(got, self.expected):
                resp = JSONResponse({"error": "unauthorized"}, 401, headers={"WWW-Authenticate": "Bearer"})
                await resp(scope, receive, send)
                return
        await self.app(scope, receive, send)


def create_app(cfg: OllamaConfig | None = None, transport: httpx.AsyncBaseTransport | None = None) -> Starlette:
    cfg = cfg or OllamaConfig.from_env()
    if len(cfg.token) < MIN_TOKEN_CHARS:
        raise ValueError(f"OLLAMA_MCP_TOKEN must be set to at least {MIN_TOKEN_CHARS} characters")
    http = httpx.AsyncClient(base_url=cfg.url, timeout=httpx.Timeout(cfg.timeout_s, connect=5.0), transport=transport)
    app = build_server(cfg, http).streamable_http_app(
        streamable_http_path="/mcp",
        stateless_http=True,
        json_response=True,
        host="0.0.0.0",  # noqa: S104 - compose-internal, guarded by the token
    )
    inner = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(a: Starlette) -> AsyncIterator[None]:
        async with http, inner(a):
            yield

    app.router.lifespan_context = lifespan
    app.add_middleware(RequireToken, token=cfg.token)
    return app


def __getattr__(name: str) -> Starlette:
    """Lazy ``app`` so imports never read the environment."""
    if name == "app":
        instance = create_app()
        globals()["app"] = instance
        return instance
    raise AttributeError(name)
