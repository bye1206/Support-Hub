import uuid
from datetime import datetime

from sqlalchemy import false, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from app.models import (
    Operator,
    Ticket,
    TicketHistoryKind,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
)

TERMINAL = (TicketStatus.RESOLVED.value, TicketStatus.CLOSED.value)


async def rating_summary(
    session: AsyncSession, *clauses: ColumnElement[bool],
) -> tuple[int, float | None]:
    count, average = (await session.execute(
        select(func.count(), func.avg(TicketRating.score))
        .select_from(TicketRating).where(*clauses)
    )).one()
    return count, round(float(average), 2) if average is not None else None


async def operator_statistics(
    session: AsyncSession, bounds: tuple[datetime, datetime] | None,
    *, summary_only: bool = False,
) -> list[dict[str, object]]:
    day_clause = (
        (Ticket.updated_at >= bounds[0]) & (Ticket.updated_at < bounds[1])
        if bounds is not None else false()
    )
    dialogs = (
        select(
            Ticket.assignee_id.label("operator_id"),
            func.count().label("total"),
            func.count().filter(day_clause).label("day"),
        )
        .where(Ticket.status.in_(TERMINAL), Ticket.assignee_id.is_not(None))
        .group_by(Ticket.assignee_id).subquery()
    )
    ratings = (
        select(
            TicketRating.operator_id,
            func.count().label("count"),
            func.avg(TicketRating.score).label("average"),
        )
        .where(TicketRating.operator_id.is_not(None))
        .group_by(TicketRating.operator_id).subquery()
    )
    breaches = (
        select(Ticket.assignee_id.label("operator_id"), func.count().label("count"))
        .select_from(TicketStatusHistory)
        .join(Ticket, Ticket.id == TicketStatusHistory.ticket_id)
        .where(
            TicketStatusHistory.kind == TicketHistoryKind.SLA_BREACHED.value,
            Ticket.assignee_id.is_not(None),
        )
        .group_by(Ticket.assignee_id).subquery()
    )
    summaries = await session.execute(
        select(
            Operator.id, Operator.display_name, Operator.email,
            dialogs.c.total, dialogs.c.day,
            ratings.c.count, ratings.c.average, breaches.c.count,
        )
        .outerjoin(dialogs, dialogs.c.operator_id == Operator.id)
        .outerjoin(ratings, ratings.c.operator_id == Operator.id)
        .outerjoin(breaches, breaches.c.operator_id == Operator.id)
        .order_by(Operator.display_name)
    )
    review_map: dict[uuid.UUID, list[dict[str, object]]] = {}
    if not summary_only:
        rows = await session.stream(
            select(
                Operator.id, TicketRating.score,
                TicketRating.review_text, TicketRating.created_at,
            )
            .join(Operator, Operator.id == TicketRating.operator_id)
            .order_by(TicketRating.created_at.desc())
            .execution_options(yield_per=1000)
        )
        async for operator_id, score, review, created_at in rows:
            review_map.setdefault(operator_id, []).append({
                "score": score, "review": review, "created_at": created_at.isoformat(),
            })
    return [
        {
            "operator_id": str(operator_id),
            "name": name or email,
            "email": email,
            "dialogs_total": total or 0,
            "dialogs_day": day or 0,
            "avg_rating": round(float(average), 2) if average is not None else None,
            "ratings_count": count or 0,
            "sla_breached": breached or 0,
            "ratings": review_map.get(operator_id, []),
        }
        for operator_id, name, email, total, day, count, average, breached in summaries
    ]
