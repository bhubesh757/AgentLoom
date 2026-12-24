import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from sqlalchemy import func, select

from agentloom.core import audit as audit_mod
from agentloom.core.db import tenant_session
from agentloom.core.models import Approval, AuditLog, Outbox, Run
from tests.integration.conftest import flow_body, published_flow


async def _outbox(tenant_id: str, topic: str | None = None) -> list[Outbox]:
    async with tenant_session(tenant_id) as db:
        stmt = select(Outbox).order_by(Outbox.id)
        if topic:
            stmt = stmt.where(Outbox.topic == topic)
        return list((await db.execute(stmt)).scalars())


async def test_start_run_writes_run_outbox_and_audit(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    fid = await published_flow(client, who["headers"])
    r = await client.post("/v1/runs", json={"flowId": fid, "input": {"text": "disk full"}}, headers=who["headers"])
    assert r.status_code == 202, r.text
    run = r.json()
    assert run["status"] == "queued"
    assert r.headers["location"] == f"/v1/runs/{run['id']}"

    rows = await _outbox(who["tenant_id"], "runs.start")
    assert [o.payload for o in rows] == [{"run_id": run["id"], "tenant_id": who["tenant_id"], "lane": "flow"}]
    assert rows[0].published_at is None
    async with tenant_session(who["tenant_id"]) as db:
        actions = list((await db.execute(select(AuditLog.action).where(AuditLog.target_id == run["id"]))).scalars())
    assert actions == ["run.start"]

    got = (await client.get(f"/v1/runs/{run['id']}", headers=who["headers"])).json()
    assert (got["flowVersion"], got["input"], got["createdBy"]) == (1, {"text": "disk full"}, who["user_id"])
    assert (await client.get(f"/v1/runs/{run['id']}/steps", headers=who["headers"])).json() == []


async def test_run_and_outbox_roll_back_together(app, client, login, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    fid = await published_flow(client, who["headers"])
    # Starlette re-raises after sending the 500; let the client see the response instead.
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)

    async def boom(*args: object, **kwargs: object) -> None:
        raise RuntimeError("audit store down")

    monkeypatch.setattr(audit_mod, "record", boom)
    async with httpx.AsyncClient(transport=transport, base_url="http://api.test") as raw:
        r = await raw.post("/v1/runs", json={"flowId": fid}, headers=who["headers"])
    assert r.status_code == 500
    assert r.json()["detail"] == "An unexpected error occurred."  # no internals leaked
    monkeypatch.undo()
    async with tenant_session(who["tenant_id"]) as db:
        assert (await db.execute(select(func.count()).select_from(Run))).scalar_one() == 0
    assert await _outbox(who["tenant_id"], "runs.start") == []


async def test_idempotency_key_returns_same_run(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    fid = await published_flow(client, who["headers"])
    h = {**who["headers"], "Idempotency-Key": "order-42"}
    first = await client.post("/v1/runs", json={"flowId": fid, "input": {"n": 1}}, headers=h)
    second = await client.post("/v1/runs", json={"flowId": fid, "input": {"n": 1}}, headers=h)
    assert first.status_code == second.status_code == 202
    assert first.json()["id"] == second.json()["id"]
    assert second.headers["idempotent-replayed"] == "true"
    assert len(await _outbox(who["tenant_id"], "runs.start")) == 1

    clash = await client.post("/v1/runs", json={"flowId": fid, "input": {"n": 2}}, headers=h)
    assert clash.status_code == 409
    # the same key in another tenant is independent
    other = await login("builder")
    ofid = await published_flow(client, other["headers"])
    r = await client.post(
        "/v1/runs",
        json={"flowId": ofid, "input": {"n": 1}},
        headers={**other["headers"], "Idempotency-Key": "order-42"},
    )
    assert r.status_code == 202
    assert r.json()["id"] != first.json()["id"]


async def test_run_preconditions(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    h = who["headers"]
    draft = (await client.post("/v1/flows", json=flow_body(), headers=h)).json()["id"]
    assert (await client.post("/v1/runs", json={"flowId": draft}, headers=h)).status_code == 409
    assert (await client.post("/v1/runs", json={}, headers=h)).status_code == 422
    assert (await client.post("/v1/runs", json={"flowId": str(uuid.uuid4())}, headers=h)).status_code == 404
    agent = (await client.post("/v1/agents", json={"name": "solo"}, headers=h)).json()
    r = await client.post("/v1/runs", json={"agentId": agent["id"], "input": {"q": "hi"}}, headers=h)
    assert r.status_code == 202
    viewer = await login("viewer", tenant=who["tenant"])
    assert (await client.post("/v1/runs", json={"agentId": agent["id"]}, headers=viewer["headers"])).status_code == 403


async def test_list_runs_filter_and_cancel(client, login) -> None:  # type: ignore[no-untyped-def]
    who = await login("builder")
    h = who["headers"]
    fid = await published_flow(client, h)
    ids = [(await client.post("/v1/runs", json={"flowId": fid}, headers=h)).json()["id"] for _ in range(3)]
    r = await client.post(f"/v1/runs/{ids[0]}/cancel", headers=h)
    assert (r.status_code, r.json()["status"]) == (200, "cancelled")
    assert r.json()["finishedAt"] is not None
    assert (await client.post(f"/v1/runs/{ids[0]}/cancel", headers=h)).status_code == 409
    assert [o.topic for o in await _outbox(who["tenant_id"], "runs.cancel")] == ["runs.cancel"]

    queued = (await client.get("/v1/runs", params={"status": "queued"}, headers=h)).json()["items"]
    assert {x["id"] for x in queued} == set(ids[1:])
    assert (await client.get("/v1/runs", params={"status": "nope"}, headers=h)).status_code == 422


async def _pending_approval(tenant_id: str, run_id: str, *, expires_in: timedelta = timedelta(hours=1)) -> str:
    """What the engine does at a humanApproval node."""
    async with tenant_session(tenant_id) as db:
        run = await db.get(Run, uuid.UUID(run_id))
        assert run is not None
        run.status = "waiting_approval"
        appr = Approval(
            tenant_id=uuid.UUID(tenant_id),
            run_id=run.id,
            node_id="approve-1",
            tool_id="devops-restart-service",
            args={"service": "api"},
            risk="high",
            message="Restart api?",
            expires_at=datetime.now(UTC) + expires_in,
        )
        db.add(appr)
        await db.flush()
        return str(appr.id)


@pytest.mark.parametrize("decision", ["approve", "reject"])
async def test_approval_decision_writes_resume(client, login, decision: str) -> None:  # type: ignore[no-untyped-def]
    owner = await login("owner")
    fid = await published_flow(client, owner["headers"])
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=owner["headers"])).json()["id"]
    appr_id = await _pending_approval(owner["tenant_id"], run_id)
    approver = await login("approver", tenant=owner["tenant"])

    pending = (await client.get("/v1/approvals", headers=approver["headers"])).json()["items"]
    assert [p["id"] for p in pending] == [appr_id]
    assert pending[0]["args"] == {"service": "api"}

    r = await client.post(
        f"/v1/approvals/{appr_id}/decision",
        json={"decision": decision, "reason": "ok by me"},
        headers=approver["headers"],
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == ("approved" if decision == "approve" else "rejected")
    assert (body["decidedBy"], body["reason"]) == (approver["user_id"], "ok by me")

    resume = await _outbox(owner["tenant_id"], "runs.resume")
    assert [o.payload for o in resume] == [
        {"run_id": run_id, "tenant_id": owner["tenant_id"], "approval_id": appr_id, "decision": decision}
    ]
    again = await client.post(
        f"/v1/approvals/{appr_id}/decision", json={"decision": "approve"}, headers=approver["headers"]
    )
    assert again.status_code == 409
    assert (await client.get("/v1/approvals", headers=approver["headers"])).json()["items"] == []


async def test_expired_approval_cannot_be_approved(client, login) -> None:  # type: ignore[no-untyped-def]
    owner = await login("owner")
    fid = await published_flow(client, owner["headers"])
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=owner["headers"])).json()["id"]
    appr_id = await _pending_approval(owner["tenant_id"], run_id, expires_in=timedelta(seconds=-1))
    r = await client.post(f"/v1/approvals/{appr_id}/decision", json={"decision": "approve"}, headers=owner["headers"])
    assert r.status_code == 409
    resume = await _outbox(owner["tenant_id"], "runs.resume")
    assert resume[0].payload["decision"] == "expired"
    listed = (await client.get("/v1/approvals", params={"status": "expired"}, headers=owner["headers"])).json()
    assert [a["id"] for a in listed["items"]] == [appr_id]


async def test_other_tenant_cannot_decide(client, login) -> None:  # type: ignore[no-untyped-def]
    owner = await login("owner")
    fid = await published_flow(client, owner["headers"])
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=owner["headers"])).json()["id"]
    appr_id = await _pending_approval(owner["tenant_id"], run_id)
    intruder = await login("owner")
    r = await client.post(
        f"/v1/approvals/{appr_id}/decision", json={"decision": "approve"}, headers=intruder["headers"]
    )
    assert r.status_code == 404


async def test_api_key_cannot_decide_an_approval(client, login) -> None:  # type: ignore[no-untyped-def]
    """An owner's API key may start runs, but approving stays with a signed-in person (review R-3)."""
    owner = await login("owner")
    fid = await published_flow(client, owner["headers"])
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=owner["headers"])).json()["id"]
    appr_id = await _pending_approval(owner["tenant_id"], run_id)
    key = (await client.post("/v1/api-keys", json={"name": "ci"}, headers=owner["headers"])).json()["key"]
    r = await client.post(
        f"/v1/approvals/{appr_id}/decision", json={"decision": "approve"}, headers={"Authorization": f"Bearer {key}"}
    )
    assert r.status_code == 403
    assert await _outbox(owner["tenant_id"], "runs.resume") == []


async def test_four_eyes_rule_blocks_self_approval(app, client, login) -> None:  # type: ignore[no-untyped-def]
    owner = await login("owner")
    fid = await published_flow(client, owner["headers"])
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=owner["headers"])).json()["id"]
    appr_id = await _pending_approval(owner["tenant_id"], run_id)
    base = app.state.settings  # the app is session-scoped: restore its settings afterwards
    app.state.settings = base.model_copy(update={"approval_four_eyes": True})
    try:
        url = f"/v1/approvals/{appr_id}/decision"
        assert (await client.post(url, json={"decision": "approve"}, headers=owner["headers"])).status_code == 403
        other = await login("approver", tenant=owner["tenant"])
        assert (await client.post(url, json={"decision": "approve"}, headers=other["headers"])).status_code == 200
    finally:
        app.state.settings = base


async def test_run_keeps_a_snapshot_of_its_flow(client, login) -> None:  # type: ignore[no-untyped-def]
    """Review R-7: renaming or editing the flow after a run is queued must not change (or fail) that run."""
    who = await login("builder")
    fid = await published_flow(client, who["headers"])
    before = (await client.get(f"/v1/flows/{fid}", headers=who["headers"])).json()
    run_id = (await client.post("/v1/runs", json={"flowId": fid}, headers=who["headers"])).json()["id"]
    await client.patch(f"/v1/flows/{fid}", json={"name": "renamed"}, headers=who["headers"])
    async with tenant_session(who["tenant_id"]) as db:
        run = await db.get(Run, uuid.UUID(run_id))
        assert run is not None
        assert run.definition is not None
        assert [n["id"] for n in run.definition["nodes"]] == [n["id"] for n in before["nodes"]]
