"""Invited specialists storage (owner request, 2026-11-23, plan item 7)."""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Conversation,
    DialogParticipant,
    DialogParticipationPeriod,
    Operator,
    Ticket,
)
from app.services.ticket_snapshots import operator_snapshot


class ParticipantRepository:
    async def lock_conversation(
        self, session: AsyncSession, conversation_id: uuid.UUID
    ) -> None:
        await session.execute(
            select(Conversation.id).where(Conversation.id == conversation_id).with_for_update()
        )

    async def lock_ticket(
        self, session: AsyncSession, ticket_id: uuid.UUID
    ) -> Ticket | None:
        conversation_id = await session.scalar(
            select(Ticket.conversation_id).where(Ticket.id == ticket_id)
        )
        if conversation_id is None:
            return None
        await self.lock_conversation(session, conversation_id)
        return await session.scalar(
            select(Ticket).where(Ticket.id == ticket_id).with_for_update()
            .execution_options(populate_existing=True)
        )

    async def invite(
        self, session: AsyncSession, *, conversation_id: uuid.UUID, operator_id: uuid.UUID,
        invited_by_operator_id: uuid.UUID | None = None,
    ) -> DialogParticipant:
        """Idempotent: an existing (possibly left) membership reactivates."""
        await self.lock_conversation(session, conversation_id)
        existing = await session.scalar(
            select(DialogParticipant)
            .where(
                DialogParticipant.conversation_id == conversation_id,
                DialogParticipant.operator_id == operator_id,
            )
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if existing is not None:
            if existing.left_at is not None:
                period_id = await session.scalar(select(DialogParticipationPeriod.id).where(
                    DialogParticipationPeriod.participant_id == existing.id,
                    DialogParticipationPeriod.joined_at == existing.joined_at,
                ))
                if period_id is None:
                    await self._record_period(session, existing, source="legacy_unknown")
                existing.left_at = None
                existing.joined_at = max(
                    datetime.now(UTC), existing.joined_at + timedelta(microseconds=1)
                )
                existing.invited_by_operator_id = invited_by_operator_id
                await session.flush()
                await self._record_period(session, existing)
            return existing
        participant = DialogParticipant(
            conversation_id=conversation_id, operator_id=operator_id,
            invited_by_operator_id=invited_by_operator_id,
        )
        participant.joined_at = datetime.now(UTC)
        session.add(participant)
        await session.flush()
        await self._record_period(session, participant)
        return participant

    async def _record_period(
        self, session: AsyncSession, participant: DialogParticipant, *,
        source: str = "captured",
    ) -> DialogParticipationPeriod:
        period = DialogParticipationPeriod(
            conversation_id=participant.conversation_id,
            participant_id=participant.id,
            operator_id=participant.operator_id,
            invited_by_operator_id=participant.invited_by_operator_id,
            joined_at=participant.joined_at,
            left_at=participant.left_at,
            source=source,
            operator_snapshot=(
                await operator_snapshot(session, participant.operator_id, include_label=True)
                if source == "captured" else None
            ),
            inviter_snapshot=(
                await operator_snapshot(
                    session, participant.invited_by_operator_id, include_label=True,
                )
                if source == "captured" else None
            ),
        )
        session.add(period)
        await session.flush()
        return period

    async def list_periods(
        self, session: AsyncSession, *, conversation_id: uuid.UUID,
    ) -> list[DialogParticipationPeriod]:
        return list(await session.scalars(select(DialogParticipationPeriod).where(
            DialogParticipationPeriod.conversation_id == conversation_id,
        ).order_by(DialogParticipationPeriod.joined_at, DialogParticipationPeriod.id)))

    async def active_for_update(
        self, session: AsyncSession, *, conversation_id: uuid.UUID, operator_id: uuid.UUID
    ) -> DialogParticipant | None:
        await self.lock_conversation(session, conversation_id)
        return await session.scalar(
            select(DialogParticipant)
            .where(
                DialogParticipant.conversation_id == conversation_id,
                DialogParticipant.operator_id == operator_id,
                DialogParticipant.left_at.is_(None),
            )
            .with_for_update()
            .execution_options(populate_existing=True)
        )

    async def leave(
        self, session: AsyncSession, *, conversation_id: uuid.UUID, operator_id: uuid.UUID
    ) -> bool:
        participant = await self.active_for_update(
            session, conversation_id=conversation_id, operator_id=operator_id
        )
        if participant is None:
            return False
        participant.left_at = max(datetime.now(UTC), participant.joined_at)
        period = await session.scalar(select(DialogParticipationPeriod).where(
            DialogParticipationPeriod.participant_id == participant.id,
            DialogParticipationPeriod.joined_at == participant.joined_at,
        ))
        if period is None:
            await self._record_period(session, participant, source="legacy_unknown")
        else:
            period.left_at = participant.left_at
        await session.flush()
        return True

    async def active_operators(
        self,
        session: AsyncSession,
        conversation_ids: list[uuid.UUID],
    ) -> dict[uuid.UUID, list[Operator]]:
        """Active specialists per conversation (joined, not left)."""
        if not conversation_ids:
            return {}
        rows = (
            await session.execute(
                select(DialogParticipant.conversation_id, Operator)
                .join(Operator, Operator.id == DialogParticipant.operator_id)
                .where(
                    DialogParticipant.conversation_id.in_(conversation_ids),
                    DialogParticipant.left_at.is_(None),
                )
                .order_by(DialogParticipant.joined_at)
            )
        ).all()
        result: dict[uuid.UUID, list[Operator]] = {}
        for conversation_id, operator in rows:
            result.setdefault(conversation_id, []).append(operator)
        return result

    async def is_active_participant(
        self,
        session: AsyncSession,
        *,
        conversation_id: uuid.UUID,
        operator_id: uuid.UUID,
    ) -> bool:
        return (
            await session.scalar(
                select(DialogParticipant.id).where(
                    DialogParticipant.conversation_id == conversation_id,
                    DialogParticipant.operator_id == operator_id,
                    DialogParticipant.left_at.is_(None),
                )
            )
            is not None
        )
