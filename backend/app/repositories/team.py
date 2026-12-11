import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import SQLColumnExpression, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from app.errors import ApiError
from app.models import (
    Conversation,
    Operator,
    OperatorPresenceLog,
    PresenceStatus,
    Ticket,
    TicketHistoryKind,
    TicketRating,
    TicketStatusHistory,
    User,
    UserIdentity,
)
from app.repositories.tags import TagRepository


@dataclass(frozen=True)
class TeamPeriod:
    period: str
    start: datetime | None = None
    end: datetime | None = None

    def view(self) -> dict[str, Any]:
        return {
            "period": self.period,
            "from": self.start.isoformat() if self.start else None,
            "to": self.end.isoformat() if self.end else None,
            "timezone": "UTC",
        }

    def filters(self, column: SQLColumnExpression[datetime]) -> list[ColumnElement[bool]]:
        if self.start is None or self.end is None:
            return []
        return [column >= self.start, column < self.end]


def _page(items: list[Any], total: int, limit: int, offset: int) -> dict[str, Any]:
    return {
        "items": items,
        "total": total,
        "limit": limit,
        "offset": offset,
        "has_more": offset + len(items) < total,
    }


def _user_columns() -> tuple[ColumnElement[str], ColumnElement[str]]:
    identity_login = (
        select(UserIdentity.external_user_name)
        .where(
            UserIdentity.user_id == User.id,
            UserIdentity.external_user_name.is_not(None),
            UserIdentity.external_user_name != "",
        )
        .order_by(UserIdentity.id)
        .limit(1)
        .correlate(User)
        .scalar_subquery()
    )
    return (
        func.coalesce(
            func.nullif(User.ad_info["full_name"].astext, ""), func.nullif(User.display_name, "")
        ),
        func.coalesce(func.nullif(User.ad_info["login"].astext, ""), identity_login),
    )


class TeamRepository:
    async def require_operator(self, session: AsyncSession, operator_id: uuid.UUID) -> Operator:
        operator = await session.get(Operator, operator_id)
        if operator is None:
            raise ApiError(code="NOT_FOUND", message="Operator not found", status_code=404)
        return operator

    async def overview(
        self,
        session: AsyncSession,
        *,
        limit: int,
        offset: int,
        include_offline: bool,
        operator_id: uuid.UUID | None,
        tickets_limit: int,
        tickets_offset: int,
        search: str | None,
    ) -> dict[str, Any]:
        filters: list[ColumnElement[bool]] = [Operator.is_active.is_(True)]
        if not include_offline:
            filters.append(Operator.presence_status != PresenceStatus.OFFLINE)
        if operator_id is not None:
            filters.append(Operator.id == operator_id)
        if search is not None:
            filters.append(
                or_(
                    Operator.display_name.icontains(search, autoescape=True),
                    Operator.email.icontains(search, autoescape=True),
                )
            )
        total = (
            await session.scalar(select(func.count()).select_from(Operator).where(*filters)) or 0
        )
        operators = list(
            await session.scalars(
                select(Operator)
                .where(*filters)
                .order_by(
                    func.lower(func.coalesce(Operator.display_name, Operator.email)), Operator.id
                )
                .limit(limit)
                .offset(offset)
            )
        )
        if not operators:
            return _page([], total, limit, offset)
        ids = [operator.id for operator in operators]
        active = [Ticket.assignee_id.in_(ids), Ticket.status.not_in(("RESOLVED", "CLOSED"))]
        counts = {
            assignee_id: count
            for assignee_id, count in (
                await session.execute(
                    select(Ticket.assignee_id, func.count())
                    .where(*active)
                    .group_by(Ticket.assignee_id)
                )
            ).all()
        }
        ratings = {
            row[0]: (round(float(row[1]), 2), row[2])
            for row in await session.execute(
                select(TicketRating.operator_id, func.avg(TicketRating.score), func.count())
                .where(TicketRating.operator_id.in_(ids))
                .group_by(TicketRating.operator_id)
            )
        }
        ranked = (
            select(
                Ticket.id.label("ticket_id"),
                func.row_number()
                .over(
                    partition_by=Ticket.assignee_id,
                    order_by=(
                        Conversation.updated_at.desc(),
                        Ticket.created_at.desc(),
                        Ticket.id.desc(),
                    ),
                )
                .label("position"),
            )
            .join(Conversation, Conversation.id == Ticket.conversation_id)
            .where(*active)
            .subquery()
        )
        rows = await session.execute(
            select(Ticket, Conversation.updated_at, *_user_columns())
            .join(ranked, ranked.c.ticket_id == Ticket.id)
            .join(Conversation, Conversation.id == Ticket.conversation_id)
            .outerjoin(User, User.id == Ticket.user_id)
            .where(
                ranked.c.position > tickets_offset,
                ranked.c.position <= tickets_offset + tickets_limit,
            )
            .order_by(Ticket.assignee_id, ranked.c.position)
        )
        tickets = rows.all()
        tags = await TagRepository().map_for_tickets(session, [row[0].id for row in tickets])
        pending_ids = {row[0].pending_assignee_id for row in tickets
                       if row[0].pending_assignee_id is not None}
        pending_names = {
            operator_id: name or email
            for operator_id, name, email in await session.execute(
                select(Operator.id, Operator.display_name, Operator.email)
                .where(Operator.id.in_(pending_ids))
            )
        } if pending_ids else {}
        grouped: dict[uuid.UUID, list[dict[str, Any]]] = {}
        for ticket, activity, user_name, user_login in tickets:
            assert ticket.assignee_id is not None
            grouped.setdefault(ticket.assignee_id, []).append(
                {
                    "ticket_id": str(ticket.id),
                    "conversation_id": str(ticket.conversation_id),
                    "user_id": str(ticket.user_id),
                    "user_name": user_name,
                    "user_login": user_login,
                    "status": str(ticket.status),
                    "priority": ticket.priority,
                    "pending_assignee_id": (
                        str(ticket.pending_assignee_id) if ticket.pending_assignee_id else None
                    ),
                    "pending_assignee_name": (
                        pending_names.get(ticket.pending_assignee_id)
                        if ticket.pending_assignee_id else None
                    ),
                    "tags": [tag.name for tag in tags.get(ticket.id, [])],
                    "created_at": ticket.created_at.isoformat(),
                    "updated_at": ticket.updated_at.isoformat(),
                    "last_activity_at": activity.isoformat(),
                    "sla_deadline": ticket.sla_deadline.isoformat()
                    if ticket.sla_deadline
                    else None,
                    "sla_breached_at": (
                        ticket.sla_breached_at.isoformat() if ticket.sla_breached_at else None
                    ),
                }
            )
        return _page(
            [
                {
                    "operator": {
                        "operator_id": str(operator.id),
                        "display_name": operator.display_name,
                        "email": operator.email,
                        "role": str(operator.role),
                        "presence_status": str(operator.presence_status),
                        "presence_since": operator.presence_since.isoformat(),
                        "open_tickets": counts.get(operator.id, 0),
                        "max_active_tickets": operator.max_active_tickets,
                        "avg_rating": ratings.get(operator.id, (None, 0))[0],
                        "ratings_count": ratings.get(operator.id, (None, 0))[1],
                    },
                    "tickets": _page(
                        grouped.get(operator.id, []),
                        counts.get(operator.id, 0),
                        tickets_limit,
                        tickets_offset,
                    ),
                }
                for operator in operators
            ],
            total,
            limit,
            offset,
        )

    async def stats(
        self,
        session: AsyncSession,
        operator_id: uuid.UUID,
        period: TeamPeriod,
    ) -> dict[str, Any]:
        operator = await self.require_operator(session, operator_id)
        chats = (
            await session.scalar(
                select(func.count())
                .select_from(Ticket)
                .where(
                    Ticket.assignee_id == operator_id,
                    Ticket.status.in_(("RESOLVED", "CLOSED")),
                    *period.filters(Ticket.updated_at),
                )
            )
            or 0
        )
        avg, ratings_count, reviews_count = (
            await session.execute(
                select(
                    func.avg(TicketRating.score),
                    func.count(),
                    func.count(func.nullif(TicketRating.review_text, "")),
                ).where(
                    TicketRating.operator_id == operator_id,
                    *period.filters(TicketRating.created_at),
                )
            )
        ).one()
        sla = (
            await session.scalar(
                select(func.count())
                .select_from(TicketStatusHistory)
                .join(Ticket, Ticket.id == TicketStatusHistory.ticket_id)
                .where(
                    Ticket.assignee_id == operator_id,
                    TicketStatusHistory.kind == TicketHistoryKind.SLA_BREACHED,
                    *period.filters(TicketStatusHistory.changed_at),
                )
            )
            or 0
        )
        now = datetime.now(UTC)
        high = min(now, period.end) if period.end else now
        start = OperatorPresenceLog.started_at
        low = func.greatest(start, period.start) if period.start else start
        overlap = [OperatorPresenceLog.operator_id == operator_id, start < high]
        if period.start:
            overlap.append(OperatorPresenceLog.ended_at > period.start)
        seconds = func.greatest(
            0, func.extract("epoch", func.least(OperatorPresenceLog.ended_at, high) - low)
        )
        durations = {status.value: 0.0 for status in PresenceStatus}
        for status, duration in await session.execute(
            select(OperatorPresenceLog.status, func.sum(seconds))
            .where(*overlap)
            .group_by(OperatorPresenceLog.status)
        ):
            if status in durations:
                durations[status] = float(duration)
        if operator.presence_since is not None:
            current_start = (
                max(operator.presence_since, period.start)
                if period.start
                else (operator.presence_since)
            )
            durations[str(operator.presence_status)] += max(
                0.0, (high - current_start).total_seconds()
            )
        return {
            "operator_id": str(operator_id),
            "period": period.view(),
            "chats": chats,
            "avg_rating": round(float(avg), 2) if avg is not None else None,
            "ratings_count": ratings_count,
            "reviews_count": reviews_count,
            "sla_breached": sla,
            "presence_seconds": durations,
        }

    async def reviews(
        self,
        session: AsyncSession,
        operator_id: uuid.UUID,
        period: TeamPeriod,
        *,
        limit: int,
        offset: int,
        max_score: int | None,
    ) -> dict[str, Any]:
        await self.require_operator(session, operator_id)
        filters = [
            TicketRating.operator_id == operator_id,
            *period.filters(TicketRating.created_at),
        ]
        if max_score is not None:
            filters.append(TicketRating.score <= max_score)
        total = (
            await session.scalar(select(func.count()).select_from(TicketRating).where(*filters))
            or 0
        )
        rows = await session.execute(
            select(TicketRating, Ticket, *_user_columns())
            .join(Ticket, Ticket.id == TicketRating.ticket_id)
            .outerjoin(User, User.id == Ticket.user_id)
            .where(*filters)
            .order_by(TicketRating.created_at.desc(), TicketRating.id.desc())
            .limit(limit)
            .offset(offset)
        )
        items = [
            {
                "rating_id": str(rating.id),
                "ticket_id": str(ticket.id),
                "conversation_id": str(ticket.conversation_id),
                "user_id": str(ticket.user_id),
                "user_name": user_name,
                "user_login": user_login,
                "score": rating.score,
                "review": rating.review_text,
                "target": rating.target,
                "created_at": rating.created_at.isoformat(),
                "reviewed_at": rating.reviewed_at.isoformat() if rating.reviewed_at else None,
            }
            for rating, ticket, user_name, user_login in rows
        ]
        return {
            "operator_id": str(operator_id),
            "period": period.view(),
            **_page(items, total, limit, offset),
        }
