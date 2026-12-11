import uuid

from sqlalchemy import case, inspect, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Conversation, Ticket, TicketStatus


class RoutingRepository:
    batch_size = 64

    async def expected_version(
        self, session: AsyncSession, ticket_id: uuid.UUID
    ) -> int | None:
        ticket = await session.get(Ticket, ticket_id)
        if ticket is None:
            return None
        if "state_version" in inspect(ticket).unloaded:
            await session.refresh(ticket, attribute_names=["state_version"])
        return ticket.state_version

    async def lock_ticket(
        self, session: AsyncSession, ticket_id: uuid.UUID
    ) -> Ticket | None:
        conversation = await session.scalar(
            select(Conversation)
            .join(Ticket, Ticket.conversation_id == Conversation.id)
            .where(Ticket.id == ticket_id)
            .with_for_update(of=Conversation, nowait=True, key_share=True)
            .execution_options(populate_existing=True)
        )
        if conversation is None:
            return None
        return await session.scalar(
            select(Ticket)
            .where(Ticket.id == ticket_id)
            .with_for_update(nowait=True, key_share=True)
            .execution_options(populate_existing=True)
        )

    async def candidates(
        self,
        session: AsyncSession,
        *,
        limit: int = 64,
        pending_for: uuid.UUID | None = None,
        assigned_to: uuid.UUID | None = None,
    ) -> list[uuid.UUID]:
        stmt = select(Ticket.id).where(
            Ticket.status.not_in((TicketStatus.RESOLVED, TicketStatus.CLOSED))
        )
        if pending_for is not None:
            stmt = stmt.where(Ticket.pending_assignee_id == pending_for)
        elif assigned_to is not None:
            stmt = stmt.where(Ticket.assignee_id == assigned_to)
        else:
            rank = case(
                (Ticket.priority == "URGENT", 3),
                (Ticket.priority == "HIGH", 2),
                (Ticket.priority == "NORMAL", 1),
                else_=0,
            )
            stmt = stmt.where(
                Ticket.assignee_id.is_(None), Ticket.status != TicketStatus.AI_PROCESSING
            ).order_by(rank.desc())
        stmt = stmt.order_by(Ticket.created_at, Ticket.id).limit(min(limit, self.batch_size))
        return list(await session.scalars(stmt))
