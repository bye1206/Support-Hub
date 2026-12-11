import re
import uuid
from dataclasses import asdict
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Request, Response

from app.auth.operators import require_role
from app.errors import ApiError
from app.models import AuditActorType, Operator, OperatorRole
from app.repositories.admin_audit import AdminAuditRepository, AuditFilters
from app.repositories.admin_reviews import AdminReviewRepository, ReviewFilters
from app.services.admin_export import build_audit_export, export_slot
from app.services.history_read import HistoryCursor, normalize_search

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])
AdminActor = Annotated[Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))]


def date_bounds(
    created_from: str | None, created_to: str | None,
) -> tuple[datetime | None, datetime | None]:
    values: list[datetime | None] = []
    for value in (created_from, created_to):
        if value is None:
            values.append(None)
            continue
        try:
            if not re.fullmatch(
                r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?"
                r"(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)",
                value,
            ):
                raise ValueError
            at = datetime.fromisoformat(value)
            if at.utcoffset() is None:
                raise ValueError
            values.append(at.astimezone(UTC))
        except (ValueError, OverflowError):
            raise ApiError(code="VALIDATION_ERROR", message="Timezone-aware ISO datetime required",
                           status_code=422) from None
    start, end = values
    if start is not None and end is not None and start >= end:
        raise ApiError(code="VALIDATION_ERROR", message="Invalid date range", status_code=422)
    return start, end


async def review_filters(
    direction: Literal["all", "support", "interaction"] = "all",
    created_from: Annotated[str | None, Query(max_length=40)] = None,
    created_to: Annotated[str | None, Query(max_length=40)] = None,
    min_score: Annotated[int | None, Query(ge=1, le=5)] = None,
    max_score: Annotated[int | None, Query(ge=1, le=5)] = None,
    has_text: bool | None = None,
    operator_id: uuid.UUID | None = None,
    user: Annotated[str | None, Query(max_length=500)] = None,
    ticket_id: uuid.UUID | None = None,
    target: Literal["AI", "OPERATOR", "unknown"] | None = None,
) -> ReviewFilters:
    start, end = date_bounds(created_from, created_to)
    if min_score is not None and max_score is not None and min_score > max_score:
        raise ApiError(code="VALIDATION_ERROR", message="Invalid score range", status_code=422)
    if target is not None and direction != "support":
        raise ApiError(code="VALIDATION_ERROR", message="target requires direction=support",
                       status_code=422)
    return ReviewFilters(
        direction=direction, created_from=start, created_to=end,
        min_score=min_score, max_score=max_score, has_text=has_text,
        operator_id=operator_id, user=normalize_search(user), ticket_id=ticket_id, target=target,
    )


async def audit_filters(
    created_from: Annotated[str | None, Query(max_length=40)] = None,
    created_to: Annotated[str | None, Query(max_length=40)] = None,
    action: Annotated[str | None, Query(min_length=1, max_length=100)] = None,
    actor_type: AuditActorType | None = None,
    entity_type: Annotated[str | None, Query(min_length=1, max_length=50)] = None,
    entity_id: uuid.UUID | None = None,
) -> AuditFilters:
    start, end = date_bounds(created_from, created_to)
    return AuditFilters(start, end, action, actor_type, entity_type, entity_id)


def review_view(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "record_key": f"{row['direction']}:{row['source_id']}",
        "direction": row["direction"], "source_id": str(row["source_id"]),
        "ticket_id": str(row["ticket_id"]), "conversation_id": str(row["conversation_id"]),
        "user_id": str(row["user_id"]), "user_name": row["user_name"],
        "user_login": row["user_login"], "score": row["score"], "comment": row["comment"],
        "created_at": row["created_at"].isoformat(),
        "reviewed_at": row["reviewed_at"].isoformat() if row["reviewed_at"] else None,
        "operator_id": str(row["operator_id"]) if row["operator_id"] else None,
        "operator_name": row["operator_name"], "target": row["target"],
    }


@router.get("/reviews")
async def list_reviews(
    request: Request, actor: AdminActor,
    filters: Annotated[ReviewFilters, Depends(review_filters)],
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: Annotated[str | None, Query(max_length=2048)] = None,
) -> dict[str, Any]:
    codec = HistoryCursor("admin-reviews", actor, asdict(filters))
    before = None
    if cursor is not None:
        try:
            stamp, direction, source_id = codec.decode(cursor)
            at = datetime.fromisoformat(stamp)
            if at.utcoffset() is None or direction not in ("support", "interaction"):
                raise ValueError
            before = (at, direction, uuid.UUID(source_id))
        except (ValueError, OverflowError):
            raise codec.invalid() from None
    repo = AdminReviewRepository()
    async with request.app.state.deps.db.session_factory() as session:
        rows = await repo.page(session, filters, limit=limit + 1, before=before)
        summary = await repo.summary(session, filters)
    has_more = len(rows) > limit
    rows = rows[:limit]
    next_cursor = codec.encode([
        rows[-1]["created_at"].isoformat(), rows[-1]["direction"], str(rows[-1]["source_id"]),
    ]) if has_more else None
    return {"items": [review_view(row) for row in rows], "next_cursor": next_cursor,
            "has_more": has_more, "summary": summary}


@router.get("/audit")
async def list_audit(
    request: Request, actor: AdminActor,
    filters: Annotated[AuditFilters, Depends(audit_filters)],
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: Annotated[str | None, Query(max_length=2048)] = None,
) -> dict[str, Any]:
    codec = HistoryCursor("admin-audit", actor, asdict(filters))
    before = None
    if cursor is not None:
        try:
            stamp, audit_id = codec.decode(cursor)
            at = datetime.fromisoformat(stamp)
            if at.utcoffset() is None:
                raise ValueError
            before = (at, uuid.UUID(audit_id))
        except (ValueError, OverflowError):
            raise codec.invalid() from None
    async with request.app.state.deps.db.session_factory() as session:
        rows = await AdminAuditRepository().page(session, filters, limit=limit + 1, before=before)
    has_more = len(rows) > limit
    rows = rows[:limit]
    next_cursor = codec.encode([
        rows[-1]["created_at"].isoformat(), str(rows[-1]["audit_id"]),
    ]) if has_more else None
    return {"entries": rows, "next_cursor": next_cursor, "has_more": has_more}


@router.get("/audit/export.xlsx")
async def export_audit(
    request: Request, actor: AdminActor,
    filters: Annotated[AuditFilters, Depends(audit_filters)],
    limit: Annotated[int, Query(ge=1, le=5000)] = 5000,
) -> Response:
    async with export_slot():
        async with request.app.state.deps.db.session_factory() as session:
            rows = await AdminAuditRepository().page(session, filters, limit=limit + 1)
        if len(rows) > limit:
            raise ApiError(code="EXPORT_LIMIT_EXCEEDED",
                           message="Narrow filters or increase limit (max 5000)", status_code=422)
        content, filename, media_type = await build_audit_export(rows)
    return Response(content=content, media_type=media_type, headers={
        "Content-Disposition": f'attachment; filename="{filename}"',
        "X-Export-Count": str(len(rows)), "X-Export-Truncated": "false",
    })
