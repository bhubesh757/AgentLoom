"""Ollama MCP server over in-process Streamable HTTP, with a fake Ollama behind it."""

from __future__ import annotations

import json
from typing import Any

import httpx
import httpx2
import pytest
from asgi_lifespan import LifespanManager
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

from agentloom.engine.mcp_client import insecure_http_allowed
from agentloom.mcp_server.ollama import OllamaConfig, create_app

TOKEN = "t" * 32


async def _call(handler: Any, tool: str, args: dict[str, Any]) -> Any:
    app = create_app(OllamaConfig(token=TOKEN), httpx.MockTransport(handler))
    async with LifespanManager(app):
        http = httpx2.AsyncClient(
            transport=httpx2.ASGITransport(app=app),
            base_url="http://mcp.test",
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
        async with Client(streamable_http_client("http://mcp.test/mcp", http_client=http)) as c:
            return await c.call_tool(tool, args)


async def test_ask_model_sends_input_and_reports_speed() -> None:
    seen: list[dict[str, Any]] = []

    def ollama(req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/api/chat"
        seen.append(json.loads(req.content))
        reply = {"message": {"content": "ok"}, "model": "llama3.2:1b", "prompt_eval_count": 9}
        return httpx.Response(200, json={**reply, "eval_count": 12, "eval_duration": 2_000_000_000})

    res = await _call(ollama, "ask_model", {"input": "disk full", "max_tokens": 20})
    assert not res.is_error, res
    out = json.loads(res.content[0].text)
    assert out == {"reply": "ok", "model": "llama3.2:1b", "tokens_in": 9, "tokens_out": 12, "tokens_per_second": 6.0}
    assert seen[0]["messages"][1] == {"role": "user", "content": "disk full"}
    assert seen[0]["options"]["num_predict"] == 20


async def test_list_models_and_embed_text() -> None:
    def ollama(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "a:1b", "size": 5_000_000}]})
        assert req.url.path == "/api/embed"
        return httpx.Response(200, json={"embeddings": [[0.1, 0.2]]})

    models = json.loads((await _call(ollama, "list_models", {})).content[0].text)
    assert models["models"] == [{"name": "a:1b", "size_mb": 5}]
    vec = json.loads((await _call(ollama, "embed_text", {"input": "x"})).content[0].text)
    assert vec["dimensions"] == 2


async def test_ollama_failure_is_a_tool_error() -> None:
    def down(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    res = await _call(down, "ask_model", {"input": "x"})
    assert res.is_error
    assert "not reachable" in res.content[0].text


async def test_token_is_required() -> None:
    with pytest.raises(ValueError, match="OLLAMA_MCP_TOKEN"):
        create_app(OllamaConfig(token=""))
    app = create_app(OllamaConfig(token=TOKEN))
    async with (
        LifespanManager(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://mcp.test") as c,
    ):
        assert (await c.post("/mcp", json={})).status_code == 401
        bad = {"Authorization": "Bearer nope"}
        assert (await c.post("/mcp", json={}, headers=bad)).status_code == 401
        assert (await c.get("/healthz")).status_code == 200


def test_plain_http_tokens_need_an_explicit_host(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AL_MCP_INSECURE_HOSTS", raising=False)
    assert not insecure_http_allowed("http://ollama-mcp:8082/mcp")
    monkeypatch.setenv("AL_MCP_INSECURE_HOSTS", "ollama-mcp")
    assert insecure_http_allowed("http://ollama-mcp:8082/mcp")
    assert not insecure_http_allowed("http://ollama-mcp.example.com/mcp")
