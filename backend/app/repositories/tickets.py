"""Ticket persistence, including P-04 routing queries and optimistic status changes."""

import uuid
from datetime import UTC, datetime

from sqlalchemy import String, and_, case, desc, exists, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from app.domain.exceptions import StateConflict
from app.models import (
    Conversation,
    ConversationSession,
    DialogParticipant,
    Message,
    SessionStatus,
    Tag,
    Ticket,
    TicketHistoryKind,
    TicketStatus,
    TicketStatusHistory,
    TicketTag,
    User,
    UserIdentity,
)
from app.repositories.messages import MessageRepository


class TicketRepository:
    async def create(
        self,
        session: AsyncSession,
        *,
        conversation_id: uuid.UUID,
        user_id: uuid.UUID,
        status: TicketStatus = TicketStatus.NEW,
    ) -> Ticket:
        ticket = Ticket(
            conversation_id=conversation_id, user_id=user_id, status=status
        )
        session.add(ticket)
        await session.flush()
        return ticket

    async def list_for_user(
        self, session: AsyncSession, user_id: uuid.UUID, *, limit: int = 20,
        offset: int = 0, exclude_ticket_id: uuid.UUID | None = None,
    ) -> list[Ticket]:
        """Recent ticket history for the operator customer card (docs/06 §5)."""
        stmt = (
            select(Ticket)
            .where(Ticket.user_id == user_id)
            .order_by(desc(Ticket.updated_at), desc(Ticket.created_at), desc(Ticket.id))
            .limit(limit)
            .offset(offset)
        )
        if exclude_ticket_id is not None:
            stmt = stmt.where(Ticket.id != exclude_ticket_id)
        return list((await session.scalars(stmt)).all())

    async def get_last_for_user(
        self, session: AsyncSession, user_id: uuid.UUID
    ) -> Ticket | None:
        """The user's most recent ticket (P-04 routes by it)."""
        stmt = (
            select(Ticket)
            .join(Conversation, Conversation.id == Ticket.conversation_id)
            .where(Ticket.user_id == user_id)
            .order_by(desc(Conversation.created_at), desc(Ticket.created_at))
            .limit(1)
        )
        return (await session.scalars(stmt)).first()

    async def get(
        self, session: AsyncSession, ticket_id: uuid.UUID
    ) -> Ticket | None:
        return await session.get(Ticket, ticket_id)

    async def get_by_conversation(
        self, session: AsyncSession, conversation_id: uuid.UUID
    ) -> Ticket | None:
        """One ticket per conversation (D-005): UNIQUE(conversation_id)."""
        stmt = select(Ticket).where(Ticket.conversation_id == conversation_id).limit(1)
        return (await session.scalars(stmt)).first()

    async def change_status(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        to_status: TicketStatus,
        expected_state_version: int,
    ) -> int:
        """Optimistic status update; returns the new state_version (G-11 base)."""
        result = await session.execute(
            update(Ticket)
            .where(
                Ticket.id == ticket_id,
                Ticket.state_version == expected_state_version,
            )
            .values(
                status=to_status, state_version=Ticket.state_version + 1
            )
            .returning(Ticket.state_version)
        )
        new_version = result.scalar_one_or_none()
        if new_version is None:
            raise StateConflict(f"Ticket {ticket_id} changed concurrently")
        return int(new_version)

    # --- Status history + SLA (owner request 2026-11-19) ----------------

    async def add_history(
        self,
        session: AsyncSession,
        *,
        ticket_id: uuid.UUID,
        kind: TicketHistoryKind,
        from_status: str | None = None,
        to_status: str | None = None,
        changed_at: datetime | None = None,
        sla_deadline: datetime | None = None,
        sla_outcome: str | None = None,
    ) -> TicketStatusHistory:
        event = TicketStatusHistory(
            ticket_id=ticket_id,
            kind=kind,
            from_status=from_status,
            to_status=to_status,
            changed_at=changed_at or datetime.now(UTC),
            sla_deadline=sla_deadline,
            sla_outcome=sla_outcome,
        )
        session.add(event)
        await session.flush()
        return event

    async def list_history(
        self, session: AsyncSession, ticket_id: uuid.UUID
    ) -> list[TicketStatusHistory]:
        rows = await session.scalars(
            select(TicketStatusHistory)
            .where(TicketStatusHistory.ticket_id == ticket_id)
            .order_by(TicketStatusHistory.changed_at, TicketStatusHistory.id)
        )
        return list(rows)

    async def set_sla_deadline(
        self, session: AsyncSession, ticket_id: uuid.UUID, deadline: datetime
    ) -> None:
        """(Re)arm the operator reply clock; clears any past breach."""
        await session.execute(
            update(Ticket)
            .where(Ticket.id == ticket_id)
            .values(sla_deadline=deadline, sla_breached_at=None)
        )
        await self.add_history(
            session, ticket_id=ticket_id, kind=TicketHistoryKind.SLA_ARMED,
            sla_deadline=deadline, sla_outcome="armed",
        )

    async def clear_sla(
        self, session: AsyncSession, ticket_id: uuid.UUID, *,
        reply_at: datetime | None = None, record: bool = True,
    ) -> None:
        deadline = await session.scalar(
            select(Ticket.sla_deadline).where(Ticket.id == ticket_id).with_for_update()
        )
        if deadline is not None and record:
            if reply_at is None:
                kind, outcome = TicketHistoryKind.SLA_STOPPED, "stopped"
            elif reply_at <= deadline:
                kind, outcome = TicketHistoryKind.SLA_MET, "on_time"
            else:
                kind, outcome = TicketHistoryKind.SLA_REPLY, "late"
            await self.add_history(
                session, ticket_id=ticket_id, kind=kind, changed_at=reply_at,
                sla_deadline=deadline, sla_outcome=outcome,
            )
        await session.execute(
            update(Ticket)
            .where(Ticket.id == ticket_id)
            .values(sla_deadline=None, sla_breached_at=None)
        )

    async def mark_sla_breached(
        self, session: AsyncSession, ticket_id: uuid.UUID, at: datetime,
        *, observed_deadline: datetime,
    ) -> bool:
        """Flag the breach once (idempotent); returns True when it changed."""
        result = await session.execute(
            update(Ticket)
            .where(
                Ticket.id == ticket_id,
                Ticket.status == TicketStatus.OPEN,
                Ticket.sla_breached_at.is_(None),
                Ticket.sla_deadline == observed_deadline,
                Ticket.sla_deadline < at,
            )
            .values(sla_breached_at=at)
        )
        marked = bool(getattr(result, "rowcount", 0))
        if marked:
            await self.add_history(
                session, ticket_id=ticket_id, kind=TicketHistoryKind.SLA_BREACHED,
                changed_at=at, sla_deadline=observed_deadline, sla_outcome="breached",
            )
        return marked

    async def list_overdue_sla(
        self, session: AsyncSession, now: datetime
    ) -> list[Ticket]:
        rows = await session.scalars(
            select(Ticket).where(
                Ticket.status == TicketStatus.OPEN,
                Ticket.sla_breached_at.is_(None),
                Ticket.sla_deadline.is_not(None),
                Ticket.sla_deadline < now,
            )
        )
        return list(rows)

    @staticmethod
    def queue_groups(operator_id: uuid.UUID) -> dict[str, ColumnElement[bool]]:
        working = and_(
            Ticket.assignee_id == operator_id,
            Ticket.status.in_((TicketStatus.NEW, TicketStatus.OPEN)),
        )
        waiting = and_(
            Ticket.assignee_id == operator_id, Ticket.status == TicketStatus.PENDING_USER
        )
        invited = and_(
            or_(Ticket.assignee_id.is_(None), Ticket.assignee_id != operator_id),
            exists(select(DialogParticipant.id).where(
                DialogParticipant.conversation_id == Ticket.conversation_id,
                DialogParticipant.operator_id == operator_id,
                DialogParticipant.left_at.is_(None),
            )),
        )
        unassigned = and_(
            Ticket.assignee_id.is_(None), Ticket.status != TicketStatus.AI_PROCESSING
        )
        ai = Ticket.status == TicketStatus.AI_PROCESSING
        return {
            "working": working,
            "waiting": waiting,
            "invited": invited,
            "unassigned": unassigned,
            "ai": ai,
            "mine": or_(working, waiting),
            "mine_all": or_(working, waiting, invited),
            "queue": or_(unassigned, ai),
        }

    async def queue_page(
        self,
        session: AsyncSession,
        *,
        operator_id: uuid.UUID,
        tab: str = "mine",
        group: str = "all",
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[Ticket], dict[str, int], bool]:
        allowed = {"mine": {"all", "working", "waiting", "invited"},
                   "queue": {"all", "unassigned", "ai"}}
        if tab not in allowed or group not in allowed[tab]:
            raise ValueError("Bad queue group")
        if not 1 <= limit <= 100 or offset < 0:
            raise ValueError("Bad queue page")
        groups = self.queue_groups(operator_id)
        active = Ticket.status.not_in((TicketStatus.RESOLVED, TicketStatus.CLOSED))
        counts = (await session.execute(
            select(*(func.count().filter(groups[name]).label(name)
                     for name in ("working", "waiting", "invited", "unassigned", "ai")))
            .select_from(Ticket).where(active)
        )).one()._mapping
        key = ("mine_all" if tab == "mine" else "queue") if group == "all" else group
        if tab == "mine" and group != "invited":
            rank = case((groups["mine"], 0), else_=1)
            order = (
                rank,
                desc(case(
                    (groups["mine"], func.coalesce(Ticket.assigned_at, Ticket.created_at)),
                    else_=Conversation.updated_at,
                )),
                desc(Ticket.created_at), desc(Ticket.id),
            )
        else:
            rank = case((groups["unassigned"], 0), else_=1)
            order = (rank, desc(Conversation.updated_at), desc(Ticket.created_at), desc(Ticket.id))
        stmt = (
            select(Ticket)
            .join(Conversation, Conversation.id == Ticket.conversation_id)
            .where(active, groups[key])
            .order_by(*order)
            .limit(limit + 1).offset(offset)
        )
        rows = list((await session.scalars(stmt)).all())
        totals = {key: int(value) for key, value in counts.items()}
        totals["mine"] = totals["working"] + totals["waiting"]
        totals["mine_all"] = totals["mine"] + totals["invited"]
        totals["queue"] = totals["unassigned"] + totals["ai"]
        return rows[:limit], totals, len(rows) > limit

    async def queue_unread_counts(
        self, session: AsyncSession, conversation_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, int]:
        return await MessageRepository().unread_counts(session, conversation_ids)

    async def list_filtered(
        self,
        session: AsyncSession,
        *,
        status: TicketStatus | None = None,
        assignee_id: uuid.UUID | None = None,
        unassigned_only: bool = False,
        category_id: uuid.UUID | None = None,
        tag_name: str | None = None,
        created_from: datetime | None = None,
        created_to: datetime | None = None,
        user_query: str | None = None,
        user_id: uuid.UUID | None = None,
        exclude_ticket_id: uuid.UUID | None = None,
        ticket_query: str | None = None,
        text_query: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[Ticket]:
        """Operator queue: newest activity first (stage 7, docs/06 §2).

        History-page filters (stage 9 round 5): created_from/created_to,
        user_query (user UUID, login fragment or display-name fragment),
        ticket_query (full UUID or short-id prefix of the ticket) and
        text_query (substring of any message in the conversation)."""
        stmt = (
            select(Ticket)
            .join(Conversation, Conversation.id == Ticket.conversation_id)
            .order_by(desc(Conversation.updated_at), desc(Ticket.created_at), desc(Ticket.id))
            .limit(limit)
            .offset(offset)
        )
        if user_id is not None:
            stmt = stmt.where(Ticket.user_id == user_id)
        if exclude_ticket_id is not None:
            stmt = stmt.where(Ticket.id != exclude_ticket_id)
        if status is not None:
            stmt = stmt.where(Ticket.status == status)
        if assignee_id is not None:
            stmt = stmt.where(Ticket.assignee_id == assignee_id)
        if unassigned_only:
            stmt = stmt.where(Ticket.assignee_id.is_(None))
        if category_id is not None:
            stmt = stmt.where(Ticket.category_id == category_id)
        if created_from is not None:
            stmt = stmt.where(Ticket.created_at >= created_from)
        if created_to is not None:
            stmt = stmt.where(Ticket.created_at < created_to)
        if user_query:
            cleaned = user_query.strip()
            try:
                found_user_id = uuid.UUID(cleaned)
            except ValueError:
                found_user_id = None
            stmt = stmt.join(User, User.id == Ticket.user_id)
            if found_user_id is not None:
                stmt = stmt.where(Ticket.user_id == found_user_id)
            else:
                # Login fragment (Tag identity user_name) or display name.
                pattern = f"%{cleaned.lower()}%"
                identity_ids = select(UserIdentity.user_id).where(
                    func.lower(UserIdentity.external_user_name).like(pattern)
                )
                stmt = stmt.where(
                    or_(
                        Ticket.user_id.in_(identity_ids),
                        func.lower(User.display_name).like(pattern),
                        func.lower(User.email).like(pattern),
                        func.lower(User.ad_info["full_name"].astext).like(pattern),
                        func.lower(User.ad_info["login"].astext).like(pattern),
                        func.lower(User.ad_info["email"].astext).like(pattern),
                    )
                )
        if ticket_query:
            cleaned = ticket_query.strip().lower()
            try:
                as_uuid = uuid.UUID(cleaned)
            except ValueError:
                as_uuid = None
            if as_uuid is not None:
                stmt = stmt.where(Ticket.id == as_uuid)
            else:
                prefix = cleaned.replace("-", "")[:8]
                stmt = stmt.where(
                    func.replace(func.cast(Ticket.id, String), "-", "").like(
                        f"{prefix}%"
                    )
                )
        if text_query:
            pattern = f"%{text_query.strip().lower()}%"
            stmt = stmt.where(
                Ticket.conversation_id.in_(
                    select(Message.conversation_id).where(
                        func.lower(Message.text).like(pattern)
                    )
                )
            )
        if tag_name is not None:
            # PK (ticket_id, tag_id) prevents duplicate rows: no DISTINCT.
            stmt = (
                stmt.join(TicketTag, TicketTag.ticket_id == Ticket.id)
                .join(Tag, Tag.id == TicketTag.tag_id)
                .where(func.lower(Tag.name) == tag_name.lower())
            )
        return list((await session.scalars(stmt)).all())

    async def set_assignee(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        assignee_id: uuid.UUID | None,
    ) -> None:
        """Manual assignment (docs/06 §6); rowcount check catches a deleted
        ticket - assignment itself is a plain write, no version bump."""
        result = await session.execute(
            update(Ticket)
            .where(Ticket.id == ticket_id, Ticket.assignee_id.is_distinct_from(assignee_id))
            .values(
                assignee_id=assignee_id,
                assigned_at=func.clock_timestamp() if assignee_id is not None else None,
            )
        )
        if not result.rowcount and await session.scalar(  # type: ignore[attr-defined]
            select(Ticket.id).where(Ticket.id == ticket_id)
        ) is None:
            raise StateConflict(f"Ticket {ticket_id} disappeared")

    async def set_pending_assignee(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        pending_assignee_id: uuid.UUID | None,
    ) -> None:
        """Queue the ticket for the operator until a slot frees up."""
        result = await session.execute(
            update(Ticket)
            .where(Ticket.id == ticket_id)
            .values(pending_assignee_id=pending_assignee_id)
        )
        if not result.rowcount:  # type: ignore[attr-defined]
            raise StateConflict(f"Ticket {ticket_id} disappeared")

    async def count_active_for(
        self, session: AsyncSession, operator_id: uuid.UUID
    ) -> int:
        """Non-closed tickets currently assigned to the operator (capacity)."""
        stmt = (
            select(func.count())
            .select_from(Ticket)
            .where(
                Ticket.assignee_id == operator_id,
                Ticket.status.not_in((TicketStatus.RESOLVED, TicketStatus.CLOSED)),
            )
        )
        return int((await session.scalar(stmt)) or 0)

    async def list_active_for_operator(
        self, session: AsyncSession, operator_id: uuid.UUID
    ) -> list[Ticket]:
        """Active tickets currently assigned to the operator."""
        stmt = (
            select(Ticket)
            .where(
                Ticket.assignee_id == operator_id,
                Ticket.status.not_in((TicketStatus.RESOLVED, TicketStatus.CLOSED)),
            )
            .order_by(Ticket.created_at, Ticket.id)
        )
        return list((await session.scalars(stmt)).all())

    async def list_timed_out(
        self, session: AsyncSession, *, now: datetime
    ) -> list[uuid.UUID]:
        """Owner rule (2026-11-17): tickets whose dialog has no unexpired
        ACTIVE session and that are still non-terminal must be closed by the
        session timeout. Called right after the session expiry sweep."""
        stmt = (
            select(Ticket.id)
            .where(
                Ticket.status.in_(
                    [
                        TicketStatus.NEW,
                        TicketStatus.AI_PROCESSING,
                        TicketStatus.OPEN,
                        TicketStatus.PENDING_USER,
                    ]
                ),
                ~exists(
                    select(ConversationSession.id).where(
                        ConversationSession.conversation_id
                        == Ticket.conversation_id,
                        ConversationSession.status == SessionStatus.ACTIVE,
                        ConversationSession.expires_at > now,
                    )
                ),
            )
            .limit(100)
        )
        return list((await session.scalars(stmt)).all())

    async def list_unassigned_active(self, session: AsyncSession) -> list[Ticket]:
        """Unassigned active tickets, highest priority first (owner rule:
        high-priority chats are handed out before lower ones).

        Owner rule 2026-11-13: AI-owned dialogs (AI_PROCESSING) are NOT in
        the routing queue — nobody gave them to an operator, so auto-routing
        must never pull them out of the AI."""
        rank = case(
            (Ticket.priority == "URGENT", 3),
            (Ticket.priority == "HIGH", 2),
            (Ticket.priority == "NORMAL", 1),
            else_=0,
        )
        stmt = (
            select(Ticket)
            .where(
                Ticket.assignee_id.is_(None),
                Ticket.status.not_in(
                    (TicketStatus.RESOLVED, TicketStatus.CLOSED, TicketStatus.AI_PROCESSING)
                ),
            )
            .order_by(desc(rank), Ticket.created_at, Ticket.id)
        )
        return list((await session.scalars(stmt)).all())

    async def oldest_pending_for(
        self, session: AsyncSession, operator_id: uuid.UUID
    ) -> Ticket | None:
        """Oldest ticket queued for this operator (FIFO deferred assignment)."""
        stmt = (
            select(Ticket)
            .where(
                Ticket.pending_assignee_id == operator_id,
                Ticket.status.not_in((TicketStatus.RESOLVED, TicketStatus.CLOSED)),
            )
            .order_by(Ticket.created_at, Ticket.id)
            .limit(1)
        )
        return (await session.scalars(stmt)).first()

    async def set_category(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        category_id: uuid.UUID | None,
    ) -> None:
        """Set the main category (D-026); plain write, no version bump."""
        result = await session.execute(
            update(Ticket)
            .where(Ticket.id == ticket_id)
            .values(category_id=category_id)
        )
        if not result.rowcount:  # type: ignore[attr-defined]
            raise StateConflict(f"Ticket {ticket_id} disappeared")

    async def set_priority(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        priority: str,
    ) -> None:
        """Set the priority (docs/03 #16); plain write, no version bump."""
        result = await session.execute(
            update(Ticket)
            .where(Ticket.id == ticket_id)
            .values(priority=priority)
        )
        if not result.rowcount:  # type: ignore[attr-defined]
            raise StateConflict(f"Ticket {ticket_id} disappeared")
