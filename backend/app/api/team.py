import uuid
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Request

from app.auth.operators import require_operator
from app.models import Operator
from app.repositories.team import TeamPeriod, TeamRepository
from app.services.periods import period_bounds

router = APIRouter(prefix="/api/v1/operator/team", tags=["operator"])


def team_period(
    period: Literal["all", "day", "month"] = "all",
    date: str | None = None,
    month: str | None = None,
) -> TeamPeriod:
    bounds = period_bounds(period, date, month)
    return TeamPeriod(period, *bounds) if bounds else TeamPeriod(period)


@router.get("/overview")
async def team_overview(
    request: Request,
    _actor: Annotated[Operator, Depends(require_operator)],
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0)] = 0,
    include_offline: bool = False,
    operator_id: uuid.UUID | None = None,
    tickets_limit: Annotated[int, Query(ge=1, le=100)] = 20,
    tickets_offset: Annotated[int, Query(ge=0)] = 0,
    search: str | None = None,
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session:
        return await TeamRepository().overview(
            session,
            limit=limit,
            offset=offset,
            include_offline=include_offline,
            operator_id=operator_id,
            tickets_limit=tickets_limit,
            tickets_offset=tickets_offset,
            search=search,
        )


@router.get("/{operator_id}/stats")
async def team_stats(
    operator_id: uuid.UUID,
    request: Request,
    _actor: Annotated[Operator, Depends(require_operator)],
    period: Annotated[TeamPeriod, Depends(team_period)],
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session:
        result = await TeamRepository().stats(session, operator_id, period)
        result["period"]["timezone"] = "UTC+3"
        return result


@router.get("/{operator_id}/reviews")
async def team_reviews(
    operator_id: uuid.UUID,
    request: Request,
    _actor: Annotated[Operator, Depends(require_operator)],
    period: Annotated[TeamPeriod, Depends(team_period)],
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
    max_score: Annotated[int | None, Query(ge=1, le=5)] = None,
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session:
        result = await TeamRepository().reviews(
            session,
            operator_id,
            period,
            limit=limit,
            offset=offset,
            max_score=max_score,
        )
        result["period"]["timezone"] = "UTC+3"
        return result
