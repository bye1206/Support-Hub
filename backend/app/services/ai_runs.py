"""AI orchestration (stage 6, D-043): one gateway roundtrip per user message.

Flow: a user message in an AI dialog moves the ticket to AI_PROCESSING
(MessageService); the trigger event lands in the outbox; the worker's
fallback enqueues `process_ai_runs`, which registers (dedup) a run and
executes it against the RAG Assistant Gateway SYNCHRONOUSLY (30-60 s).

Run lifecycle and failure policy (D-043, Q-04): the gateway has no
idempotency, so a failed run is NEVER auto-retried - a repeated POST would
create a second LLM message on their side. The run is FAILED, the ticket
stays AI_PROCESSING; the operator or the user's next message unblocks the
dialog.

Trigger codes (D-043 §7): `resolved` closes the ticket (no message is
published), `operator` hands the dialog to a human (D-014: no way back to
AI). Unknown code-like answers are rendered as text (see triggers.py).
"""

import asyncio
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import get_settings
from app.domain.exceptions import StateConflict, TransitionNotAllowed
from app.domain.state_machines import DialogTrigger, TicketTrigger, next_dialog_mode
from app.integrations.ai.gateway_client import (
    AssistantGatewayClient,
    GatewayAnswer,
    GatewayError,
)
from app.integrations.ai.triggers import TriggerKind, detect_trigger
from app.models import (
    AiProcessingRun,
    AiRunStatus,
    AuditActorType,
    Conversation,
    DialogMode,
    HandoffReason,
    HelpedOffer,
    Message,
    MessageAuthorType,
    MessageDeliveryState,
    OutboxEvent,
    Ticket,
    TicketStatus,
)
from app.repositories.ai_runs import AiHandoffRepository, AiRunRepository
from app.repositories.conversations import ConversationRepository
from app.repositories.messages import MessageRepository
from app.repositories.tags import TagRepository
from app.repositories.tickets import TicketRepository
from app.services.audit import AuditService
from app.services.helped_buttons import register_offer
from app.services.messages import MessageService
from app.services.outbox import OutboxService
from app.services.tickets import TicketService

logger = logging.getLogger(__name__)

AI_ERROR_TEXT = (
    "Не удалось подготовить ответ. Попробуйте написать ещё раз "
    "или обратитесь к специалисту."
)

RUN_STALE_AFTER = timedelta(minutes=5)

HANDOFF_QUEUED_TEXT = (
    "Сейчас нет свободных специалистов. Ваше обращение в очереди — "
    "подключим специалиста, как только он освободится"
)


class GatewayProtocol(Protocol):
    async def create_chat(self, *, title: str, x_user_id: str) -> int: ...

    async def send_message(
        self, *, chat_id: int, query: str, x_user_id: str
    ) -> GatewayAnswer: ...


def build_gateway_from_settings() -> AssistantGatewayClient:
    settings = get_settings()
    return AssistantGatewayClient(
        base_url=settings.ai_gateway_base_url,
        api_key=settings.ai_gateway_api_key,
        timeout_seconds=settings.ai_gateway_timeout_seconds,
    )


class AiRunService:
    def __init__(
        self,
        gateway: GatewayProtocol | None = None,
        runs: AiRunRepository | None = None,
        handoffs: AiHandoffRepository | None = None,
        conversations: ConversationRepository | None = None,
        messages: MessageRepository | None = None,
        message_service: MessageService | None = None,
        tickets: TicketRepository | None = None,
        tags: TagRepository | None = None,
        indicator_sender: Any = None,
    ) -> None:
        self._gateway = gateway
        self._runs = runs or AiRunRepository()
        self._handoffs = handoffs or AiHandoffRepository()
        self._conversations = conversations or ConversationRepository()
        self._messages = messages or MessageRepository()
        self._message_service = message_service or MessageService()
        self._tickets = tickets or TicketRepository()
        self._tags = tags or TagRepository()
        self._indicator_sender = indicator_sender

    # --- registration -------------------------------------------------

    async def register_run(
        self,
        session: AsyncSession,
        *,
        conversation: Conversation,
        message: Message,
    ) -> AiProcessingRun | None:
        """Create the run for one user message, inside the caller's transaction.

        Only USER messages in AI_ACTIVE dialogs are processed by the AI;
        anything else (operator dialogue, closed dialog) returns None. A
        re-delivered trigger dedups to None (UNIQUE input+attempt)."""
        if conversation.mode != DialogMode.AI_ACTIVE:
            return None
        if message.author_type != MessageAuthorType.USER:
            return None
        return await self._runs.register(
            session,
            conversation_id=conversation.id,
            input_message_id=message.id,
            request_id=uuid.uuid4(),
        )

    async def ensure_run_for_message(
        self, session_factory: async_sessionmaker[AsyncSession], message_id: uuid.UUID
    ) -> uuid.UUID | None:
        """Worker fallback entry: register the run for an ingested message.

        Separate transaction (the ingress transaction is long committed).
        Returns the dialog id when a NEW run is ready for processing."""
        async with session_factory() as session:
            message = await session.get(Message, message_id)
            if message is None:
                logger.warning("AI trigger for missing message %s", message_id)
                return None
            conversation = await self._conversations.get(session, message.conversation_id)
            if conversation is None:
                return None
            run = await self.register_run(session, conversation=conversation, message=message)
            if run is None:
                return None
            await session.commit()
            return conversation.id

    async def recover_stale_runs(
        self, session_factory: async_sessionmaker[AsyncSession], *, limit: int = 10
    ) -> int:
        async with session_factory() as session:
            stale = await self._runs.stale_running(
                session, older_than=datetime.now(UTC) - RUN_STALE_AFTER, limit=limit
            )
            for run in stale:
                await self._runs.mark_failed(
                    session, run, error="AI run exceeded recovery deadline"
                )
                await self._queue_indicator_cleanup(
                    session, run.id, run.indicator_post_id, text=AI_ERROR_TEXT
                )
            await session.commit()
        async with session_factory() as session:
            orphaned = await self._runs.terminal_indicators_without_cleanup(
                session, limit=limit
            )
            for run in orphaned:
                await self._queue_indicator_cleanup(
                    session, run.id, run.indicator_post_id,
                    text=AI_ERROR_TEXT if run.status == AiRunStatus.FAILED else None,
                )
            await session.commit()
        return len(stale)

    # --- processing ---------------------------------------------------

    async def process_pending(
        self,
        session_factory: async_sessionmaker[AsyncSession],
        *,
        limit: int = 10,
    ) -> int:
        """Worker entry: process pending runs, at most one per dialog.

        The HTTP call happens OUTSIDE any DB transaction (30-60 s per the
        contract §5); only claim/apply are transactional."""
        async with session_factory() as session:
            conversation_ids = await self._runs.pending_conversation_ids(
                session, limit=limit
            )
            await session.commit()
        # Perf (2026-11-17): dialogs used to run sequentially — one slow
        # gateway answer (up to ~130 s) delayed every other dialog by that
        # much. The HTTP call happens per-dialog outside any DB transaction
        # (contract §5), so the claims are independent and safe to run
        # concurrently; each dialog keeps its own session/claim.
        results = await asyncio.gather(
            *(
                self._process_conversation(session_factory, conversation_id)
                for conversation_id in conversation_ids
            )
        )
        return sum(results)

    async def _process_conversation(
        self,
        session_factory: async_sessionmaker[AsyncSession],
        conversation_id: uuid.UUID,
    ) -> int:
        # Tx 1: claim the run and gather everything the call needs.
        async with session_factory() as session:
            await session.execute(
                select(Conversation.id).where(Conversation.id == conversation_id).with_for_update()
            )
            running = await session.scalar(
                select(AiProcessingRun.id).where(
                    AiProcessingRun.conversation_id == conversation_id,
                    AiProcessingRun.status == AiRunStatus.RUNNING,
                ).limit(1)
            )
            if running is not None:
                return 0
            run = await self._runs.claim_next_pending(
                session, conversation_id=conversation_id
            )
            if run is None:
                return 0
            conversation = await self._conversations.get(session, conversation_id)
            input_message = await self._messages.get(session, run.input_message_id)
            if conversation is None or input_message is None:
                await self._runs.mark_failed(
                    session, run, error="conversation or input message disappeared"
                )
                await session.commit()
                return 1
            user_id = conversation.user_id
            # Owner request (2026-11-19): the gateway is text-only; an
            # attachment-only message still needs a non-empty query.
            query = input_message.text
            helped_no = False
            post_id = input_message.external_post_id or ""
            if post_id.startswith("helped:no:"):
                offer_id = post_id.removeprefix("helped:no:")
                try:
                    parsed_offer_id = uuid.UUID(offer_id)
                    if str(parsed_offer_id) == offer_id:
                        offer = await session.get(HelpedOffer, parsed_offer_id)
                        helped_no = bool(
                            offer is not None
                            and offer.choice == "no"
                            and offer.conversation_id == conversation_id
                        )
                except ValueError:
                    pass
            if helped_no:
                query = "__helped_no__"
            if not query.strip():
                from app.repositories.attachments import AttachmentRepository

                attached = await AttachmentRepository().for_message(
                    session, input_message.id
                )
                names = ", ".join(a.file_name for a in attached) or "файл"
                query = f"[Пользователь отправил вложение: {names}]"
            cached_chat_id = conversation.ai_chat_id
            run_id = run.id
            await session.commit()

        if helped_no and cached_chat_id is None:
            await self._fail_run_quietly(session_factory, run_id, "Helped NO has no gateway chat")
            logger.warning("Helped NO without gateway chat: conversation=%s", conversation_id)
            return 1
        if self._indicator_sender is not None:
            try:
                post_id = await self._indicator_sender.send_processing_indicator(
                    str(conversation_id), session_factory
                )
                try:
                    async with session_factory() as session:
                        run = await session.scalar(
                            select(AiProcessingRun).where(AiProcessingRun.id == run_id)
                            .with_for_update()
                        )
                        if run is not None and run.status == AiRunStatus.RUNNING:
                            run.indicator_post_id = post_id
                        else:
                            await self._queue_indicator_cleanup(session, run_id, post_id)
                        await session.commit()
                except Exception:
                    logger.exception("AI indicator post ID could not be saved: run=%s", run_id)
                    try:
                        await self._indicator_sender.remove_processing_indicator(post_id)
                    except Exception:
                        logger.exception("AI indicator removal failed: post=%s", post_id)
            except Exception:
                logger.warning(
                    "AI indicator unavailable: conversation=%s",
                    conversation_id, exc_info=True,
                )
        gateway = self._gateway or build_gateway_from_settings()
        # Outside tx: no idempotency on their side, no retries (D-043).
        try:
            chat_id = cached_chat_id
            if chat_id is None:
                chat_id = await gateway.create_chat(
                    title=f"Support Hub dialog {conversation_id}",
                    x_user_id=str(user_id),
                )
            answer = await gateway.send_message(
                chat_id=chat_id, query=query, x_user_id=str(user_id)
            )
        except GatewayError as exc:
            async with session_factory() as session:
                run = await self._runs.get(session, run_id)
                if run is not None and run.status == AiRunStatus.RUNNING:
                    await self._runs.mark_failed(session, run, error=str(exc))
                    await self._queue_indicator_cleanup(
                        session, run.id, run.indicator_post_id, text=AI_ERROR_TEXT
                    )
                    await session.commit()
            logger.warning(
                "AI run failed (no retry, D-043): conversation=%s error=%s",
                conversation_id,
                exc,
            )
            return 1

        async with session_factory() as session:
            try:
                await self._apply_answer(
                    session, run_id=run_id, answer=answer, chat_id=chat_id
                )
                await session.commit()
            except Exception as exc:
                # Unexpected apply failure (e.g. concurrent operator action):
                # the run is terminal, the ticket stays AI_PROCESSING.
                await session.rollback()
                await self._fail_run_quietly(session_factory, run_id, str(exc))
                logger.exception("AI run apply failed: conversation=%s", conversation_id)
            return 1

    async def _fail_run_quietly(
        self,
        session_factory: async_sessionmaker[AsyncSession],
        run_id: uuid.UUID,
        error: str,
    ) -> None:
        """Best-effort terminal marking; never raises (worker context)."""
        try:
            async with session_factory() as session:
                run = await self._runs.get(session, run_id)
                if run is not None and run.status == AiRunStatus.RUNNING:
                    await self._runs.mark_failed(session, run, error=error)
                    await self._queue_indicator_cleanup(
                        session, run.id, run.indicator_post_id, text=AI_ERROR_TEXT
                    )
                    await session.commit()
        except Exception:
            logger.exception("Failed to mark run %s FAILED", run_id)

    async def _apply_answer(
        self,
        session: AsyncSession,
        *,
        run_id: uuid.UUID,
        answer: GatewayAnswer,
        chat_id: int,
    ) -> None:
        """Apply the finished gateway answer in one transaction."""
        run = await session.scalar(
            select(AiProcessingRun).where(AiProcessingRun.id == run_id).with_for_update()
        )
        if run is None or run.status != AiRunStatus.RUNNING:
            return
        conversation = await self._conversations.get(session, run.conversation_id)
        ticket = await self._require_ticket(session, run.conversation_id)
        await session.refresh(ticket, with_for_update=True)
        if (
            conversation is None
            or conversation.mode != DialogMode.AI_ACTIVE
            or ticket.status != TicketStatus.AI_PROCESSING
        ):
            await self._runs.mark_cancelled(session, run)
            await self._queue_indicator_cleanup(session, run.id, run.indicator_post_id)
            return
        # Cache the gateway chat id on the dialog (one dialog = one chat).
        if conversation.ai_chat_id is None:
            await self._conversations.set_ai_chat_id(
                session, conversation.id, chat_id=chat_id
            )

        # v1.2 (2026-12): the orchestrator's recognized services become
        # ticket tags — for EVERY outcome (answer / resolved / operator),
        # applied in this same transaction before the trigger handling.
        if answer.services:
            ticket = await self._require_ticket(session, conversation.id)
            await self._apply_service_tags(session, ticket, answer.services)

        trigger = detect_trigger(answer.answer)
        if trigger == TriggerKind.RESOLVED:
            await self._apply_resolved(session, run, conversation, chat_id)
            await self._queue_indicator_cleanup(session, run.id, run.indicator_post_id)
            return
        if trigger == TriggerKind.OPERATOR:
            try:
                async with session.begin_nested():
                    await self._apply_handoff(session, run, conversation, chat_id)
            except StateConflict:
                await session.refresh(run)
                await self._runs.mark_cancelled(session, run)
            await self._queue_indicator_cleanup(session, run.id, run.indicator_post_id)
            return

        # Normal answer: publish as an AI message (FSM AI_REPLY -> OPEN).
        try:
            result = await self._message_service.publish_ai_answer(
                session, conversation_id=conversation.id, text=answer.answer,
                helped_buttons=answer.buttons, indicator_post_id=run.indicator_post_id,
            )
        except TransitionNotAllowed:
            await self._runs.mark_cancelled(session, run)
            await self._queue_indicator_cleanup(session, run.id, run.indicator_post_id)
            return
        if answer.buttons:
            await register_offer(
                session, message_id=result.message.id, ticket_id=result.ticket.id,
                conversation_id=conversation.id,
            )
        await self._runs.mark_succeeded(
            session,
            run,
            response_message_id=result.message.id,
            external_chat_id=chat_id,
        )
        # Owner (2026-12-08): arm the follow-up "15+10" silence timers. The
        # anchor is the USER's message time (the orchestrator's doc §4.1b —
        # NOT the answer time): 15 minutes of silence since the user last
        # spoke, then the "решена?" prompt, 10 more minutes -> auto-close.
        input_message = await self._messages.get(session, run.input_message_id)
        if input_message is not None:
            settings = get_settings()
            question_at = input_message.created_at + timedelta(
                seconds=settings.ai_followup_question_seconds
            )
            await self._conversations.set_followup_schedule(
                session,
                conversation.id,
                question_at=question_at,
                close_at=question_at + timedelta(
                    seconds=settings.ai_followup_close_seconds
                ),
            )

    async def _queue_indicator_cleanup(
        self, session: AsyncSession, run_id: uuid.UUID, post_id: str | None,
        *, text: str | None = None,
    ) -> None:
        if not post_id:
            return
        await OutboxService().register(
            session, event_type="tag.indicator_cleanup", aggregate_type="ai_run",
            aggregate_id=run_id, idempotency_key=f"tag.indicator_cleanup:{run_id}",
            payload={"post_id": post_id, "text": text},
        )

    async def _apply_resolved(
        self,
        session: AsyncSession,
        run: AiProcessingRun,
        conversation: Conversation,
        chat_id: int,
    ) -> None:
        """Trigger `resolved`: the user confirmed the problem is solved.

        No message is published (the code is not user-facing); the ticket
        goes to RESOLVED, the dialog stays AI_ACTIVE (the user's next message
        starts a NEW ticket — D-010 revised, no reopen)."""
        ticket = await self._require_ticket(session, conversation.id)
        await self._message_service.apply_ticket_trigger(
            session, ticket, TicketTrigger.AI_RESOLVED
        )
        # Owner flow step 7b (2026-11-13): "помогло" closes the dialog with
        # the same farewell note an operator's resolve sends.
        # Owner request (2026-11-19): the rating goes to the AI here.
        await TicketService().send_resolution_note(
            session, conversation.id, rating_target="AI"
        )
        await self._runs.cancel_pending_for_conversation(
            session, conversation_id=conversation.id
        )
        # The dialog left the AI stage (resolved / handoff): no follow-up.
        await self._conversations.clear_followup(session, conversation.id)
        await self._runs.mark_succeeded(
            session,
            run,
            trigger_code=get_settings().ai_trigger_resolved_code,
            external_chat_id=chat_id,
        )
        await self._audit_handoff_or_resolve(
            session, conversation.id, action="ai.resolved", run_id=run.id
        )

    async def instant_handoff(
        self,
        session: AsyncSession,
        *,
        conversation: Conversation,
        message: Message,
    ) -> bool:
        """Owner (2026-11-23): the user's explicit operator request escalates
        RIGHT HERE — the run is registered (audit trail + dedup), the dialog
        is handed to a human and routed; the gateway is never called (its
        worst case is a 115 s RAG timeout). No-op when the dialog is not in
        the AI stage anymore. Caller's transaction."""
        run = await self.register_run(
            session, conversation=conversation, message=message
        )
        if run is None:
            return False
        await self._apply_handoff(session, run, conversation, chat_id=None)
        logger.info(
            "Instant operator-request handoff for message %s", message.id
        )
        return True

    async def _apply_handoff(
        self,
        session: AsyncSession,
        run: AiProcessingRun,
        conversation: Conversation,
        chat_id: int | None = None,
    ) -> None:
        """Trigger `operator`: the dialog goes to a human (D-014, one way).

        Dialog -> HUMAN_PENDING (an operator claims it, stage 7 UI); ticket
        -> OPEN; an open handoff record waits for acceptance."""
        new_mode = next_dialog_mode(
            str(conversation.mode), DialogTrigger.HUMAN_HANDOFF
        )
        await self._conversations.change_mode(
            session,
            conversation.id,
            from_mode=conversation.mode,
            to_mode=DialogMode(new_mode),
            expected_state_version=conversation.state_version,
        )
        await self._handoffs.create(
            session,
            conversation_id=conversation.id,
            run_id=run.id,
            reason=HandoffReason.OPERATOR_TRIGGER,
            is_accepted=False,
        )
        ticket = await self._require_ticket(session, conversation.id)
        await self._message_service.apply_ticket_trigger(
            session, ticket, TicketTrigger.AI_REQUESTED_HANDOFF
        )
        # Owner flow step 9 (2026-11-13): the handed-off ticket goes to a free
        # operator right away; if everyone is at capacity it waits unassigned.
        await TicketService().route_unassigned(session)
        await self._notify_handoff_queued(session, conversation, ticket)
        await self._runs.cancel_pending_for_conversation(
            session, conversation_id=conversation.id
        )
        # The dialog left the AI stage (handoff): no follow-up timers.
        await self._conversations.clear_followup(session, conversation.id)
        await self._runs.mark_succeeded(
            session,
            run,
            trigger_code=get_settings().ai_trigger_operator_code,
            external_chat_id=chat_id,
        )
        await self._audit_handoff_or_resolve(
            session, conversation.id, action="ai.handoff_requested", run_id=run.id
        )

    async def _notify_handoff_queued(
        self,
        session: AsyncSession,
        conversation: Conversation,
        ticket: Ticket,
    ) -> None:
        await session.flush()
        await session.refresh(ticket)
        await session.refresh(conversation)
        if (
            ticket.assignee_id is not None
            or ticket.status != TicketStatus.OPEN
            or conversation.mode != DialogMode.HUMAN_PENDING
        ):
            return
        conversation_id = conversation.id
        key = f"ai.handoff_queued:{conversation_id}"
        already = await session.scalar(
            select(OutboxEvent.id).where(OutboxEvent.idempotency_key == key)
        )
        if already is not None:
            return
        async with session.begin_nested() as savepoint:
            sequence = await self._conversations.allocate_sequence(session, conversation_id)
            message = await self._messages.create(
                session,
                conversation_id=conversation_id,
                sequence_no=sequence,
                author_type=MessageAuthorType.SYSTEM,
                delivery_state=MessageDeliveryState.DELIVERED,
                text=HANDOFF_QUEUED_TEXT,
            )
            event = await OutboxService().register(
                session,
                event_type="message.outbound",
                aggregate_type="message",
                aggregate_id=message.id,
                idempotency_key=key,
                payload={
                    "message_id": str(message.id),
                    "conversation_id": str(conversation_id),
                    "text": HANDOFF_QUEUED_TEXT,
                },
            )
            if event is None:
                await savepoint.rollback()
            else:
                await AuditService().log(
                    session,
                    actor_type=AuditActorType.SYSTEM,
                    action="message.created",
                    entity_type="message",
                    entity_id=message.id,
                    details={"conversation_id": str(conversation_id)},
                )
        if event is None:
            await session.refresh(conversation)

    async def _require_ticket(
        self, session: AsyncSession, conversation_id: uuid.UUID
    ) -> Ticket:
        ticket = await self._tickets.get_by_conversation(session, conversation_id)
        if ticket is None:
            raise ValueError(f"No ticket for conversation {conversation_id}")
        return ticket

    async def _apply_service_tags(
        self,
        session: AsyncSession,
        ticket: Ticket,
        services: tuple[str, ...],
    ) -> None:
        """Map the orchestrator's service groups to ticket tags (v1.2).

        Tag names ARE the group names (1:1, no dictionary on our side);
        get_or_create by case-insensitive name, idempotent — a repeated
        group never duplicates the link. Caller's transaction."""
        linked_ids = {
            t.id for t in await self._tags.list_for_ticket(session, ticket.id)
        }
        for name in services:
            try:
                tag = await self._tags.get_or_create_by_name(session, name=name)
            except ValueError:
                # An operator deactivated this tag; skip without failing
                # the whole answer.
                logger.warning("Gateway service tag is inactive: %s", name)
                continue
            if tag.id in linked_ids:
                continue
            await self._tags.link(session, ticket_id=ticket.id, tag=tag)
            linked_ids.add(tag.id)
            await AuditService().log(
                session,
                actor_type=AuditActorType.AI,
                action="ticket.tag_added",
                entity_type="ticket",
                entity_id=ticket.id,
                details={"source": "gateway", "tag_name": tag.name},
            )

    async def _audit_handoff_or_resolve(
        self,
        session: AsyncSession,
        conversation_id: uuid.UUID,
        *,
        action: str,
        run_id: uuid.UUID,
    ) -> None:
        await AuditService().log(
            session,
            actor_type=AuditActorType.AI,
            action=action,
            entity_type="conversation",
            entity_id=conversation_id,
            details={"run_id": str(run_id)},
        )
