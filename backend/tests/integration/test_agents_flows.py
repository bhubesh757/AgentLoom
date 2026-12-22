from tests.integration.conftest import flow_body


async def test_agent_crud(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    h = who["headers"]
    body = {
        "name": "Log Agent",
        "systemPrompt": "find errors",
        "tools": ["devops-log-parse"],
        "context": {"maxTokens": 4000, "strategy": "rag", "knowledge": ["runbooks"]},
        "tags": ["sre"],
    }
    r = await client.post("/v1/agents", json=body, headers=h)
    assert r.status_code == 201, r.text
    agent = r.json()
    assert agent["systemPrompt"] == "find errors"
    assert agent["context"] == {"maxTokens": 4000, "strategy": "rag", "knowledge": ["runbooks"]}
    assert agent["version"] == 1

    r = await client.patch(f"/v1/agents/{agent['id']}", json={"temperature": 0.7, "tags": []}, headers=h)
    assert r.status_code == 200
    assert (r.json()["temperature"], r.json()["tags"], r.json()["version"]) == (0.7, [], 2)

    assert (await client.get(f"/v1/agents/{agent['id']}", headers=h)).json()["name"] == "Log Agent"
    assert (await client.delete(f"/v1/agents/{agent['id']}", headers=h)).status_code == 204
    assert (await client.get(f"/v1/agents/{agent['id']}", headers=h)).status_code == 404


async def test_agent_validation(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("builder"))["headers"]
    assert (await client.post("/v1/agents", json={"name": "x", "temperature": 3}, headers=h)).status_code == 422
    assert (await client.post("/v1/agents", json={"name": "x", "bogus": 1}, headers=h)).status_code == 422
    r = await client.post(
        "/v1/agents", json={"name": "x", "subAgents": ["7d1c5b7e-0000-4000-8000-000000000000"]}, headers=h
    )
    assert r.status_code == 422
    assert "super" in r.json()["detail"]
    r = await client.post(
        "/v1/agents",
        json={"name": "boss", "role": "super", "subAgents": ["7d1c5b7e-0000-4000-8000-000000000000"]},
        headers=h,
    )
    assert r.status_code == 422
    assert r.json()["missing"] == ["7d1c5b7e-0000-4000-8000-000000000000"]


async def test_super_agent_with_real_sub_agent(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("builder"))["headers"]
    sub = (await client.post("/v1/agents", json={"name": "worker", "role": "sub"}, headers=h)).json()
    r = await client.post("/v1/agents", json={"name": "boss", "role": "super", "subAgents": [sub["id"]]}, headers=h)
    assert r.status_code == 201
    assert r.json()["subAgents"] == [sub["id"]]


async def test_agent_pagination(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("builder"))["headers"]
    for i in range(5):
        await client.post("/v1/agents", json={"name": f"a{i}"}, headers=h)
    seen: list[str] = []
    cursor = None
    while True:
        params = {"limit": 2, **({"cursor": cursor} if cursor else {})}
        page = (await client.get("/v1/agents", params=params, headers=h)).json()
        seen += [a["name"] for a in page["items"]]
        cursor = page["nextCursor"]
        if not cursor:
            break
    assert seen == ["a4", "a3", "a2", "a1", "a0"]
    assert (await client.get("/v1/agents", params={"cursor": "%%%"}, headers=h)).status_code == 400
    assert (await client.get("/v1/agents", params={"limit": 500}, headers=h)).status_code == 422


async def test_generate_agent_uses_mock_llm_and_tool_catalog(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("builder"))["headers"]
    r = await client.post("/v1/agents/generate", json={"description": "parse server logs and find errors"}, headers=h)
    assert r.status_code == 200, r.text
    draft = r.json()
    assert draft["name"] == "Parse Server Logs Agent"
    assert draft["tools"] == ["devops-log-parse"]
    assert draft["role"] == "solo"
    assert "id" not in draft
    assert (await client.get("/v1/agents", headers=h)).json()["items"] == []  # not saved


async def test_flow_crud_and_publish(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("builder"))["headers"]
    r = await client.post("/v1/flows", json=flow_body(), headers=h)
    assert r.status_code == 201, r.text
    flow = r.json()
    assert flow["status"] == "draft"
    assert flow["nodes"][1]["data"]["refId"] == "x"

    r = await client.post(f"/v1/flows/{flow['id']}/publish", headers=h)
    assert (r.status_code, r.json()["status"]) == (200, "published")

    r = await client.patch(f"/v1/flows/{flow['id']}", json={"name": "renamed"}, headers=h)
    assert (r.json()["name"], r.json()["status"], r.json()["version"]) == ("renamed", "published", 2)
    r = await client.patch(f"/v1/flows/{flow['id']}", json={"edges": flow_body(valid=False)["edges"]}, headers=h)
    assert (r.json()["status"], r.json()["version"]) == ("draft", 3)

    r = await client.post(f"/v1/flows/{flow['id']}/publish", headers=h)
    assert r.status_code == 422
    assert r.headers["content-type"].startswith("application/problem+json")
    assert {e["code"] for e in r.json()["errors"]} == {"dangling_edge"}

    assert (await client.delete(f"/v1/flows/{flow['id']}", headers=h)).status_code == 204
    assert (await client.get(f"/v1/flows/{flow['id']}", headers=h)).status_code == 404


async def test_publish_rejects_cycle_and_orphans(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("builder"))["headers"]
    body = flow_body()
    body["nodes"].append({"id": "z", "type": "tool", "position": {"x": 0, "y": 0}, "data": {"label": "z"}})
    body["edges"] += [{"id": "e9", "source": "o", "target": "a"}]
    fid = (await client.post("/v1/flows", json=body, headers=h)).json()["id"]
    r = await client.post(f"/v1/flows/{fid}/publish", headers=h)
    codes = {e["code"] for e in r.json()["errors"]}
    assert {"orphan_node", "cycle", "edge_from_output"} <= codes


async def test_unknown_node_type_rejected(client, login) -> None:  # type: ignore[no-untyped-def]
    h = (await login("builder"))["headers"]
    body = flow_body()
    body["nodes"][1]["type"] = "shellExec"
    assert (await client.post("/v1/flows", json=body, headers=h)).status_code == 422
