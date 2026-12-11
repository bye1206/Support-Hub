"""Operator profile persistence (stage 7)."""

import uuid

from sqlalchemy import func, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Operator, OperatorRole, PresenceStatus, Ticket, TicketStatus


class OperatorRepository:
    async def get(
        self, session: AsyncSession, operator_id: uuid.UUID
    ) -> Operator | None:
        return await session.get(Operator, operator_id)

    async def get_by_email(self, session: AsyncSession, email: str) -> Operator | None:
        stmt = select(Operator).where(Operator.email == email)
        return (await session.scalars(stmt)).first()

    async def get_or_create_by_email(
        self,
        session: AsyncSession,
        *,
        email: str,
        display_name: str | None = None,
        keycloak_sub: str | None = None,
    ) -> Operator:
        """Auto-provision the operator profile on first sign-in (P-22).

        Dev mode: identity = email from the authenticated request; Keycloak
        mode (pass 2): email + sub from the verified token. Race-safe."""
        existing = await self.get_by_email(session, email)
        if existing is not None:
            return existing
        operator = Operator(
            email=email,
            display_name=display_name,
            keycloak_sub=keycloak_sub,
            role=OperatorRole.OPERATOR,
            is_active=True,
        )
        try:
            async with session.begin_nested():
                session.add(operator)
                await session.flush()
        except IntegrityError:
            existing = await self.get_by_email(session, email)
            if existing is None:
                raise
            return existing
        return operator

    async def list_active(self, session: AsyncSession) -> list[Operator]:
        stmt = select(Operator).where(Operator.is_active.is_(True))
        return list((await session.scalars(stmt)).all())

    async def least_loaded_active(self, session: AsyncSession) -> Operator | None:
        """Active operator with the fewest non-closed assigned tickets.
        Equal load is broken by login (email, case-insensitive), then id.
        Operators who reached their max_active_tickets limit are skipped."""
        load = (
            select(Ticket.assignee_id.label("assignee_id"), func.count().label("load"))
            .where(
                Ticket.assignee_id.is_not(None),
                Ticket.status.not_in((TicketStatus.RESOLVED, TicketStatus.CLOSED)),
            )
            .group_by(Ticket.assignee_id)
            .subquery()
        )
        stmt = (
            select(Operator)
            .outerjoin(load, load.c.assignee_id == Operator.id)
            .where(
                Operator.is_active.is_(True),
                Operator.presence_status == PresenceStatus.ACTIVE,
                func.coalesce(load.c.load, 0) < Operator.max_active_tickets,
            )
            .order_by(
                func.coalesce(load.c.load, 0), func.lower(Operator.email), Operator.id
            )
            .limit(1)
        )
        return (await session.scalars(stmt)).first()

    async def lock(
        self, session: AsyncSession, operator_id: uuid.UUID
    ) -> Operator | None:
        return await session.scalar(
            select(Operator)
            .where(Operator.id == operator_id)
            .with_for_update(nowait=True, key_share=True)
            .execution_options(populate_existing=True)
        )

    async def active_loads(self, session: AsyncSession) -> list[tuple[Operator, int]]:
        load = (
            select(Ticket.assignee_id, func.count().label("load"))
            .where(
                Ticket.assignee_id.is_not(None),
                Ticket.status.not_in((TicketStatus.RESOLVED, TicketStatus.CLOSED)),
            )
            .group_by(Ticket.assignee_id)
            .subquery()
        )
        rows = await session.execute(
            select(Operator, func.coalesce(load.c.load, 0))
            .outerjoin(load, load.c.assignee_id == Operator.id)
            .where(
                Operator.is_active.is_(True),
                Operator.presence_status == PresenceStatus.ACTIVE,
            )
            .execution_options(populate_existing=True)
        )
        return [(operator, int(count)) for operator, count in rows]

    async def set_presence(
        self,
        session: AsyncSession,
        operator_id: uuid.UUID,
        *,
        status: PresenceStatus,
    ) -> None:
        """Update the presence status and reset its timer; plain writes."""
        await session.execute(
            update(Operator)
            .where(Operator.id == operator_id)
            .values(presence_status=status, presence_since=text("now()"))
        )

    async def team_overview(self, session: AsyncSession) -> list[Operator]:
        """All active operators (any presence) for the team panel."""
        stmt = (
            select(Operator)
            .where(Operator.is_active.is_(True))
            .order_by(Operator.created_at, Operator.id)
        )
        return list((await session.scalars(stmt)).all())
