import uuid
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import String, func, literal, or_, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import Select

from app.models import Message, Operator, Tag, Ticket, TicketStatus, TicketTag, User, UserIdentity


@dataclass(frozen=True)
class HistoryFilters:
    user_id: uuid.UUID | None = None
    exclude_ticket_id: uuid.UUID | None = None
    status: TicketStatus | None = None
    assignee_id: uuid.UUID | None = None
    unassigned_only: bool = False
    category_id: uuid.UUID | None = None
    tag: str | None = None
    created_from: datetime | None = None
    created_to: datetime | None = None
    user: str | None = None
    q: str | None = None
    text: str | None = None


def ticket_query(filters: HistoryFilters) -> Select[Ticket]:
    stmt = select(Ticket)
    for column, value in (
        (Ticket.user_id, filters.user_id), (Ticket.status, filters.status),
        (Ticket.assignee_id, filters.assignee_id), (Ticket.category_id, filters.category_id),
    ):
        if value is not None:
            stmt = stmt.where(column == value)
    if filters.exclude_ticket_id is not None:
        stmt = stmt.where(Ticket.id != filters.exclude_ticket_id)
    if filters.unassigned_only:
        stmt = stmt.where(Ticket.assignee_id.is_(None))
    if filters.created_from is not None:
        stmt = stmt.where(Ticket.created_at >= filters.created_from)
    if filters.created_to is not None:
        stmt = stmt.where(Ticket.created_at < filters.created_to)
    if filters.user:
        try:
            user_id = uuid.UUID(filters.user)
        except ValueError:
            identity = select(UserIdentity.user_id).where(
                func.lower(UserIdentity.external_user_name).contains(filters.user, autoescape=True)
            )
            users = select(User.id).where(or_(
                User.id.in_(identity),
                *(func.lower(column).contains(filters.user, autoescape=True) for column in (
                    User.display_name, User.email, User.ad_info["full_name"].astext,
                    User.ad_info["login"].astext, User.ad_info["email"].astext,
                )),
            ))
            stmt = stmt.where(Ticket.user_id.in_(users))
        else:
            stmt = stmt.where(Ticket.user_id == user_id)
    if filters.q:
        if len(filters.q) == 32:
            stmt = stmt.where(Ticket.id == uuid.UUID(filters.q))
        else:
            stmt = stmt.where(
                func.replace(func.cast(Ticket.id, String), "-", "").startswith(filters.q)
            )
    if filters.text:
        stmt = stmt.where(Ticket.conversation_id.in_(select(Message.conversation_id).where(
            func.lower(Message.text).contains(filters.text, autoescape=True)
        )))
    if filters.tag:
        stmt = stmt.where(Ticket.id.in_(
            select(TicketTag.ticket_id).join(Tag, Tag.id == TicketTag.tag_id)
            .where(func.lower(Tag.name) == filters.tag)
        ))
    return stmt.order_by(Ticket.created_at.desc(), Ticket.id.desc())


class HistoryRepository:
    async def tickets(
        self, session: AsyncSession, filters: HistoryFilters, *, limit: int,
        before: tuple[datetime, uuid.UUID] | None = None,
    ) -> list[Ticket]:
        stmt = ticket_query(filters)
        if before is not None:
            stmt = stmt.where(
                tuple_(Ticket.created_at, Ticket.id)
                < tuple_(literal(before[0]), literal(before[1]))
            )
        return list(await session.scalars(stmt.limit(limit)))

    async def operators(
        self, session: AsyncSession, *, q: str | None, limit: int,
        after: uuid.UUID | None = None,
    ) -> list[Operator]:
        stmt = select(Operator).order_by(Operator.id)
        if q:
            stmt = stmt.where(or_(
                func.lower(Operator.display_name).contains(q, autoescape=True),
                func.lower(Operator.email).contains(q, autoescape=True),
            ))
        if after is not None:
            stmt = stmt.where(Operator.id > after)
        return list(await session.scalars(stmt.limit(limit)))
