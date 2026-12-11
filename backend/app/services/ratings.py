"""Satisfaction ratings service (owner request, 2026-11-19).

After the farewell note the user rates 1-5 — either with the Mattermost
buttons (direct mode) or by typing a digit. Every score asks for an
optional free text review that arrives as the user's next message. The rating is
attributed to the AI ("помогло" closure) or to the operator who resolved
the dialog; the target is stamped on the ticket at closure time.
"""

import logging
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.models import AuditActorType, Message, Ticket, TicketRating, TicketStatus
from app.repositories.ratings import TicketRatingRepository
from app.services.audit import AuditService
from app.services.outbox import OutboxService
from app.services.stats_push import emit_dialog_event
from app.services.tickets import TicketService

logger = logging.getLogger(__name__)

ASK_REVIEW_TEXT = (
    "Нам жаль, что что-то пошло не так. Расскажите, пожалуйста, что случилось — "
    "мы обязательно разберёмся."
)
ASK_REVIEW_TEXTS: dict[int, str] = {
    5: (
        "Спасибо за высокую оценку! Расскажите, что особенно понравилось — "
        "это поможет нам становиться лучше."
    ),
    4: "Спасибо! Что можно было сделать ещё лучше? Напишите пару слов — нам важно ваше мнение.",
    3: ASK_REVIEW_TEXT,
    2: ASK_REVIEW_TEXT,
    1: ASK_REVIEW_TEXT,
}
REVIEW_THANKS_TEXT = "Спасибо за ваш отзыв! Он поможет нам стать лучше."
SCORE_THANKS_TEXT = "Спасибо за вашу оценку!"


def ask_review_text(score: int) -> str:
    return ASK_REVIEW_TEXTS.get(score, ASK_REVIEW_TEXT)


class RatingService:
    def __init__(
        self,
        tickets: TicketService | None = None,
        ratings: TicketRatingRepository | None = None,
        outbox: OutboxService | None = None,
        audit: AuditService | None = None,
    ) -> None:
        self._tickets = tickets or TicketService()
        self._ratings = ratings or TicketRatingRepository()
        self._outbox = outbox or OutboxService()
        self._audit = audit or AuditService()

    async def _send_bot_note(
        self, session: AsyncSession, conversation_id: uuid.UUID, text: str
    ) -> Message:
        message = await self._tickets.create_bot_note(session, conversation_id, text)
        await self._outbox.register(
            session,
            event_type="message.outbound",
            aggregate_type="message",
            aggregate_id=message.id,
            idempotency_key=f"message:{message.id}",
            payload={
                "message_id": str(message.id),
                "conversation_id": str(conversation_id),
            },
        )
        return message

    async def _notify_changed(
        self,
        session: AsyncSession,
        rating: TicketRating,
        conversation_id: uuid.UUID | None,
        reason: str,
    ) -> None:
        await self._outbox.register(
            session,
            event_type="tickets.changed",
            aggregate_type="ticket",
            aggregate_id=rating.ticket_id,
            idempotency_key=f"{reason}:{rating.id}",
            payload={
                "ticket_id": str(rating.ticket_id),
                "conversation_id": str(conversation_id) if conversation_id else None,
                "operator_id": str(rating.operator_id) if rating.operator_id else None,
                "rating_id": str(rating.id),
                "reason": reason,
            },
        )

    async def capture_score(
        self,
        session: AsyncSession,
        ticket: Ticket,
        score: int,
        *,
        send_note: bool = True,
    ) -> Message | None:
        """Store the score (idempotent: the first one wins) and ask the user
        for an optional review (every score). Returns the reply message,
        or None for a repeated score. Caller's transaction.

        Owner (2026-11-25): the button path edits the card itself to
        'Спасибо за оценку N/5'; the review request still follows as a
        bot note. send_note is kept for caller compatibility."""
        if score < 1 or score > 5:
            raise ValueError(f"Score {score} out of range")
        await session.execute(
            select(Ticket.id).where(Ticket.id == ticket.id).with_for_update()
        )
        rating = await self._ratings.for_ticket(session, ticket.id)
        if rating is not None:
            return None
        rating = await self._ratings.create(
            session,
            ticket_id=ticket.id,
            score=score,
            target=ticket.rating_target,
            operator_id=ticket.rating_operator_id,
        )
        await self._audit.log(
            session,
            actor_type=AuditActorType.USER,
            action="rating.created",
            entity_type="ticket",
            entity_id=ticket.id,
            details={
                "score": score, "target": ticket.rating_target, "review_requested": True,
            },
        )
        await self._notify_changed(
            session, rating, ticket.conversation_id, "rating.created"
        )
        # Orchestrator push (tech doc v1.1 §6): a rating is a dialog
        # state change (visible in the item payload).
        await emit_dialog_event(session, ticket.id)
        return await self._send_bot_note(
            session, ticket.conversation_id, ask_review_text(rating.score)
        )

    async def capture_review_text(
        self, session: AsyncSession, user_id: uuid.UUID, text: str,
        *, ticket_id: uuid.UUID | None = None,
    ) -> Message | None:
        """If the user's latest rating awaits a review, save the
        text and thank them. Returns the reply message, or None when the
        text was NOT consumed (the caller then routes the message
        normally).

        Owner request (2026-12-08): the review is awaited only within
        `rating_review_window_minutes` after the score; an older pending
        rating does not consume the message (a new dialog starts)."""
        settings = get_settings()
        window = timedelta(minutes=settings.rating_review_window_minutes)
        rating = await self._ratings.latest_awaiting_review_for_user(
            session,
            user_id,
            ticket_id=ticket_id,
            not_older_than=datetime.now(UTC) - window,
        )
        if rating is None:
            return None
        await self._ratings.save_review(session, rating, text)
        ticket = await session.get(Ticket, rating.ticket_id)
        conversation_id = (
            ticket.conversation_id if ticket is not None else None
        )
        await self._notify_changed(session, rating, conversation_id, "rating.review")
        reply = None
        if conversation_id is not None:
            reply = await self._send_bot_note(
                session, conversation_id, REVIEW_THANKS_TEXT
            )
        await self._audit.log(
            session,
            actor_type=AuditActorType.USER,
            action="rating.review",
            entity_type="ticket",
            entity_id=rating.ticket_id,
            details={"review_length": len(text)},
        )
        return reply

    async def ticket_needs_score(
        self, session: AsyncSession, ticket: Ticket, text: str
    ) -> bool:
        """True when the text is a bare digit and the terminal ticket still
        awaits its rating (plain-text fallback when buttons are not used)."""
        if ticket.rating_target is None:
            return False
        if ticket.status not in (TicketStatus.RESOLVED, TicketStatus.CLOSED):
            return False
        if await self._ratings.for_ticket(session, ticket.id) is not None:
            return False
        return text.strip() in {"1", "2", "3", "4", "5"}
