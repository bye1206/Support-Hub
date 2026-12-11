"""Conversation and session persistence."""

import uuid
from datetime import datetime, timedelta

from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.exceptions import StateConflict
from app.models import Conversation, ConversationSession, DialogMode, Message, SessionStatus


class ConversationRepository:
    async def create(
        self,
        session: AsyncSession,
        *,
        user_id: uuid.UUID,
        channel_id: uuid.UUID | None = None,
    ) -> Conversation:
        conversation = Conversation(user_id=user_id, channel_id=channel_id)
        session.add(conversation)
        await session.flush()
        return conversation

    async def get(
        self, session: AsyncSession, conversation_id: uuid.UUID
    ) -> Conversation | None:
        return await session.get(Conversation, conversation_id)

    async def allocate_sequence(
        self, session: AsyncSession, conversation_id: uuid.UUID
    ) -> int:
        """Atomically reserve the next message number (row lock, G-10).

        The reservation never looks backwards: maintenance/backfill writes
        that inserted messages out-of-band (without bumping the counter) are
        picked up via max(sequence_no), so a reserved number is always free."""
        stored_max = (
            select(func.coalesce(func.max(Message.sequence_no), 0) + 1)
            .where(Message.conversation_id == conversation_id)
            .scalar_subquery()
        )
        result = await session.execute(
            update(Conversation)
            .where(Conversation.id == conversation_id)
            .values(
                last_message_sequence=func.greatest(
                    Conversation.last_message_sequence + 1, stored_max
                )
            )
            .returning(Conversation.last_message_sequence)
        )
        sequence = result.scalar_one_or_none()
        if sequence is None:
            raise StateConflict(f"Conversation {conversation_id} disappeared")
        return int(sequence)

    async def set_ai_chat_id(
        self, session: AsyncSession, conversation_id: uuid.UUID, *, chat_id: int
    ) -> None:
        """Cache the gateway chat id on the dialog (D-043: one dialog = one
        gateway chat, the gateway keeps its own context there). Written once
        by the single AI worker of the dialog; no optimistic check needed."""
        await session.execute(
            update(Conversation)
            .where(Conversation.id == conversation_id)
            .values(ai_chat_id=chat_id)
        )

    async def change_mode(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        *,
        from_mode: DialogMode,
        to_mode: DialogMode,
        expected_state_version: int,
    ) -> int:
        """Optimistic mode change; returns the new state_version (R-05 base)."""
        result = await session.execute(
            update(Conversation)
            .where(
                Conversation.id == conversation_id,
                Conversation.state_version == expected_state_version,
            )
            .values(mode=to_mode, state_version=Conversation.state_version + 1)
            .returning(Conversation.state_version)
        )
        new_version = result.scalar_one_or_none()
        if new_version is None:
            raise StateConflict(
                f"Conversation {conversation_id} changed concurrently"
            )
        return int(new_version)

    # --- AI-stage follow-up "15+10" (owner request 2026-12-08) ---------

    async def set_followup_schedule(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        *,
        question_at: datetime,
        close_at: datetime,
    ) -> None:
        """Arm the silence timers (the latest AI answer wins, so repeated
        answers never stack timers). Phase 1 restarts with the new anchor."""
        await session.execute(
            update(Conversation)
            .where(Conversation.id == conversation_id)
            .values(
                ai_followup_question_at=question_at,
                ai_followup_close_at=close_at,
                ai_followup_question_sent_at=None,
            )
        )

    async def clear_followup(self, session: AsyncSession, conversation_id: uuid.UUID) -> None:
        """User activity / dialog left the AI stage: the timers are gone."""
        await session.execute(
            update(Conversation)
            .where(Conversation.id == conversation_id)
            .values(
                ai_followup_question_at=None,
                ai_followup_close_at=None,
                ai_followup_question_sent_at=None,
            )
        )

    async def mark_followup_question_sent(
        self, session: AsyncSession, conversation_id: uuid.UUID, *, at: datetime
    ) -> None:
        await session.execute(
            update(Conversation)
            .where(Conversation.id == conversation_id)
            .values(ai_followup_question_sent_at=at)
        )

    async def list_followup_due_ids(
        self, session: AsyncSession, *, now: datetime, limit: int = 100
    ) -> list[uuid.UUID]:
        """AI_ACTIVE dialogs whose question or auto-close deadline arrived."""
        stmt = (
            select(Conversation.id)
            .where(
                Conversation.mode == DialogMode.AI_ACTIVE,
                or_(
                    Conversation.ai_followup_close_at <= now,
                    Conversation.ai_followup_question_at <= now,
                ),
            )
            .limit(limit)
        )
        return list((await session.scalars(stmt)).all())


class SessionRepository:
    async def get_active(
        self, session: AsyncSession, conversation_id: uuid.UUID
    ) -> ConversationSession | None:
        stmt = (
            select(ConversationSession)
            .where(
                ConversationSession.conversation_id == conversation_id,
                ConversationSession.status == SessionStatus.ACTIVE,
            )
            .limit(1)
        )
        return (await session.scalars(stmt)).first()

    async def start(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        *,
        started_at: datetime,
        duration: timedelta,
    ) -> ConversationSession:
        """Insert an ACTIVE session; partial UNIQUE forbids a second ACTIVE one."""
        conversation_session = ConversationSession(
            conversation_id=conversation_id,
            status=SessionStatus.ACTIVE,
            started_at=started_at,
            expires_at=started_at + duration,
        )
        session.add(conversation_session)
        await session.flush()
        return conversation_session

    async def mark(
        self,
        session: AsyncSession,
        conversation_session: ConversationSession,
        status: SessionStatus,
        *,
        at: datetime,
    ) -> ConversationSession:
        conversation_session.status = status
        conversation_session.ended_at = at
        await session.flush()
        return conversation_session

    async def expire_due(self, session: AsyncSession, *, now: datetime) -> int:
        """P-05 worker step: mark every ACTIVE session past its expires_at."""
        result = await session.execute(
            update(ConversationSession)
            .where(
                ConversationSession.status == SessionStatus.ACTIVE,
                ConversationSession.expires_at <= now,
            )
            .values(status=SessionStatus.EXPIRED, ended_at=now)
        )
        return int(result.rowcount or 0)  # type: ignore[attr-defined]

    async def end_active(
        self, session: AsyncSession, conversation_id: uuid.UUID, *, at: datetime
    ) -> int:
        """Mark all ACTIVE sessions of the dialog ENDED (dialog closed)."""
        result = await session.execute(
            update(ConversationSession)
            .where(
                ConversationSession.conversation_id == conversation_id,
                ConversationSession.status == SessionStatus.ACTIVE,
            )
            .values(status=SessionStatus.ENDED, ended_at=at)
        )
        return int(result.rowcount or 0)  # type: ignore[attr-defined]
