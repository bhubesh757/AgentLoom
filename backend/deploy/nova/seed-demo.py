#!/usr/bin/env python3
"""Create the "Nova Incident Copilot" demo in a workspace (safe to run again). Standard library only.

python3 seed-demo.py                 # API at http://localhost:18080, workspace "acme"
python3 seed-demo.py --run           # also start it and print each step live, stopping at the approval
"""

import argparse
import itertools
import json
import os
import sys
import urllib.error
import urllib.request

API = os.environ.get("AL_API", "http://localhost:18080")
AGENT, FLOW, SERVER = "Nova Triage", "Nova Incident Copilot", "ollama"
ALERT = {
    "alertname": "HighErrorRate",
    "service": "checkout-api",
    "environment": "prod",
    "summary": "5xx rate 12.4% over 5 minutes (threshold 2%)",
    "logs": [
        "ERROR db pool exhausted: timeout acquiring connection after 5000ms",
        "ERROR POST /v1/orders 503 upstream=postgres-primary",
        "WARN pod checkout-api-x2k4q restarted (OOMKilled)",
    ],
}


def call(method, path, body=None, token=None):
    headers = {"Content-Type": "application/json", **({"Authorization": f"Bearer {token}"} if token else {})}
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=330) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        sys.exit(f"{method} {path}: HTTP {e.code} {e.read().decode()[:500]}")


def upsert(path, name, body, token):
    found = call("GET", f"{path}?limit=100", token=token)
    rows = found if isinstance(found, list) else found["items"]
    old = next((r for r in rows if r["name"] == name), None)
    if old:
        return call("PATCH", f"{path}/{old['id']}", {k: v for k, v in body.items() if k != "name"}, token)
    return call("POST", path, body, token)


def flow_body(agent_id):
    nodes = [
        ("alert", "trigger", "Alert arrives", {}),
        ("guard", "guardrail", "Block prompt injection", {"refId": "gr-injection"}),
        ("triage", "agent", "Triage (Ollama on nova)", {"refId": agent_id}),
        ("advice", "mcp", "Second opinion (Ollama MCP)", {"config": {"server": SERVER, "tool": "ask_model"}}),
        (
            "restart",
            "tool",
            "Restart service (needs approval)",
            {
                "refId": "devops-restart-service",
                "config": {"input": {"service": ALERT["service"], "environment": ALERT["environment"]}},
            },
        ),
        ("report", "output", "Incident report", {}),
    ]
    return {
        "name": FLOW,
        "description": "Alert, local-model triage, second opinion over MCP, human approval, simulated restart.",
        "nodes": [
            {"id": i, "type": t, "position": {"x": 270 * n, "y": 200}, "data": {"label": label, **data}}
            for n, (i, t, label, data) in enumerate(nodes)
        ],
        "edges": [
            {"id": f"{a[0]}-{b[0]}", "source": a[0], "target": b[0]} for a, b in itertools.pairwise(nodes)
        ],
    }


def watch(run_id, token):
    req = urllib.request.Request(f"{API}/v1/runs/{run_id}/events", headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=600) as stream:
        for raw in stream:
            if not raw.startswith(b"data:"):
                continue
            event = json.loads(raw[5:])
            print(json.dumps(event, ensure_ascii=False)[:700], flush=True)
            if event.get("type") in ("approval", "done"):
                return


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tenant", default="acme")
    ap.add_argument("--email", default="me@acme.test")
    ap.add_argument("--run", action="store_true")
    a = ap.parse_args()
    who = {"tenant_name": a.tenant, "email": a.email, "role": "owner"}
    token = call("POST", "/v1/auth/dev-token", who)["access_token"]

    server = upsert(
        "/v1/mcp-servers",
        SERVER,
        {"name": SERVER, "url": "http://ollama-mcp:8082/mcp", "authEnv": "AL_MCP_TOKEN_OLLAMA"},
        token,
    )
    server = call("POST", f"/v1/mcp-servers/{server['id']}/check", {}, token)
    print("MCP server:", server["status"], [t["name"] for t in server["tools"]], server.get("lastError") or "")

    prompt = (
        "You are an on-call engineer. Read the alert and logs. Reply in at most 3 short bullet points: "
        "severity, probable cause (quote one log line), next action. Do not invent facts."
    )
    agent = upsert(
        "/v1/agents",
        AGENT,
        {
            "name": AGENT,
            "description": "Triages alerts with the local model on nova.",
            "provider": "ollama",
            "model": "llama3.2:1b",
            "systemPrompt": prompt,
            "guardrails": ["gr-injection"],
            "tags": ["sre", "nova"],
        },
        token,
    )
    flow = upsert("/v1/flows", FLOW, flow_body(agent["id"]), token)
    flow = call("POST", f"/v1/flows/{flow['id']}/publish", {}, token)
    print("Flow:", flow["name"], flow["status"], flow["id"])
    if a.run:
        run = call("POST", "/v1/runs", {"flowId": flow["id"], "input": ALERT}, token)
        run_id = run.get("runId") or run.get("run_id") or run.get("id")
        print("Run:", run_id)
        watch(run_id, token)


if __name__ == "__main__":
    main()
