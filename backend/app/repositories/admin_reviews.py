import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import DateTime, String, case, cast, func, literal, or_, select, tuple_, union_all
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import ColumnElement, Select

from app.models import Operator, Ticket, TicketRating, User, UserIdentity, UserInteractionRating


@dataclass(frozen=True)
class ReviewFilters:
    direction: str = "all"
    created_from: datetime | None = None
    created_to: datetime | None = None
    min_score: int | None = None
    max_score: int | None = None
    has_text: bool | None = None
    operator_id: uuid.UUID | None = None
    user: str | None = None
    ticket_id: uuid.UUID | None = None
    target: str | None = None


def nonblank(column: Any) -> ColumnElement[bool]:
    return func.coalesce(column, "").op("~")(r"[^\s]")


def review_query(filters: ReviewFilters) -> Select[Any]:
    support = select(
        literal("support").label("direction"), TicketRating.id.label("source_id"),
        TicketRating.ticket_id, TicketRating.score, TicketRating.review_text.label("comment"),
        TicketRating.created_at, TicketRating.reviewed_at, TicketRating.operator_id,
        case((TicketRating.target.in_(("AI", "OPERATOR")), TicketRating.target),
             else_="unknown").label("target"),
    )
    interaction = select(
        literal("interaction").label("direction"),
        UserInteractionRating.ticket_id.label("source_id"), UserInteractionRating.ticket_id,
        UserInteractionRating.score, UserInteractionRating.comment,
        UserInteractionRating.created_at,
        cast(literal(None), DateTime(timezone=True)).label("reviewed_at"),
        UserInteractionRating.author_id.label("operator_id"),
        cast(literal(None), String).label("target"),
    )
    source = union_all(support, interaction).subquery()
    stmt = select(source, Ticket.conversation_id, Ticket.user_id).join(
        Ticket, Ticket.id == source.c.ticket_id,
    )
    for column, value in (
        (source.c.direction, filters.direction if filters.direction != "all" else None),
        (source.c.operator_id, filters.operator_id), (source.c.ticket_id, filters.ticket_id),
        (source.c.target, filters.target),
    ):
        if value is not None:
            stmt = stmt.where(column == value)
    if filters.created_from is not None:
        stmt = stmt.where(source.c.created_at >= filters.created_from)
    if filters.created_to is not None:
        stmt = stmt.where(source.c.created_at < filters.created_to)
    if filters.min_score is not None:
        stmt = stmt.where(source.c.score >= filters.min_score)
    if filters.max_score is not None:
        stmt = stmt.where(source.c.score <= filters.max_score)
    if filters.has_text is not None:
        stmt = stmt.where(nonblank(source.c.comment) == filters.has_text)
    if filters.user:
        try:
            user_id = uuid.UUID(filters.user)
        except ValueError:
            identities = select(UserIdentity.user_id).where(
                func.lower(UserIdentity.external_user_name).contains(filters.user, autoescape=True),
            )
            users = select(User.id).where(or_(
                User.id.in_(identities),
                *(func.lower(column).contains(filters.user, autoescape=True) for column in (
                    User.display_name, User.email, User.ad_info["full_name"].astext,
                    User.ad_info["login"].astext, User.ad_info["email"].astext,
                )),
            ))
            stmt = stmt.where(Ticket.user_id.in_(users))
        else:
            stmt = stmt.where(Ticket.user_id == user_id)
    return stmt


class AdminReviewRepository:
    async def page(
        self, session: AsyncSession, filters: ReviewFilters, *, limit: int,
        before: tuple[datetime, str, uuid.UUID] | None = None,
    ) -> list[dict[str, Any]]:
        source = review_query(filters).subquery()
        stmt = select(source)
        if before is not None:
            stmt = stmt.where(tuple_(source.c.created_at, source.c.direction, source.c.source_id)
                              < tuple_(literal(before[0]), literal(before[1]), literal(before[2])))
        page = stmt.order_by(
            source.c.created_at.desc(), source.c.direction.desc(), source.c.source_id.desc(),
        ).limit(limit).subquery()
        identity_login = (
            select(UserIdentity.external_user_name).where(
                UserIdentity.user_id == page.c.user_id,
                nonblank(UserIdentity.external_user_name),
            ).order_by(UserIdentity.created_at, UserIdentity.id)
            .limit(1).correlate(page).scalar_subquery()
        )
        enriched = select(
            page,
            func.coalesce(func.nullif(User.ad_info["full_name"].astext, ""),
                          func.nullif(User.display_name, "")).label("user_name"),
            func.coalesce(func.nullif(User.ad_info["login"].astext, ""),
                          identity_login).label("user_login"),
            Operator.display_name.label("operator_name"),
        ).outerjoin(User, User.id == page.c.user_id).outerjoin(
            Operator, Operator.id == page.c.operator_id,
        ).order_by(page.c.created_at.desc(), page.c.direction.desc(), page.c.source_id.desc())
        return [dict(row) for row in (await session.execute(enriched)).mappings()]

    async def summary(
        self, session: AsyncSession, filters: ReviewFilters,
    ) -> dict[str, dict[str, Any]]:
        source = review_query(filters).subquery()
        rows = await session.execute(select(
            source.c.direction, func.count().label("count"),
            func.avg(source.c.score).label("average"),
            func.count().filter(nonblank(source.c.comment)).label("with_text"),
        ).group_by(source.c.direction))
        result: dict[str, dict[str, Any]] = {
            direction: {"count": 0, "average": None, "with_text": 0}
            for direction in ("support", "interaction")
        }
        for row in rows.mappings():
            result[row["direction"]] = {
                "count": row["count"],
                "average": float(row["average"]) if row["average"] is not None else None,
                "with_text": row["with_text"],
            }
        return result
