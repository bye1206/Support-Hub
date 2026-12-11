"""Ticket lifecycle: P-04 routing, resolve/close (D-010 revised: terminal), dialog mode."""

import asyncio
import heapq
import logging
import random
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import wraps
from typing import Any, Concatenate, ParamSpec, TypeVar, cast

from sqlalchemy import select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.domain.exceptions import StateConflict
from app.domain.state_machines import (
    DialogTrigger,
    TicketTrigger,
    next_dialog_mode,
    next_ticket_status,
)
from app.models import (
    AuditActorType,
    AuditLog,
    Conversation,
    DialogMode,
    Message,
    MessageAuthorType,
    MessageDeliveryState,
    PresenceStatus,
    Tag,
    Ticket,
    TicketHistoryKind,
    TicketStatus,
    UserInteractionRating,
)
from app.repositories.ai_runs import AiHandoffRepository, AiRunRepository
from app.repositories.audit import AuditRepository
from app.repositories.categories import TicketCategoryRepository
from app.repositories.channels import ChannelRepository
from app.repositories.conversations import ConversationRepository
from app.repositories.messages import MessageRepository
from app.repositories.operators import OperatorRepository
from app.repositories.routing import RoutingRepository
from app.repositories.tags import TagRepository
from app.repositories.tickets import TicketRepository
from app.services._tx import unit_of_work
from app.services.audit import AuditService
from app.services.notifications import NotificationService, emit
from app.services.outbox import OutboxService
from app.services.sessions import SessionService
from app.services.stats_push import emit_dialog_event
from app.services.ticket_snapshots import TicketSnapshotService

logger = logging.getLogger(__name__)

P = ParamSpec("P")
R = TypeVar("R")


@asynccontextmanager
async def routing_notifications(session: AsyncSession) -> AsyncIterator[None]:
    key = "routing_notifications"
    owner = key not in session.info
    pending = session.info.setdefault(key, [])
    start = len(pending)
    try:
        yield
        if owner:
            service = NotificationService()

            async def send() -> None:
                for notification in sorted(pending, key=lambda item: item["recipient_id"]):
                    await emit(session, **notification)

            await service.emit_all(session, send)
    except BaseException:
        del pending[start:]
        raise
    finally:
        if owner:
            session.info.pop(key, None)


async def ticket_notification(
    session: AsyncSession, ticket: Ticket, *, recipient_id: uuid.UUID | None,
    source_key: str, kind: str, actor_id: uuid.UUID | None = None,
    data: dict[str, str] | None = None,
) -> None:
    if recipient_id is None or recipient_id == actor_id:
        return
    notification: dict[str, Any] = dict(
        recipient_id=recipient_id, source_key=source_key, kind=kind,
        ticket_id=ticket.id, user_id=ticket.user_id, conversation_id=ticket.conversation_id,
        actor_id=actor_id, data=data,
    )
    if "routing_notifications" in session.info:
        session.info["routing_notifications"].append(notification)
    else:
        await emit(session, **notification)


def routing_transaction(
    *, owns_transaction: bool = False, optimistic_ticket: bool = False,
) -> Callable[
    [Callable[Concatenate[Any, AsyncSession, P], Awaitable[R]]],
    Callable[Concatenate[Any, AsyncSession, P], Awaitable[R]],
]:
    def decorate(
        method: Callable[Concatenate[Any, AsyncSession, P], Awaitable[R]],
    ) -> Callable[Concatenate[Any, AsyncSession, P], Awaitable[R]]:
        @wraps(method)
        async def wrapped(
            self: Any, session: AsyncSession, *args: P.args, **kwargs: P.kwargs
        ) -> R:
            async with unit_of_work(session) if owns_transaction else nullcontext():
                ticket_id = None
                expected_version: int | None = None
                if optimistic_ticket:
                    ticket_id = cast(
                        uuid.UUID, kwargs["ticket_id"] if "ticket_id" in kwargs else args[0]
                    )
                    expected_version = await self._routing.expected_version(session, ticket_id)
                for attempt in range(16):
                    try:
                        async with session.begin_nested(), routing_notifications(session):
                            if ticket_id is not None:
                                ticket = await self._lock_assignment(session, ticket_id)
                                if expected_version is not None and (
                                    ticket is None or ticket.state_version != expected_version
                                ):
                                    raise StateConflict(f"Ticket {ticket_id} changed concurrently")
                            return await method(self, session, *args, **kwargs)
                    except DBAPIError as exc:
                        if getattr(exc.orig, "sqlstate", None) not in ("55P03", "40P01"):
                            raise
                        if attempt == 15:
                            raise StateConflict("Routing contention; retry the operation") from exc
                        await asyncio.sleep(random.uniform(0.005, min(0.2, 0.01 * 2**attempt)))
            raise AssertionError("Unreachable routing retry")

        return wrapped

    return decorate


@dataclass
class RoutingResult:
    conversation: Conversation
    ticket: Ticket
    conversation_created: bool
    ticket_reopened: bool


class TicketService:
    def __init__(
        self,
        tickets: TicketRepository | None = None,
        conversations: ConversationRepository | None = None,
        sessions: SessionService | None = None,
        audit: AuditService | None = None,
        operators: OperatorRepository | None = None,
        handoffs: AiHandoffRepository | None = None,
        categories: TicketCategoryRepository | None = None,
        tags: TagRepository | None = None,
        channels: ChannelRepository | None = None,
    ) -> None:
        self._tickets = tickets or TicketRepository()
        self._conversations = conversations or ConversationRepository()
        self._messages = MessageRepository()
        self._sessions = sessions or SessionService()
        self._audit = audit or AuditService()
        self._operators = operators or OperatorRepository()
        self._handoffs = handoffs or AiHandoffRepository()
        self._categories = categories or TicketCategoryRepository()
        self._tags = tags or TagRepository()
        self._channels = channels or ChannelRepository()
        self._outbox = OutboxService()
        self._routing = RoutingRepository()

    async def route_incoming(
        self,
        session: AsyncSession,
        *,
        user_id: uuid.UUID,
        channel_id: uuid.UUID | None = None,
    ) -> RoutingResult:
        """P-04: attach the incoming message to the user's latest OPEN ticket;
        RESOLVED or CLOSED (D-010 revised, owner: no reopen) or none -> a new
        ticket in a new dialog (D-005). Caller's transaction."""
        last = await self._tickets.get_last_for_user(session, user_id)
        if last is not None:
            await self._sessions.lock_conversation(session, last.conversation_id)
            await session.refresh(last)

        if (
            last is None
            or last.status in (TicketStatus.CLOSED, TicketStatus.RESOLVED)
        ):
            conversation = await self._conversations.create(
                session, user_id=user_id, channel_id=channel_id
            )
            ticket = await self._tickets.create(
                session, conversation_id=conversation.id, user_id=user_id
            )
            await self._audit.log(
                session,
                actor_type=AuditActorType.SYSTEM,
                action="ticket.created",
                entity_type="ticket",
                entity_id=ticket.id,
                details={"conversation_id": str(conversation.id)},
            )
            # Owner flow (2026-11-13): a NEW dialog belongs to the AI first
            # (greeting -> question -> AI answer). Operators take over only
            # via the handoff key / the distribution panel — never at birth.
            await self._auto_tag_from_channel(session, ticket, channel_id)
            return RoutingResult(
                conversation=conversation,
                ticket=ticket,
                conversation_created=True,
                ticket_reopened=False,
            )

        existing_conversation = await self._conversations.get(
            session, last.conversation_id
        )
        if existing_conversation is None:  # pragma: no cover - FK guarantees existence
            raise StateConflict(f"Conversation {last.conversation_id} missing")

        # Owner rule (2026-11-17): a dialog cannot outlive its 3-hour session.
        # If the dialog's session is gone (worker missed it or the message
        # raced the sweep), the timeout closes the old ticket here and the
        # user's message opens a fresh dialog with a fresh ticket below.
        if not await self._sessions.has_live_session(
            session, existing_conversation.id
        ):
            await self.close_on_timeout(session, last.id)
            conversation = await self._conversations.create(
                session, user_id=user_id, channel_id=channel_id
            )
            ticket = await self._tickets.create(
                session, conversation_id=conversation.id, user_id=user_id
            )
            await self._audit.log(
                session,
                actor_type=AuditActorType.SYSTEM,
                action="ticket.created",
                entity_type="ticket",
                entity_id=ticket.id,
                details={
                    "conversation_id": str(conversation.id),
                    "after": "session_timeout",
                },
            )
            await self._auto_tag_from_channel(session, ticket, channel_id)
            return RoutingResult(
                conversation=conversation,
                ticket=ticket,
                conversation_created=True,
                ticket_reopened=False,
            )

        return RoutingResult(
            conversation=existing_conversation,
            ticket=last,
            conversation_created=False,
            ticket_reopened=False,
        )

    async def _auto_tag_from_channel(
        self, session: AsyncSession, ticket: Ticket, channel_id: uuid.UUID | None
    ) -> None:
        """Tag the new ticket with the source channel/service name (P-28),
        flag-gated. Caller's transaction; idempotent for a new ticket."""
        from app.config import get_settings

        if channel_id is None or not get_settings().auto_tag_from_channel:
            return
        channel = await self._channels.get(session, channel_id)
        if channel is None or not channel.display_name:
            return
        tag = await self._tags.get_or_create_by_name(
            session, name=channel.display_name
        )
        linked = await self._tags.list_for_ticket(session, ticket.id)
        if any(t.id == tag.id for t in linked):
            return
        await self._tags.link(session, ticket_id=ticket.id, tag=tag)
        await self._audit.log(
            session,
            actor_type=AuditActorType.SYSTEM,
            action="ticket.tag_added",
            entity_type="ticket",
            entity_id=ticket.id,
            details={"tag_id": str(tag.id), "tag_name": tag.name, "auto": True},
        )

    @routing_transaction(owns_transaction=True, optimistic_ticket=True)
    async def resolve(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        actor_id: uuid.UUID | None = None,
    ) -> Ticket:
        return await self._resolve_manual(session, ticket_id, actor_id=actor_id)

    @routing_transaction(owns_transaction=True, optimistic_ticket=True)
    async def resolve_with_interaction_rating(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        actor_id: uuid.UUID,
        score: int | None = None,
        comment: str | None = None,
        category_id: uuid.UUID | None = None,
        category_provided: bool = False,
    ) -> tuple[Ticket, UserInteractionRating | None, bool]:
        if score is not None and (type(score) is not int or not 1 <= score <= 5):
            raise ValueError("Interaction score must be an integer from 1 to 5")
        if comment is not None:
            if not isinstance(comment, str) or len(comment) > 10000:
                raise ValueError("Interaction comment must be text of at most 10000 characters")
            comment = comment.strip() or None
        if score is None and comment is not None:
            raise ValueError("Interaction comment requires a score")
        ticket = await self._tickets.get(session, ticket_id)
        if ticket is None:
            raise ValueError(f"Ticket {ticket_id} not found")
        rating = await session.get(UserInteractionRating, ticket_id)
        if ticket.status in (TicketStatus.RESOLVED, TicketStatus.CLOSED):
            resolution = await session.scalar(
                select(AuditLog.id).where(
                    AuditLog.entity_type == "ticket",
                    AuditLog.entity_id == ticket_id,
                    AuditLog.action == "ticket.resolved",
                    AuditLog.actor_type == AuditActorType.OPERATOR,
                    AuditLog.actor_id == actor_id,
                )
            )
            matches = (
                score is None and rating is None
                or rating is not None
                and rating.author_id == actor_id
                and rating.score == score
                and rating.comment == comment
            )
            if category_provided:
                matches = matches and await TicketSnapshotService().resolution_category_matches(
                    session, ticket_id, category_id,
                )
            if ticket.status == TicketStatus.RESOLVED and resolution is not None and matches:
                return ticket, rating, True
            raise StateConflict("Ticket resolution does not match this request")
        if category_provided:
            await TicketSnapshotService().validate_category(session, category_id)
            previous_category = ticket.category_id
            await self._tickets.set_category(session, ticket_id, category_id=category_id)
            if previous_category != category_id:
                await self._audit.log(
                    session, actor_type=AuditActorType.OPERATOR, action="ticket.category_changed",
                    entity_type="ticket", entity_id=ticket_id, actor_id=actor_id,
                    details={"category_id": str(category_id) if category_id else None},
                )
        ticket = await self._resolve_manual(session, ticket_id, actor_id=actor_id)
        if score is not None:
            rating = UserInteractionRating(
                ticket_id=ticket.id, author_id=actor_id, score=score, comment=comment
            )
            session.add(rating)
            await session.flush()
            await self._outbox.register(
                session,
                event_type="tickets.changed",
                aggregate_type="ticket",
                aggregate_id=ticket.id,
                idempotency_key=f"interaction_rating.created:{ticket.id}",
                payload={
                    "reason": "interaction_rating.created",
                    "ticket_id": str(ticket.id),
                    "user_id": str(ticket.user_id),
                },
            )
        return ticket, rating, False

    async def _resolve_manual(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        actor_id: uuid.UUID | None,
    ) -> Ticket:
        ticket = await self._apply_status(
            session, ticket_id, TicketTrigger.OPERATOR_RESOLVED
        )
        await self._notify_resolution(
            session,
            ticket.conversation_id,
            rating_target="OPERATOR",
            rating_operator_id=actor_id or ticket.assignee_id,
        )
        await self._audit.log(
            session,
            actor_type=AuditActorType.OPERATOR,
            action="ticket.resolved",
            entity_type="ticket",
            entity_id=ticket_id,
            actor_id=actor_id,
        )
        if ticket.assignee_id:
            await self._apply_pending(session, ticket.assignee_id)
        await self._auto_route_queue(session)
        return ticket

    @routing_transaction(owns_transaction=True, optimistic_ticket=True)
    async def close(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        actor_id: uuid.UUID | None = None,
    ) -> Ticket:
        ticket = await self._apply_status(
            session, ticket_id, TicketTrigger.OPERATOR_CLOSED
        )
        conversation = await self._conversations.get(
            session, ticket.conversation_id
        )
        if conversation is None:
            raise StateConflict("Conversation missing")
        new_mode = next_dialog_mode(
            str(conversation.mode), DialogTrigger.CONVERSATION_CLOSED
        )
        await self._conversations.change_mode(
            session,
            conversation.id,
            from_mode=conversation.mode,
            to_mode=DialogMode(new_mode),
            expected_state_version=conversation.state_version,
        )
        await session.refresh(conversation)
        await self._sessions.end_active(session, conversation.id)
        await self._audit.log(
            session,
            actor_type=AuditActorType.OPERATOR,
            action="ticket.closed",
            entity_type="ticket",
            entity_id=ticket_id,
            actor_id=actor_id,
            details={"conversation_id": str(conversation.id)},
        )
        if ticket.assignee_id:
            await self._apply_pending(session, ticket.assignee_id)
        await self._auto_route_queue(session)
        return ticket

    async def notify_pending_completed(
        self, session: AsyncSession, ticket: Ticket, event_id: uuid.UUID,
    ) -> None:
        if ticket.pending_assignee_id != ticket.assignee_id:
            await ticket_notification(
                session, ticket, recipient_id=ticket.pending_assignee_id,
                source_key=f"assignment.cancelled:{event_id}", kind="assignment.cancelled",
                data={"reason": "completed"},
            )

    async def _apply_status(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        trigger: TicketTrigger,
    ) -> Ticket:
        ticket = await self._tickets.get(session, ticket_id)
        if ticket is None:
            raise StateConflict(f"Ticket {ticket_id} not found")
        target = TicketStatus(next_ticket_status(str(ticket.status), trigger))
        changed = target != ticket.status
        if changed:
            previous_status = str(ticket.status)
            deadline = ticket.sla_deadline
            terminal = target in (TicketStatus.RESOLVED, TicketStatus.CLOSED)
            await self._tickets.change_status(
                session,
                ticket_id,
                to_status=target,
                expected_state_version=ticket.state_version,
            )
            # Owner request (2026-11-19): the status history feeds the SLA
            # modal (per-status durations).
            event = await self._tickets.add_history(
                session,
                ticket_id=ticket_id,
                kind=TicketHistoryKind.STATUS,
                from_status=previous_status,
                to_status=str(target),
                sla_deadline=deadline if terminal else None,
                sla_outcome="stopped" if terminal and deadline is not None else None,
            )
            await session.refresh(ticket)
            if terminal:
                await TicketSnapshotService().capture(
                    session, ticket=ticket, event=event, trigger=trigger,
                )
                if previous_status not in (TicketStatus.RESOLVED, TicketStatus.CLOSED):
                    await self.notify_pending_completed(session, ticket, event.id)
        # Owner request (2026-11-19): the 15-minute reply SLA.
        if trigger == TicketTrigger.OPERATOR_CLAIM:
            from datetime import UTC, datetime, timedelta

            await self._tickets.set_sla_deadline(
                session,
                ticket_id,
                deadline=datetime.now(UTC) + timedelta(minutes=15),
            )
        elif trigger in (
            TicketTrigger.OPERATOR_RESOLVED,
            TicketTrigger.OPERATOR_CLOSED,
            TicketTrigger.SESSION_TIMEOUT,
            TicketTrigger.AI_RESOLVED,
            TicketTrigger.AI_AUTO_RESOLVED,
        ):
            await self._tickets.clear_sla(session, ticket_id, record=False)
        # Orchestrator push (tech doc v1.1 §6): a status change of a dialog
        # is one full-snapshot event; register in the same transaction.
        if changed:
            await emit_dialog_event(session, ticket_id)
        return ticket

    async def send_resolution_note(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        *,
        rating_target: str = "OPERATOR",
        rating_operator_id: uuid.UUID | None = None,
    ) -> None:
        """Public wrapper: the farewell note to the user (operator resolve
        and the AI "помогло" key both end a dialog with it)."""
        await self._notify_resolution(
            session,
            conversation_id,
            rating_target=rating_target,
            rating_operator_id=rating_operator_id,
        )

    @routing_transaction()
    async def route_unassigned(self, session: AsyncSession) -> int:
        """Public wrapper: hand unassigned human tickets to free ACTIVE
        operators (owner flow step 9 after the AI handoff key)."""
        return await self._auto_route_queue(session)

    async def _notify_assignment(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
    ) -> None:
        """System message telling the user an operator took the chat.
        Owner request 2026-11-13: the note must reach the user in Tag, so it
        goes through the outbound outbox like any operator reply.
        Owner request (2026-11-23): no operator name in the text, and the
        note goes ONCE per conversation — reassignments stay silent."""
        text = (
            "Специалист ответит через некоторое время. "
            "Время ожидания зависит от количества обращений в очереди."
        )
        already = await session.scalar(
            select(Message.id).where(
                Message.conversation_id == conversation_id,
                Message.author_type == MessageAuthorType.SYSTEM,
                Message.text == text,
            )
        )
        if already is not None:
            return
        message = await self._create_system_message(
            session,
            conversation_id,
            text,
        )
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

    async def _notify_resolution(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        *,
        rating_target: str | None = None,
        rating_operator_id: uuid.UUID | None = None,
    ) -> None:
        """Owner request 2026-11-13: on resolve the user gets a farewell
        note, delivered to Tag through the outbound outbox.

        Owner request 2026-11-19: the note asks for a 1-5 rating (buttons
        in direct mode). The attribution target is stamped on the ticket so
        whichever way the score arrives (button click or a digit reply) it
        reaches the AI or the operator who closed the dialog."""
        text = "Диалог со специалистом завершен!\nСпасибо за обращение в техподдержку! 🙌"
        payload: dict[str, Any] = {
            "message_id": "",
            "conversation_id": str(conversation_id),
        }
        if rating_target:
            ticket = await self._tickets.get_by_conversation(session, conversation_id)
            if ticket is not None:
                ticket.rating_target = rating_target
                ticket.rating_operator_id = rating_operator_id
                payload["ticket_id"] = str(ticket.id)
            text += (
                "\nОцените, пожалуйста, работу поддержки от 1 до 5 — "
                "это займёт секунду 🙂"
            )
            payload["rating_request"] = True
        message = await self._create_system_message(
            session,
            conversation_id,
            text,
        )
        payload["message_id"] = str(message.id)
        await self._outbox.register(
            session,
            event_type="message.outbound",
            aggregate_type="message",
            aggregate_id=message.id,
            idempotency_key=f"message:{message.id}",
            payload=payload,
        )

    # Follow-up "15+10" (owner request 2026-12-08): the phase-1 prompt text,
    # exactly as agreed with the orchestrator team's tech doc.
    FOLLOWUP_QUESTION_TEXT = (
        "Ваша проблема решена? Если появилась новая проблема — "
        "просто напишите её здесь."
    )

    async def resolve_followup_confirmation(
        self, session: AsyncSession, ticket: Ticket
    ) -> Ticket:
        """Owner request (2026-12-09): a short confirmation after the
        follow-up question ("решена", "помогло", "да") closes the dialog
        the same way as the AI "помогло" trigger. Caller's transaction."""
        resolved = await self._apply_status(
            session, ticket.id, TicketTrigger.AI_RESOLVED
        )
        await self.send_resolution_note(
            session, ticket.conversation_id, rating_target="AI"
        )
        await AiRunRepository().cancel_pending_for_conversation(
            session, conversation_id=ticket.conversation_id
        )
        await self._audit.log(
            session,
            actor_type=AuditActorType.AI,
            action="ai.resolved",
            entity_type="ticket",
            entity_id=ticket.id,
            details={"reason": "followup_confirmed"},
        )
        return resolved

    async def send_followup_question(
        self, session: AsyncSession, conversation_id: uuid.UUID
    ) -> Message:
        """Phase 1 of the follow-up "15+10": after 15 minutes of user
        silence in the AI stage the dialog asks whether the problem is
        solved. Caller's transaction; the note goes through the outbox like
        any system note."""
        message = await self._create_system_message(
            session,
            conversation_id,
            self.FOLLOWUP_QUESTION_TEXT,
        )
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

    async def process_followup_due(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        *,
        now: datetime,
    ) -> bool:
        """Worker entry for one due dialog (follow-up "15+10"). Own
        transaction; EVERY condition is re-checked inside it — the user may
        have written or an operator may have claimed the dialog while the
        sweep was on its way (the orchestrator doc §4.2 "проверка
        актуальности перед каждым действием")."""
        async with unit_of_work(session):
            conversation = await self._conversations.get(session, conversation_id)
            if conversation is None or conversation.mode != DialogMode.AI_ACTIVE:
                return False
            ticket = await self._tickets.get_by_conversation(session, conversation_id)
            if ticket is None or ticket.status != TicketStatus.AI_PROCESSING:
                return False
            if (
                conversation.ai_followup_close_at is not None
                and conversation.ai_followup_close_at <= now
            ):
                # Phase 2: 10 more minutes of silence — auto-close, equal to
                # the explicit "помогло" trigger (RESOLVED + rating card).
                await self._apply_status(session, ticket.id, TicketTrigger.AI_AUTO_RESOLVED)
                await self._conversations.clear_followup(session, conversation_id)
                await self.send_resolution_note(
                    session, conversation_id, rating_target="AI"
                )
                await AiRunRepository().cancel_pending_for_conversation(
                    session, conversation_id=conversation_id
                )
                await self._audit.log(
                    session,
                    actor_type=AuditActorType.AI,
                    action="ai.auto_resolved",
                    entity_type="ticket",
                    entity_id=ticket.id,
                    details={"reason": "silence_15_10"},
                )
                return True
            if (
                conversation.ai_followup_question_at is not None
                and conversation.ai_followup_question_at <= now
                and conversation.ai_followup_question_sent_at is None
            ):
                await self.send_followup_question(session, conversation_id)
                await self._conversations.mark_followup_question_sent(
                    session, conversation_id, at=now
                )
                return True
            return False

    TIMEOUT_FAREWELL_TEXT = (
        "Из-за технических ограничений, сессия была закрыта. "
        "Если проблема не решена — напишите повторно, мы продолжим работу."
    )
    TIMEOUT_OPERATOR_NOTE = (
        "Сессия завершена по таймауту (3 часа). Диалог закрыт и убран из очереди."
    )

    @routing_transaction(optimistic_ticket=True)
    async def close_on_timeout(self, session: AsyncSession, ticket_id: uuid.UUID) -> Ticket | None:
        """Owner rule (2026-11-17): the 3-hour session timeout closes the
        ticket and the dialog. The user gets a farewell note in Tag (outbox);
        the operator sees a system note in the dialog history and the dialog
        leaves their queue. Terminal: no reopen, the user's next message
        starts a new ticket. Caller's transaction."""
        ticket = await self._tickets.get(session, ticket_id)
        if ticket is None:
            raise StateConflict(f"Ticket {ticket_id} not found")
        if ticket.status in (TicketStatus.RESOLVED, TicketStatus.CLOSED):
            return None
        ticket = await self._apply_status(session, ticket_id, TicketTrigger.SESSION_TIMEOUT)
        conversation = await self._conversations.get(session, ticket.conversation_id)
        if conversation is not None and conversation.mode != DialogMode.CLOSED:
            new_mode = next_dialog_mode(
                str(conversation.mode), DialogTrigger.CONVERSATION_CLOSED
            )
            await self._conversations.change_mode(
                session,
                conversation.id,
                from_mode=conversation.mode,
                to_mode=DialogMode(new_mode),
                expected_state_version=conversation.state_version,
            )
        await self._sessions.end_active(session, ticket.conversation_id)
        # The user-facing farewell goes out through Tag like any reply.
        farewell = await self._create_system_message(
            session, ticket.conversation_id, self.TIMEOUT_FAREWELL_TEXT
        )
        await self._outbox.register(
            session,
            event_type="message.outbound",
            aggregate_type="message",
            aggregate_id=farewell.id,
            idempotency_key=f"message:{farewell.id}",
            payload={
                "message_id": str(farewell.id),
                "conversation_id": str(ticket.conversation_id),
            },
        )
        # The operator-facing note stays in the history only (no outbox).
        await self._create_system_message(
            session, ticket.conversation_id, self.TIMEOUT_OPERATOR_NOTE
        )
        await self._audit.log(
            session,
            actor_type=AuditActorType.SYSTEM,
            action="ticket.timeout_closed",
            entity_type="ticket",
            entity_id=ticket.id,
            details={"conversation_id": str(ticket.conversation_id)},
        )
        if ticket.assignee_id:
            await self._apply_pending(session, ticket.assignee_id)
        return ticket

    async def close_timed_out(
        self, factory: async_sessionmaker[AsyncSession]
    ) -> int:
        """Worker step: close every non-terminal ticket whose dialog has no
        unexpired ACTIVE session. One transaction per ticket; a failure on
        one dialog does not block the rest."""
        now = datetime.now(UTC)
        async with factory() as session:
            ticket_ids = await self._tickets.list_timed_out(session, now=now)
        closed = 0
        for ticket_id in ticket_ids:
            async with factory() as session:
                try:
                    async with unit_of_work(session):
                        if await self.close_on_timeout(session, ticket_id) is not None:
                            closed += 1
                except StateConflict:
                    logger.warning("Timeout close skipped for %s", ticket_id)
        return closed

    async def breach_overdue_slas(
        self, factory: async_sessionmaker[AsyncSession]
    ) -> int:
        """Worker step (owner request 2026-11-19): flag every OPEN ticket
        whose 15-minute reply deadline has passed. The history gets a
        `sla_breached` row and a WS event refreshes the workspace."""
        now = datetime.now(UTC)
        async with factory() as session:
            overdue = await self._tickets.list_overdue_sla(session, now=now)
            breached = 0
            if overdue:
                await session.execute(select(Conversation.id).where(
                    Conversation.id.in_([ticket.conversation_id for ticket in overdue]),
                ).order_by(Conversation.id).with_for_update(read=True, key_share=True))
            async with routing_notifications(session):
                for ticket in sorted(overdue, key=lambda row: row.id):
                    deadline = ticket.sla_deadline
                    if deadline is None:
                        continue
                    marked = await self._tickets.mark_sla_breached(
                        session, ticket.id, at=now, observed_deadline=deadline,
                    )
                    if marked:
                        await session.refresh(ticket)
                        await ticket_notification(
                            session, ticket, recipient_id=ticket.assignee_id, kind="sla.breached",
                            source_key=f"sla.breached:{ticket.id}:{deadline.isoformat()}",
                        )
                        breached += 1
            await session.commit()
        if breached:
            try:
                from app.config import get_settings
                from app.infra.redis_client import RedisClient

                await RedisClient(get_settings().redis_url).publish_event(
                    '{"type": "tickets.changed"}'
                )
            except Exception:  # noqa: BLE001 - redis trouble must not break the sweep
                logger.warning("SLA breach event not published")
        return breached

    async def create_bot_note(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        text: str,
    ) -> Message:
        """Public system note to the user (rating answers)."""
        return await self._create_system_message(session, conversation_id, text)

    async def _create_system_message(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        text: str,
    ) -> Message:
        sequence = await self._conversations.allocate_sequence(
            session, conversation_id
        )
        return await self._messages.create(
            session,
            conversation_id=conversation_id,
            sequence_no=sequence,
            author_type=MessageAuthorType.SYSTEM,
            delivery_state=MessageDeliveryState.DELIVERED,
            text=text,
        )

    async def _lock_assignment(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        assignee_id: uuid.UUID | None = None,
    ) -> Ticket | None:
        ticket = await self._routing.lock_ticket(session, ticket_id)
        if ticket is not None:
            operator_ids = {
                value for value in (ticket.assignee_id, ticket.pending_assignee_id, assignee_id)
                if value is not None
            }
            for operator_id in sorted(operator_ids):
                await self._operators.lock(session, operator_id)
        return ticket

    async def _assignment_notifications(
        self, session: AsyncSession, ticket: Ticket, *, event_id: uuid.UUID,
        previous_assignee: uuid.UUID | None, previous_pending: uuid.UUID | None,
        actor_id: uuid.UUID | None = None,
    ) -> None:
        assignee_id, pending_id = ticket.assignee_id, ticket.pending_assignee_id
        target_id = pending_id if pending_id != previous_pending and pending_id else assignee_id
        data = {}
        for field, operator_id in (
            ("actor_name", actor_id), ("previous_operator_name", previous_assignee),
            ("target_operator_name", target_id),
        ):
            if operator_id is not None:
                operator = await self._operators.get(session, operator_id)
                if operator is not None:
                    data[field] = operator.display_name or operator.email.split("@")[0]
        notifications: list[tuple[uuid.UUID | None, str, dict[str, str]]] = []
        was_pending = previous_pending is not None and previous_pending != previous_assignee
        fulfilled = was_pending and previous_pending == assignee_id
        if was_pending and previous_pending != pending_id and not fulfilled:
            notifications.append((previous_pending, "assignment.cancelled", {
                **data, "reason": "unassigned" if assignee_id is None and pending_id is None
                else "replaced",
            }))
        if pending_id != previous_pending and pending_id is not None:
            notifications.append((pending_id, "assignment.pending", data))
        if fulfilled and (previous_pending != pending_id or assignee_id != previous_assignee):
            notifications.append((assignee_id, "assignment.fulfilled", data))
        elif assignee_id != previous_assignee and assignee_id is not None:
            notifications.append((assignee_id, "ticket.transferred" if previous_assignee
                                  else "ticket.assigned", data))
        if previous_assignee is not None and previous_assignee != assignee_id:
            notifications.append((previous_assignee, "ticket.unassigned", data))
        for recipient, kind, details in sorted(notifications, key=lambda item: str(item[0])):
            await ticket_notification(
                session, ticket, recipient_id=recipient, source_key=f"{kind}:{event_id}",
                kind=kind, actor_id=actor_id, data=details,
            )

    @routing_transaction(owns_transaction=True)
    async def assign(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        assignee_id: uuid.UUID | None,
        actor_id: uuid.UUID,
    ) -> tuple[Ticket, bool]:
        ticket = await self._lock_assignment(session, ticket_id, assignee_id)
        if ticket is None:
            raise ValueError(f"Ticket {ticket_id} not found")
        if ticket.status in (TicketStatus.RESOLVED, TicketStatus.CLOSED):
            raise ValueError(
                f"Ticket {ticket_id} is {ticket.status.value} and cannot be assigned"
            )
        if ticket.assignee_id == assignee_id and ticket.pending_assignee_id is None:
            return ticket, False
        previous_assignee = ticket.assignee_id
        previous_pending = ticket.pending_assignee_id
        assignee = None
        if assignee_id is not None:
            assignee = await self._operators.get(session, assignee_id)
            if assignee is None:
                raise ValueError(f"Operator {assignee_id} not found")
            if not assignee.is_active:
                raise ValueError(f"Operator {assignee_id} is deactivated")
            load = await self._tickets.count_active_for(session, assignee_id)
            if load >= assignee.max_active_tickets and ticket.assignee_id != assignee_id:
                if previous_pending == assignee_id:
                    return ticket, True
                await self._tickets.set_pending_assignee(
                    session, ticket_id, pending_assignee_id=assignee_id
                )
                event = await AuditRepository().log(
                    session,
                    actor_type=AuditActorType.OPERATOR,
                    action="ticket.assignment_queued",
                    entity_type="ticket",
                    entity_id=ticket_id,
                    actor_id=actor_id,
                    details={"assignee_id": str(assignee_id)},
                )
                await session.refresh(ticket)
                await self._assignment_notifications(
                    session, ticket, event_id=event.id, previous_assignee=previous_assignee,
                    previous_pending=previous_pending, actor_id=actor_id,
                )
                return ticket, True
        await self._tickets.set_assignee(
            session, ticket_id, assignee_id=assignee_id
        )
        await self._tickets.set_pending_assignee(
            session, ticket_id, pending_assignee_id=None
        )
        await session.refresh(ticket)
        await self._claim_from_ai(session, ticket)
        event = await AuditRepository().log(
            session,
            actor_type=AuditActorType.OPERATOR,
            action="ticket.assigned",
            entity_type="ticket",
            entity_id=ticket_id,
            actor_id=actor_id,
            details={"assignee_id": str(assignee_id) if assignee_id else None},
        )
        await self._assignment_notifications(
            session, ticket, event_id=event.id, previous_assignee=previous_assignee,
            previous_pending=previous_pending, actor_id=actor_id,
        )
        if assignee is not None:
            await self._notify_assignment(session, ticket.conversation_id)
        if previous_assignee is not None and previous_assignee != assignee_id:
            await self._apply_pending(session, previous_assignee)
        # Orchestrator push (tech doc v1.1 §6): operator changed.
        await emit_dialog_event(session, ticket_id)
        return ticket, False

    async def _claim_from_ai(self, session: AsyncSession, ticket: Ticket) -> None:
        """Pull the dialog out of the AI when an operator takes the ticket:
        AI_ACTIVE -> HUMAN_ACTIVE, AI_PROCESSING -> OPEN. No-op in human
        dialogs. Caller's transaction."""
        conversation = await self._conversations.get(
            session, ticket.conversation_id
        )
        if conversation is None or conversation.mode != DialogMode.AI_ACTIVE:
            return
        new_mode = next_dialog_mode(
            str(conversation.mode), DialogTrigger.OPERATOR_TOOK_OVER
        )
        await self._conversations.change_mode(
            session,
            conversation.id,
            from_mode=conversation.mode,
            to_mode=DialogMode(new_mode),
            expected_state_version=conversation.state_version,
        )
        if ticket.status in (TicketStatus.AI_PROCESSING, TicketStatus.NEW):
            # Owner (2026-11-18): assignment IS "В работе" — including a
            # greeting-stage ticket that never reached AI_PROCESSING yet.
            await self._apply_status(session, ticket.id, TicketTrigger.OPERATOR_CLAIM)

    async def _apply_pending(self, session: AsyncSession, operator_id: uuid.UUID) -> None:
        operator = await self._operators.lock(session, operator_id)
        if operator is None or not operator.is_active:
            return
        load = await self._tickets.count_active_for(session, operator_id)
        while load < operator.max_active_tickets:
            candidates = await self._routing.candidates(
                session, pending_for=operator_id, limit=operator.max_active_tickets - load
            )
            if not candidates:
                return
            for ticket_id in candidates:
                pending = await self._lock_assignment(session, ticket_id)
                if (
                    pending is None
                    or pending.pending_assignee_id != operator_id
                    or pending.status in (TicketStatus.RESOLVED, TicketStatus.CLOSED)
                ):
                    continue
                previous_assignee = pending.assignee_id
                consumes_slot = previous_assignee != operator_id
                await self._tickets.set_assignee(
                    session, pending.id, assignee_id=operator_id
                )
                await self._tickets.set_pending_assignee(
                    session, pending.id, pending_assignee_id=None
                )
                await self._claim_from_ai(session, pending)
                event = await AuditRepository().log(
                    session,
                    actor_type=AuditActorType.SYSTEM,
                    action="ticket.assigned",
                    entity_type="ticket",
                    entity_id=pending.id,
                    details={
                        "assignee_id": str(operator_id),
                        "deferred_applied": True,
                    },
                )
                await self._assignment_notifications(
                    session, pending, event_id=event.id, previous_assignee=previous_assignee,
                    previous_pending=operator_id,
                )
                await self._notify_assignment(session, pending.conversation_id)
                # Orchestrator push (tech doc v1.1 §6): deferred assignment
                # landed - operator changed without a status change.
                await session.refresh(pending)
                await emit_dialog_event(session, pending.id)
                load += int(consumes_slot)

    @routing_transaction(owns_transaction=True)
    async def release_operator_tickets(
        self, session: AsyncSession, operator_id: uuid.UUID
    ) -> int:
        await self._operators.lock(session, operator_id)
        released = 0
        while True:
            candidates = await self._routing.candidates(session, assigned_to=operator_id)
            if not candidates:
                break
            for ticket_id in candidates:
                ticket = await self._lock_assignment(session, ticket_id)
                if (
                    ticket is None
                    or ticket.assignee_id != operator_id
                    or ticket.status in (TicketStatus.RESOLVED, TicketStatus.CLOSED)
                ):
                    continue
                await self._tickets.set_assignee(session, ticket.id, assignee_id=None)
                if ticket.priority == "NORMAL":
                    await self._tickets.set_priority(session, ticket.id, priority="HIGH")
                event = await AuditRepository().log(
                    session,
                    actor_type=AuditActorType.SYSTEM,
                    action="ticket.released",
                    entity_type="ticket",
                    entity_id=ticket.id,
                    details={
                        "operator_id": str(operator_id),
                        "reason": "presence_not_active",
                    },
                )
                await ticket_notification(
                    session, ticket, recipient_id=operator_id, kind="ticket.unassigned",
                    source_key=f"ticket.unassigned:{event.id}",
                )
                # Orchestrator push (tech doc v1.1 §6): unassign changes both
                # the operator and the outcome (handoff_accepted ->
                # handoff_requested).
                await session.refresh(ticket)
                await emit_dialog_event(session, ticket.id)
                released += 1
        await self._clear_pending_for(session, operator_id)
        await self._auto_route_queue(session)
        return released

    async def _clear_pending_for(
        self, session: AsyncSession, operator_id: uuid.UUID
    ) -> None:
        while True:
            candidates = await self._routing.candidates(session, pending_for=operator_id)
            if not candidates:
                return
            for ticket_id in candidates:
                ticket = await self._lock_assignment(session, ticket_id)
                if (
                    ticket is None
                    or ticket.pending_assignee_id != operator_id
                    or ticket.status in (TicketStatus.RESOLVED, TicketStatus.CLOSED)
                ):
                    continue
                await self._tickets.set_pending_assignee(
                    session, ticket.id, pending_assignee_id=None
                )
                event = await AuditRepository().log(
                    session,
                    actor_type=AuditActorType.SYSTEM,
                    action="ticket.pending_cleared",
                    entity_type="ticket",
                    entity_id=ticket.id,
                    details={
                        "operator_id": str(operator_id),
                        "reason": "presence_not_active",
                    },
                )
                await ticket_notification(
                    session, ticket, recipient_id=operator_id,
                    kind="assignment.cancelled",
                    source_key=f"assignment.cancelled:{event.id}",
                    data={"reason": "presence_not_active"},
                )

    async def _auto_route_queue(self, session: AsyncSession) -> int:
        candidates = await self._routing.candidates(session)
        if not candidates:
            return 0
        candidates.reverse()
        operators = await self._operators.active_loads(session)
        heap = [
            (load, operator.email.casefold(), operator.id)
            for operator, load in operators if load < operator.max_active_tickets
        ]
        heapq.heapify(heap)
        profiles = {operator.id: operator for operator, _ in operators}
        locked: set[uuid.UUID] = set()
        assigned = 0
        while heap:
            if not candidates:
                candidates = await self._routing.candidates(session)
                candidates.reverse()
                if not candidates:
                    break
            load, login, operator_id = heapq.heappop(heap)
            if operator_id not in locked:
                operator = await self._operators.lock(session, operator_id)
                if (
                    operator is None
                    or not operator.is_active
                    or operator.presence_status != PresenceStatus.ACTIVE
                ):
                    continue
                locked.add(operator_id)
                profiles[operator_id] = operator
                login = operator.email.casefold()
                load = await self._tickets.count_active_for(session, operator_id)
                if load < operator.max_active_tickets:
                    heapq.heappush(heap, (load, login, operator_id))
                continue
            ticket_id = candidates.pop()
            ticket = await self._routing.lock_ticket(session, ticket_id)
            if (
                ticket is None
                or ticket.assignee_id is not None
                or ticket.status in (
                    TicketStatus.RESOLVED, TicketStatus.CLOSED, TicketStatus.AI_PROCESSING
                )
            ):
                heapq.heappush(heap, (load, login, operator_id))
                continue
            if ticket.pending_assignee_id is not None:
                await self._operators.lock(session, ticket.pending_assignee_id)
            await self._tickets.set_assignee(session, ticket.id, assignee_id=operator_id)
            await self._claim_from_ai(session, ticket)
            event = await AuditRepository().log(
                session,
                actor_type=AuditActorType.SYSTEM,
                action="ticket.assigned",
                entity_type="ticket",
                entity_id=ticket.id,
                details={"assignee_id": str(operator_id), "auto": True},
            )
            await self._assignment_notifications(
                session, ticket, event_id=event.id, previous_assignee=None,
                previous_pending=ticket.pending_assignee_id,
            )
            await self._notify_assignment(session, ticket.conversation_id)
            # Orchestrator push (tech doc v1.1 §6): auto-assignment changed
            # the operator (and possibly the status via _claim_from_ai).
            await session.refresh(ticket)
            await emit_dialog_event(session, ticket.id)
            assigned += 1
            load += 1
            if load < profiles[operator_id].max_active_tickets:
                heapq.heappush(heap, (load, login, operator_id))
        return assigned

    async def set_priority(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        priority: str,
        actor_id: uuid.UUID,
    ) -> Ticket:
        """Set the priority (NORMAL/HIGH/URGENT); operator action. Own tx."""
        async with unit_of_work(session):
            ticket = await self._tickets.get(session, ticket_id)
            if ticket is None:
                raise ValueError(f"Ticket {ticket_id} not found")
            await self._tickets.set_priority(session, ticket_id, priority=priority)
            await session.refresh(ticket)
            await self._audit.log(
                session,
                actor_type=AuditActorType.OPERATOR,
                action="ticket.priority_changed",
                entity_type="ticket",
                entity_id=ticket_id,
                actor_id=actor_id,
                details={"priority": priority},
            )
            return ticket

    @routing_transaction(owns_transaction=True, optimistic_ticket=True)
    async def set_category(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        category_id: uuid.UUID | None,
        actor_id: uuid.UUID,
    ) -> Ticket:
        ticket = await self._tickets.get(session, ticket_id)
        if ticket is None:
            raise ValueError(f"Ticket {ticket_id} not found")
        await TicketSnapshotService().validate_category(session, category_id)
        await self._tickets.set_category(session, ticket_id, category_id=category_id)
        await session.refresh(ticket)
        await self._audit.log(
            session,
            actor_type=AuditActorType.OPERATOR,
            action="ticket.category_changed",
            entity_type="ticket",
            entity_id=ticket_id,
            actor_id=actor_id,
            details={"category_id": str(category_id) if category_id else None},
        )
        return ticket

    async def add_tag(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        tag_name: str,
        actor_id: uuid.UUID,
    ) -> Tag:
        """Attach a tag by name (get_or_create, P-23); idempotent.
        Own transaction."""
        async with unit_of_work(session):
            ticket = await self._tickets.get(session, ticket_id)
            if ticket is None:
                raise ValueError(f"Ticket {ticket_id} not found")
            tag = await self._tags.get_or_create_by_name(session, name=tag_name)
            linked = await self._tags.list_for_ticket(session, ticket_id)
            if not any(t.id == tag.id for t in linked):
                await self._tags.link(session, ticket_id=ticket_id, tag=tag)
                await self._audit.log(
                    session,
                    actor_type=AuditActorType.OPERATOR,
                    action="ticket.tag_added",
                    entity_type="ticket",
                    entity_id=ticket_id,
                    actor_id=actor_id,
                    details={"tag_id": str(tag.id), "tag_name": tag.name},
                )
            return tag

    async def remove_tag(
        self,
        session: AsyncSession,
        ticket_id: uuid.UUID,
        *,
        tag_id: uuid.UUID,
        actor_id: uuid.UUID,
    ) -> None:
        """Detach a tag; the tag row itself survives (P-23). Own transaction."""
        async with unit_of_work(session):
            ticket = await self._tickets.get(session, ticket_id)
            if ticket is None:
                raise ValueError(f"Ticket {ticket_id} not found")
            removed = await self._tags.unlink(
                session, ticket_id=ticket_id, tag_id=tag_id
            )
            if not removed:
                raise ValueError(f"Tag {tag_id} is not linked to ticket {ticket_id}")
            await self._audit.log(
                session,
                actor_type=AuditActorType.OPERATOR,
                action="ticket.tag_removed",
                entity_type="ticket",
                entity_id=ticket_id,
                actor_id=actor_id,
                details={"tag_id": str(tag_id)},
            )

    async def list_tags(
        self, session: AsyncSession, ticket_id: uuid.UUID
    ) -> list[Tag]:
        return await self._tags.list_for_ticket(session, ticket_id)

    async def accept_handoff(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        *,
        actor_id: uuid.UUID,
    ) -> None:
        """The operator claims the dialog offered by AI (D-014 one way):
        HUMAN_PENDING -> HUMAN_ACTIVE, the open handoff becomes accepted.
        Own transaction. Idempotency: accepting twice is an error (410-style
        ValueError; the API maps it to 409)."""
        async with unit_of_work(session):
            handoff = await self._handoffs.get_accepted(session, conversation_id=conversation_id)
            if handoff is not None:
                raise ValueError(f"Handoff of conversation {conversation_id} is already accepted")
            conversation = await self._conversations.get(session, conversation_id)
            if conversation is None:
                raise ValueError(f"Conversation {conversation_id} not found")
            if conversation.mode != DialogMode.HUMAN_PENDING:
                raise ValueError(
                    f"Conversation {conversation_id} is not awaiting an operator "
                    f"(mode={conversation.mode})"
                )
            # Claim: HUMAN_PENDING -> HUMAN_ACTIVE (docs/01 §4).
            new_mode = next_dialog_mode(
                str(conversation.mode), DialogTrigger.OPERATOR_TOOK_OVER
            )
            await self._conversations.change_mode(
                session,
                conversation.id,
                from_mode=conversation.mode,
                to_mode=DialogMode(new_mode),
                expected_state_version=conversation.state_version,
            )
            # Mark the newest open handoff accepted (partial unique: one).
            await self._handoffs.accept_latest_open(session, conversation_id=conversation_id)
            await self._audit.log(
                session,
                actor_type=AuditActorType.OPERATOR,
                action="handoff.accepted",
                entity_type="conversation",
                entity_id=conversation_id,
                actor_id=actor_id,
            )
