"""Transactional outbox processing: lease -> dispatch -> processed/failed.

Delivery is at-least-once (AGENTS.md §6): a crash after lease re-delivers the
same idempotency_key later; consumers must dedup by that key. The default
handler only logs until stage 5 wires the real bot client.
"""

import logging
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.integrations.tag.bot_client import TagDeliveryRejected, TagDeliveryUnknown
from app.integrations.tag.direct import TagDirectRejected, TagDirectUnknown
from app.models import Conversation, Message, Notification, OutboxEvent, Ticket
from app.repositories.notifications import NotificationRepository
from app.repositories.outbox import OutboxRepository
from app.services._tx import unit_of_work
from app.services.notifications import emit

logger = logging.getLogger(__name__)

# Exponential backoff: 2s, 4s, 8s... capped.
BACKOFF_BASE_SECONDS = 2.0
BACKOFF_MAX_SECONDS = 300.0
DEFAULT_LEASE_SECONDS = 60.0


def backoff_seconds(attempts: int) -> float:
    """Delay before the next attempt; `attempts` counts the failed tries so far."""
    return min(BACKOFF_BASE_SECONDS * (2 ** max(attempts - 1, 0)), BACKOFF_MAX_SECONDS)


async def resolve_all_for_source(session: AsyncSession, event_id: uuid.UUID) -> None:
    rows = (await session.execute(select(
        Notification.recipient_operator_id, Notification.source_key,
    ).where(
        Notification.kind == "delivery.problem",
        Notification.source_key.startswith(f"delivery.problem:{event_id}:"),
        Notification.resolved_at.is_(None),
    ).order_by(Notification.recipient_operator_id))).all()
    await NotificationRepository().lock_states(session, [recipient_id for recipient_id, _ in rows])
    for recipient_id, source_key in rows:
        row_id = await session.scalar(update(Notification).where(
            Notification.recipient_operator_id == recipient_id,
            Notification.source_key == source_key,
            Notification.kind == "delivery.problem",
            Notification.resolved_at.is_(None),
        ).values(resolved_at=datetime.now(UTC)).returning(Notification.id))
        if row_id is not None:
            await OutboxRepository().register(
                session, event_type="notifications.changed", aggregate_type="operator",
                aggregate_id=recipient_id, idempotency_key=f"notifications:resolved:{row_id}",
                payload={"operator_id": str(recipient_id)},
            )


OutboxHandler = Callable[[OutboxEvent], Awaitable[None]]


class LoggingOutboxHandler:
    """Placeholder consumer: proves the pipeline until stage 5 replaces it."""

    async def __call__(self, event: OutboxEvent) -> None:
        logger.info(
            "Outbox event dispatched: type=%s key=%s aggregate=%s/%s",
            event.event_type,
            event.idempotency_key,
            event.aggregate_type,
            event.aggregate_id,
        )


class OutboxService:
    def __init__(
        self,
        repo: OutboxRepository | None = None,
        handler: OutboxHandler | None = None,
    ) -> None:
        self._repo = repo or OutboxRepository()
        self._handler = handler or LoggingOutboxHandler()

    async def register(
        self,
        session: AsyncSession,
        *,
        event_type: str,
        aggregate_type: str,
        aggregate_id: Any | None,
        idempotency_key: str,
        payload: dict[str, Any],
    ) -> OutboxEvent | None:
        """Register inside the caller's transaction (atomic with the business
        change). Returns None when the idempotency key was already registered."""
        return await self._repo.register(
            session,
            event_type=event_type,
            aggregate_type=aggregate_type,
            aggregate_id=aggregate_id,
            idempotency_key=idempotency_key,
            payload=payload,
        )

    async def _delivery_context(
        self, session: AsyncSession, event: OutboxEvent,
    ) -> dict[str, Any] | None:
        if event.event_type != "message.outbound":
            return None
        try:
            message_id = uuid.UUID(str(event.payload.get("message_id") or event.aggregate_id))
        except (ValueError, TypeError, AttributeError):
            return None
        row = (await session.execute(select(
            Message.author_operator_id, Ticket.assignee_id, Ticket.id,
            Ticket.user_id, Ticket.conversation_id,
        ).join(Ticket, Ticket.conversation_id == Message.conversation_id).where(
            Message.id == message_id,
        ))).one_or_none()
        if row is None:
            return None
        author_id, assignee_id, ticket_id, user_id, conversation_id = row
        recipient_id = author_id or assignee_id
        if recipient_id is None:
            return None
        return dict(
            recipient_id=recipient_id, source_key=f"delivery.problem:{event.id}:{recipient_id}",
            kind="delivery.problem", ticket_id=ticket_id, user_id=user_id,
            conversation_id=conversation_id,
        )

    async def process_batch(
        self,
        session: AsyncSession,
        *,
        batch_size: int = 10,
        lease_seconds: float = DEFAULT_LEASE_SECONDS,
        now: datetime | None = None,
    ) -> int:
        """Lease pending events and dispatch them one by one.

        Each event's result is committed in its own transaction; `now` is
        injectable for deterministic backoff/crash-recovery tests.
        """
        current = now or datetime.now(UTC)
        async with unit_of_work(session):
            leased = await self._repo.lease(
                session, batch_size=batch_size, lease_seconds=lease_seconds, now=current
            )
            contexts = {event.id: await self._delivery_context(session, event) for event in leased}
            for event in leased:
                session.expunge(event)

        dispatched = 0
        for event in leased:
            try:
                await self._handler(event)
            except Exception as exc:
                logger.warning(
                    "Outbox dispatch failed: key=%s attempts=%s error=%s",
                    event.idempotency_key,
                    event.attempts,
                    exc or type(exc).__name__,
                )
                async with unit_of_work(session):
                    await self._repo.mark_failed(
                        session,
                        event.id,
                        error=repr(exc),
                        retry_delay_seconds=backoff_seconds(event.attempts),
                        now=current,
                    )
                    context = contexts[event.id]
                    if context is not None:
                        await session.execute(select(Conversation.id).where(
                            Conversation.id == context["conversation_id"],
                        ).with_for_update(read=True, key_share=True))
                        await session.execute(select(Ticket.id).where(
                            Ticket.id == context["ticket_id"],
                        ).with_for_update(read=True, key_share=True))
                        state = "local_error"
                        if isinstance(exc, (TagDirectRejected, TagDeliveryRejected)):
                            state = "rejected"
                        elif isinstance(exc, (TagDirectUnknown, TagDeliveryUnknown)):
                            state = "unknown"
                        await emit(session, **context, data={"delivery_state": state})
            else:
                async with unit_of_work(session):
                    delivery_failed = False
                    if event.event_type == "message.outbound":
                        last_error = await session.scalar(select(OutboxEvent.last_error).where(
                            OutboxEvent.id == event.id,
                        ).with_for_update())
                        delivery_failed = last_error is not None or event.last_error is not None
                    await self._repo.mark_processed(session, event.id, now=current)
                    if delivery_failed:
                        await self.register(
                            session, event_type="notification.delivery_resolved",
                            aggregate_type="outbox_event", aggregate_id=event.id,
                            idempotency_key=f"notification.delivery_resolved:{event.id}",
                            payload={"source_event_id": str(event.id)},
                        )
                dispatched += 1
        return dispatched
