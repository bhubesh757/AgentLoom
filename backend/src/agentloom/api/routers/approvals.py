"""Human approvals. Deciding writes an outbox ``runs.resume`` message in the same transaction."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Query
from sqlalchemy import select

from agentloom.api.deps import Approver, AppSettings, Reader
from agentloom.api.pagination import DEFAULT_LIMIT, MAX_LIMIT, page_of, paginate
from agentloom.core import audit, outbox
from agentloom.core.db import tenant_session
from agentloom.core.errors import Conflict, Forbidden, NotFound
from agentloom.core.models import Approval, Run
from agentloom.core.schemas import ApprovalOut, ApprovalStatus, DecisionIn, Page

router = APIRouter(prefix="/v1/approvals", tags=["approvals"])


@router.get("", response_model=Page[ApprovalOut], summary="List approvals (default: pending)")
async def list_approvals(
    principal: Reader,
    status: ApprovalStatus | None = "pending",
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    cursor: str | None = None,
) -> Page[ApprovalOut]:
    async with tenant_session(principal.tenant_id) as db:
        stmt = select(Approval)
        if status:
            stmt = stmt.where(Approval.status == status)
        rows, nxt = page_of(list((await db.execute(paginate(stmt, Approval, cursor, limit))).scalars()), limit)
        return Page[ApprovalOut](items=[ApprovalOut.model_validate(a) for a in rows], next_cursor=nxt)


@router.post("/{approval_id}/decision", response_model=ApprovalOut, summary="Approve or reject (approver/admin/owner)")
async def decide(approval_id: uuid.UUID, body: DecisionIn, principal: Approver, settings: AppSettings) -> ApprovalOut:
    if principal.auth == "api_key":  # an approval is a human decision, never a script's or an agent's
        raise Forbidden("Approvals are decided by a signed-in person, not with an API key.")
    now = datetime.now(UTC)
    async with tenant_session(principal.tenant_id) as db:
        appr = await db.get(Approval, approval_id, with_for_update=True)
        if appr is None:
            raise NotFound(f"Approval {approval_id} not found.")
        if appr.status != "pending":
            raise Conflict(f"Approval is already {appr.status}.")
        if settings.approval_four_eyes:
            started_by = (await db.execute(select(Run.created_by).where(Run.id == appr.run_id))).scalar_one_or_none()
            if started_by is not None and started_by == principal.user_id:
                raise Forbidden("Four-eyes rule: someone other than the person who started the run must decide.")
        payload = {"run_id": str(appr.run_id), "tenant_id": str(principal.tenant_id), "approval_id": str(appr.id)}
        if appr.expires_at <= now:
            appr.status, appr.decided_at, appr.reason = "expired", now, "expired"
            await outbox.enqueue(
                db,
                tenant_id=principal.tenant_id,
                topic=outbox.TOPIC_RUN_RESUME,
                key=str(appr.run_id),
                payload={**payload, "decision": "expired"},
            )
            expired = True
        else:
            appr.status = "approved" if body.decision == "approve" else "rejected"
            appr.decided_by, appr.decided_at, appr.reason = principal.user_id, now, body.reason
            await outbox.enqueue(
                db,
                tenant_id=principal.tenant_id,
                topic=outbox.TOPIC_RUN_RESUME,
                key=str(appr.run_id),
                payload={**payload, "decision": body.decision},
            )
            expired = False
        await audit.record(
            db,
            tenant_id=principal.tenant_id,
            actor=principal.actor,
            action="approval.expired" if expired else f"approval.{body.decision}",
            target_type="approval",
            target_id=appr.id,
            data={"run_id": str(appr.run_id), "reason": body.reason},
        )
        out = ApprovalOut.model_validate(appr)
    if expired:
        raise Conflict("Approval expired before the decision; the run will be blocked.")
    return out
