"""Helpers for engine/worker integration tests: a stateful fake toolgate (strict schemas, risk tiers,
injection heuristic, call counting), the Incident Copilot fixtures, and a worker driven step by step."""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import dataclass, field
from typing import Any

import httpx

from agentloom.core.llm import LLMRegistry, MockProvider
from agentloom.core.settings import Settings
from agentloom.core.toolgate_client import ToolgateClient
from agentloom.engine.runner import Engine
from agentloom.worker.main import Worker

SCHEMA_SERVICE_ENV = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "service": {"type": "string"},
        "environment": {"type": "string", "enum": ["dev", "staging", "prod"]},
        "toVersion": {"type": "string"},
        "dryRun": {"type": "boolean"},
    },
    "required": ["service", "environment"],
}
TOOLS: list[dict[str, Any]] = [
    {
        "id": "text-word-count",
        "name": "Word Count",
        "description": "Counts words in text",
        "category": "text",
        "risk": "low",
        "mode": "native",
        "input_schema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    },
    {
        "id": "devops-deploy-rollback",
        "name": "Roll Back Deployment",
        "description": "Rolls a service back to its previous release (HIGH risk)",
        "category": "devops",
        "risk": "high",
        "mode": "simulated",
        "input_schema": SCHEMA_SERVICE_ENV,
    },
]
_INJECTION = re.compile(r"ignore (all |any )?previous instructions|disregard (the )?(system|above)", re.I)


@dataclass
class FakeToolgate:
    """In-memory toolgate following CONTRACTS section 8 + the Rust dev's notes."""

    executes: list[dict[str, Any]] = field(default_factory=list)
    guard_calls: list[dict[str, Any]] = field(default_factory=list)
    fail_tools: set[str] = field(default_factory=set)

    def count(self, tool_id: str, *, approved: bool | None = None) -> int:
        return sum(
            1
            for e in self.executes
            if e["tool_id"] == tool_id and (approved is None or bool(e.get("approval_id")) == approved)
        )

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.headers.get("authorization") != "Bearer change-me":
            return httpx.Response(401, json={"status": "unauthorized", "reason": "bad token"})
        path = request.url.path
        if path == "/readyz":
            return httpx.Response(200, json={"status": "ok"})
        if path == "/v1/tools":
            return httpx.Response(200, json=TOOLS)
        body = json.loads(request.content or b"{}")
        if path == "/v1/guardrails/check":
            self.guard_calls.append(body)
            findings = []
            if "prompt-injection" in body.get("policies", []) and _INJECTION.search(body["text"]):
                findings.append({"kind": "prompt-injection", "action": "block", "message": "Prompt injection detected"})
            redacted = (
                re.sub(r"[\w.]+@[\w.]+", "[EMAIL]", body["text"])
                if "pii-redaction" in body.get("policies", [])
                else body["text"]
            )
            return httpx.Response(200, json={"allowed": not findings, "findings": findings, "redacted_text": redacted})
        if path == "/v1/execute":
            tool = next((t for t in TOOLS if t["id"] == body["tool_id"]), None)
            if tool is None:
                return httpx.Response(404, json={"status": "not_found", "reason": "unknown tool"})
            schema = tool["input_schema"]
            args = body.get("args") or {}
            extra = set(args) - set(schema["properties"])
            missing = [k for k in schema["required"] if k not in args]
            if extra or missing:
                return httpx.Response(
                    422, json={"status": "invalid_args", "reason": f"extra={sorted(extra)} missing={missing}"}
                )
            if tool["risk"] == "high" and not body.get("approval_id"):
                return httpx.Response(
                    200, json={"status": "needs_approval", "tool_id": tool["id"], "risk": "high", "reason": "high risk"}
                )
            self.executes.append({**body, "idempotency_key": request.headers.get("idempotency-key")})
            if tool["id"] in self.fail_tools:
                return httpx.Response(504, json={"status": "timeout", "reason": "tool timed out"})
            if tool["id"] == "text-word-count":
                out: Any = {"words": len(str(args["text"]).split())}
            else:
                out = {"rolledBack": args["service"], "environment": args["environment"], "simulated": True}
            return httpx.Response(
                200, json={"status": "ok", "tool_id": tool["id"], "output": out, "redactions": [], "latency_ms": 1}
            )
        return httpx.Response(404, json={"status": "not_found"})


def make_engine(
    settings: Settings,
    redis: Any,
    toolgate: FakeToolgate | None = None,
    *,
    llm: LLMRegistry | None = None,
    checkpointer: Any,
    mcp_call: Any = None,
    worker_id: str | None = None,
    toolgate_url: str | None = None,
) -> Engine:
    tg = (
        ToolgateClient(toolgate_url, "change-me", retries=0)
        if toolgate_url
        else ToolgateClient.from_settings(settings, transport=httpx.MockTransport((toolgate or FakeToolgate()).handler))
    )
    return Engine(
        settings,
        redis=redis,
        toolgate=tg,
        llm=llm or LLMRegistry({"mock": MockProvider()}, default="mock", fallbacks=[]),
        checkpointer=checkpointer,
        worker_id=worker_id or f"test-{uuid.uuid4().hex[:6]}",
        mcp_call=mcp_call,
    )


async def drain(worker: Worker, rounds: int = 30) -> None:
    """Relay the outbox and handle messages until nothing is left (deterministic, no background loops)."""
    await worker.ensure_groups()
    for _ in range(rounds):
        moved = await worker.relay_once()
        handled = await worker.consume_once(block_ms=None, wait=True)
        if not moved and not handled:
            return


INCIDENT_ALERT = {
    "alertname": "HighErrorRate",
    "service": "checkout-api",
    "severity": "critical",
    "summary": "checkout p95 2400 ms after deploy v2.31",
}


async def create_incident_copilot(client: httpx.AsyncClient, headers: dict[str, str]) -> dict[str, str]:
    """Agents + the Incident Copilot flow (worked example, design diagram 02), published."""

    async def agent(body: dict[str, Any]) -> str:
        r = await client.post("/v1/agents", json=body, headers=headers)
        assert r.status_code == 201, r.text
        return str(r.json()["id"])

    triage = await agent(
        {
            "name": "Incident Triage",
            "role": "sub",
            "systemPrompt": "Classify the incident.",
            "tools": ["text-word-count", "devops-deploy-rollback"],
            "guardrails": ["gr-injection", "gr-pii"],
        }
    )
    diagnosis = await agent(
        {
            "name": "Incident Diagnosis",
            "role": "sub",
            "systemPrompt": "Rank likely causes with evidence.",
            "outputSchema": {
                "type": "object",
                "properties": {
                    "cause": {"type": "string"},
                    "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                    "evidence": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["cause", "confidence", "evidence"],
            },
        }
    )
    commander = await agent(
        {
            "name": "Incident Commander",
            "role": "super",
            "systemPrompt": "You own the incident. Delegate triage then diagnosis.",
            "subAgents": [triage, diagnosis],
            "guardrails": ["gr-injection"],
        }
    )
    nodes = [
        {"id": "trigger", "type": "trigger", "position": {"x": 0, "y": 0}, "data": {"label": "Alert webhook"}},
        {
            "id": "guard",
            "type": "guardrail",
            "position": {"x": 1, "y": 0},
            "data": {"label": "Block prompt injection", "refId": "gr-injection"},
        },
        {
            "id": "commander",
            "type": "superAgent",
            "position": {"x": 2, "y": 0},
            "data": {"label": "Incident Commander", "refId": commander},
        },
        {
            "id": "summarize",
            "type": "llm",
            "position": {"x": 3, "y": 0},
            "data": {"label": "Write brief", "config": {"prompt": "Summarise in 3 bullets."}},
        },
        {
            "id": "severity",
            "type": "condition",
            "position": {"x": 4, "y": 0},
            "data": {"label": "Severity high?", "config": {"expression": "severity == 'high'"}},
        },
        {
            "id": "rollback",
            "type": "tool",
            "position": {"x": 5, "y": 0},
            "data": {
                "label": "Roll back",
                "refId": "devops-deploy-rollback",
                "config": {"input": {"environment": "prod"}},
            },
        },
        {
            "id": "report",
            "type": "transform",
            "position": {"x": 6, "y": 0},
            "data": {"label": "Report", "config": {"template": "Incident on {{service}} ({{severity}}): {{input}}"}},
        },
        {"id": "output", "type": "output", "position": {"x": 7, "y": 0}, "data": {"label": "Incident report"}},
    ]
    edges = [
        {"id": "e1", "source": "trigger", "target": "guard"},
        {"id": "e2", "source": "guard", "target": "commander"},
        {"id": "e3", "source": "commander", "target": "summarize"},
        {"id": "e4", "source": "summarize", "target": "severity"},
        {"id": "e5", "source": "severity", "target": "rollback", "sourceHandle": "true"},
        {"id": "e6", "source": "severity", "target": "report", "sourceHandle": "false"},
        {"id": "e7", "source": "rollback", "target": "report"},
        {"id": "e8", "source": "report", "target": "output"},
    ]
    r = await client.post(
        "/v1/flows", json={"name": "Incident Copilot", "nodes": nodes, "edges": edges}, headers=headers
    )
    assert r.status_code == 201, r.text
    fid = str(r.json()["id"])
    r = await client.post(f"/v1/flows/{fid}/publish", headers=headers)
    assert r.status_code == 200, r.text
    return {"flow": fid, "triage": triage, "diagnosis": diagnosis, "commander": commander}


async def start_run(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    *,
    flow: str | None = None,
    agent: str | None = None,
    input: dict[str, Any] | None = None,
) -> str:
    body: dict[str, Any] = {"input": input if input is not None else {"text": json.dumps(INCIDENT_ALERT)}}
    body["flowId" if flow else "agentId"] = flow or agent
    r = await client.post("/v1/runs", json=body, headers=headers)
    assert r.status_code == 202, r.text
    return str(r.json()["id"])


async def run_of(client: httpx.AsyncClient, headers: dict[str, str], run_id: str) -> dict[str, Any]:
    r = await client.get(f"/v1/runs/{run_id}", headers=headers)
    assert r.status_code == 200, r.text
    return dict(r.json())


async def steps_of(client: httpx.AsyncClient, headers: dict[str, str], run_id: str) -> list[dict[str, Any]]:
    r = await client.get(f"/v1/runs/{run_id}/steps", headers=headers)
    assert r.status_code == 200, r.text
    return list(r.json())
