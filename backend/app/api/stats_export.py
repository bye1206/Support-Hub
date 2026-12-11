"""Stats export API for the orchestrator dashboard (tech doc v1.0, 2026-12-11).

Bearer-token auth (token lives in .env, issued outside email). Read-only
endpoints; no business logic beyond window/cursor validation.
"""

import hmac
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Header, Query, Request
from pydantic import BaseModel

from app.config import get_settings
from app.errors import ApiError
from app.repositories.stats_export import (
    DEFAULT_LIMIT,
    MAX_LIMIT,
    StatsExportRepository,
    decode_cursor,
)

router = APIRouter(prefix="/api/v1/integrations/stats", tags=["stats-export"])


def _require_stats_token(authorization: Annotated[str | None, Header()]) -> None:
    configured = get_settings().orchestrator_stats_token
    supplied = (
        authorization.removeprefix("Bearer ").strip() if authorization else ""
    )
    if (
        not configured
        or not supplied
        or not hmac.compare_digest(supplied, configured)
    ):
        raise ApiError(
            code="SERVICE_UNAUTHORIZED",
            message="Invalid or missing stats token",
            status_code=401,
        )


def _parse_bound(value: str, name: str) -> datetime:
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError as exc:
        raise ApiError(
            code="REQUEST_INVALID",
            message=f"Query parameter '{name}' must be ISO-8601",
            status_code=400,
        ) from exc
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=UTC)
    return stamp


def _parse_cursor(value: str) -> tuple[datetime, Any] | None:
    if not value:
        return None
    try:
        return decode_cursor(value)
    except Exception as exc:
        raise ApiError(
            code="REQUEST_INVALID",
            message="Query parameter 'cursor' is not a valid page token",
            status_code=400,
        ) from exc


class DialogStatusesPage(BaseModel):
    items: list[dict[str, Any]]
    next_cursor: str | None


@router.get("/dialog-statuses")
async def dialog_statuses(
    request: Request,
    from_dt: Annotated[str, Query(alias="from")],
    to_dt: Annotated[str, Query(alias="to")],
    authorization: Annotated[str | None, Header()] = None,
    limit: str = str(DEFAULT_LIMIT),
    cursor: str = "",
) -> DialogStatusesPage:
    """Paged dialog outcomes for the window [from, to) (tech doc §3)."""
    _require_stats_token(authorization)
    window_from = _parse_bound(from_dt, "from")
    window_to = _parse_bound(to_dt, "to")
    try:
        limit_value = int(limit)
    except ValueError as exc:
        raise ApiError(
            code="REQUEST_INVALID",
            message="Query parameter 'limit' must be an integer",
            status_code=400,
        ) from exc
    if window_from >= window_to:
        raise ApiError(
            code="REQUEST_INVALID",
            message="'from' must be earlier than 'to'",
            status_code=400,
        )
    if not 1 <= limit_value <= MAX_LIMIT:
        raise ApiError(
            code="REQUEST_INVALID",
            message=f"'limit' must be between 1 and {MAX_LIMIT}",
            status_code=400,
        )
    page_cursor = _parse_cursor(cursor)
    deps = request.app.state.deps
    async with deps.db.session_factory() as session:
        items, next_cursor = await StatsExportRepository().dialog_statuses(
            session, window_from=window_from, window_to=window_to,
            limit=limit_value, cursor=page_cursor,
        )
    return DialogStatusesPage(items=items, next_cursor=next_cursor)


@router.get("/summary")
async def summary(
    request: Request,
    from_dt: Annotated[str, Query(alias="from")],
    to_dt: Annotated[str, Query(alias="to")],
    authorization: Annotated[str | None, Header()] = None,
) -> dict[str, Any]:
    """Aggregates for the window [from, to) (tech doc §4)."""
    _require_stats_token(authorization)
    window_from = _parse_bound(from_dt, "from")
    window_to = _parse_bound(to_dt, "to")
    if window_from >= window_to:
        raise ApiError(
            code="REQUEST_INVALID",
            message="'from' must be earlier than 'to'",
            status_code=400,
        )
    deps = request.app.state.deps
    async with deps.db.session_factory() as session:
        return await StatsExportRepository().summary(
            session, window_from=window_from, window_to=window_to
        )
