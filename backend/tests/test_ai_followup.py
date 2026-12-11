"""Follow-up "15+10" (owner request 2026-12-08, orchestrator tech doc).

Covered on real PostgreSQL:
- the AI answer arms PERSISTED silence timers, anchored to the USER's
  message time (not the answer time);
- phase 1: 15 minutes of silence -> the "решена?" prompt through the
  outbox, the ticket stays in the AI stage;
- phase 2: 10 more minutes of silence -> auto-close (RESOLVED, reason
  ai_auto_resolved) with the rating card, timers cleared, audit written;
- ANY user message resets the timers, the next answer re-arms them;
- the dialog leaving the AI stage (handoff) clears the timers.
"""

import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.integrations.ai.gateway_client import GatewayAnswer
from app.integrations.ai.triggers import problem_confirmed
from app.models import (
    AuditActorType,
    AuditLog,
    Conversation,
    DialogMode,
    Message,
    MessageAuthorType,
    OutboxEvent,
    Ticket,
    TicketCompletionSnapshot,
    TicketStatus,
)
from app.services.ai_runs import AiRunService
from app.services.messages import MessageService
from app.services.tickets import TicketService
from tests.test_ai_runs import USER_ID, FakeGateway, _seed_user_message


async def _arm(session_factory):
    """Seed a dialog through the real ingress + a real AI answer; returns
    (conversation, ticket, the user message that armed the timers)."""
    message_id, conversation_id = await _seed_user_message(session_factory)
    service = AiRunService(gateway=FakeGateway("Ответ ИИ"))
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)
    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        user_message = await session.get(Message, message_id)
        ticket = (
            await session.scalars(
                select(Ticket).where(Ticket.conversation_id == conversation_id)
            )
        ).one()
    return conversation, ticket, user_message


@pytest.mark.anyio
async def test_ai_answer_arms_persisted_timers(session_factory) -> None:
    conversation, ticket, user_message = await _arm(session_factory)
    settings = get_settings()
    assert ticket.status == TicketStatus.AI_PROCESSING
    expected_question = user_message.created_at + timedelta(
        seconds=settings.ai_followup_question_seconds
    )
    # The anchor is the user's message time, NOT the answer time (doc §4.1b).
    assert conversation.ai_followup_question_at == expected_question
    assert conversation.ai_followup_close_at == expected_question + timedelta(
        seconds=settings.ai_followup_close_seconds
    )
    assert conversation.ai_followup_question_sent_at is None


@pytest.mark.anyio
async def test_question_then_auto_close(session_factory) -> None:
    conversation, ticket, user_message = await _arm(session_factory)
    service = TicketService()

    # A minute before the deadline: nothing happens.
    async with session_factory() as session:
        assert not await service.process_followup_due(
            session,
            conversation.id,
            now=user_message.created_at + timedelta(seconds=899),
        )

    # Phase 1: the "решена?" prompt, the ticket stays in the AI stage.
    at_question = user_message.created_at + timedelta(seconds=901)
    async with session_factory() as session:
        assert await service.process_followup_due(session, conversation.id, now=at_question)
    async with session_factory() as session:
        fresh = await session.get(Conversation, conversation.id)
        assert fresh.ai_followup_question_sent_at == at_question
        prompt = (
            await session.scalars(
                select(Message).where(
                    Message.conversation_id == conversation.id,
                    Message.author_type == MessageAuthorType.SYSTEM,
                    Message.text == TicketService.FOLLOWUP_QUESTION_TEXT,
                )
            )
        ).one()
        queued = (
            await session.scalars(
                select(OutboxEvent).where(
                    OutboxEvent.event_type == "message.outbound",
                    OutboxEvent.idempotency_key == f"message:{prompt.id}",
                )
            )
        ).one()
        assert queued.payload["conversation_id"] == str(conversation.id)
        still = await session.get(Ticket, ticket.id)
        assert still.status == TicketStatus.AI_PROCESSING

    # Ten minutes are not over yet: no auto-close.
    async with session_factory() as session:
        assert not await service.process_followup_due(
            session,
            conversation.id,
            now=at_question + timedelta(seconds=590),
        )

    # Phase 2: auto-close = the explicit "помогло" outcome.
    at_close = user_message.created_at + timedelta(seconds=1801)
    async with session_factory() as session:
        assert await service.process_followup_due(session, conversation.id, now=at_close)
    async with session_factory() as session:
        resolved = await session.get(Ticket, ticket.id)
        assert resolved.status == TicketStatus.RESOLVED
        assert resolved.rating_target == "AI"
        fresh = await session.get(Conversation, conversation.id)
        assert fresh.ai_followup_question_at is None
        assert fresh.ai_followup_close_at is None
        snapshot = (
            await session.scalars(
                select(TicketCompletionSnapshot).where(
                    TicketCompletionSnapshot.ticket_id == ticket.id
                )
            )
        ).one()
        assert snapshot.reason == "ai_auto_resolved"
        audit = (
            await session.scalars(
                select(AuditLog).where(AuditLog.action == "ai.auto_resolved")
            )
        ).one()
        assert audit.actor_type == AuditActorType.AI
        # The farewell + rating card is queued for Tag.
        farewell = (
            await session.scalars(
                select(Message).where(
                    Message.conversation_id == conversation.id,
                    Message.text.like("Диалог со специалистом завершен!%"),
                )
            )
        ).one()
        assert farewell.author_type == MessageAuthorType.SYSTEM


@pytest.mark.anyio
async def test_user_message_resets_and_next_answer_re_arms(session_factory) -> None:
    conversation, ticket, _ = await _arm(session_factory)
    stale_question_at = conversation.ai_followup_question_at

    message_service = MessageService()
    async with session_factory() as session:
        result = await message_service.handle_incoming_user_message(
            session,
            channel_type="tag",
            external_user_id=USER_ID,
            external_user_name="Тестовый Пользователь",
            text="уточнение",
            external_post_id=f"post-{uuid.uuid4().hex[:8]}",
        )
        await session.commit()

    async with session_factory() as session:
        fresh = await session.get(Conversation, conversation.id)
        assert fresh.ai_followup_question_at is None
        assert fresh.ai_followup_close_at is None
        # The sweep does nothing even past the stale deadline.
        assert not await TicketService().process_followup_due(
            session, conversation.id, now=stale_question_at + timedelta(seconds=2000)
        )

    # The next answer re-arms the timers from the NEW anchor.
    ai_service = AiRunService(gateway=FakeGateway("Ответ 2"))
    await ai_service.ensure_run_for_message(session_factory, result.message.id)
    await ai_service.process_pending(session_factory)
    async with session_factory() as session:
        fresh = await session.get(Conversation, conversation.id)
        second = await session.get(Message, result.message.id)
        assert fresh.ai_followup_question_at == second.created_at + timedelta(
            seconds=get_settings().ai_followup_question_seconds
        )
        still = await session.get(Ticket, ticket.id)
        assert still.status == TicketStatus.AI_PROCESSING


@pytest.mark.anyio
async def test_handoff_clears_timers(session_factory) -> None:
    conversation, _, _ = await _arm(session_factory)

    message_service = MessageService()
    async with session_factory() as session:
        result = await message_service.handle_incoming_user_message(
            session,
            channel_type="tag",
            external_user_id=USER_ID,
            external_user_name="Тестовый Пользователь",
            text="другой вопрос",
            external_post_id=f"post-{uuid.uuid4().hex[:8]}",
        )
        await session.commit()
    ai_service = AiRunService(
        gateway=FakeGateway(GatewayAnswer(get_settings().ai_trigger_operator_code))
    )
    await ai_service.ensure_run_for_message(session_factory, result.message.id)
    await ai_service.process_pending(session_factory)

    async with session_factory() as session:
        fresh = await session.get(Conversation, conversation.id)
        assert fresh.mode == DialogMode.HUMAN_PENDING
        assert fresh.ai_followup_question_at is None
        assert fresh.ai_followup_close_at is None


def test_problem_confirmed_accepts_short_yes_and_rejects_a_new_problem() -> None:
    assert problem_confirmed("да")
    assert problem_confirmed("Да, решена!")
    assert problem_confirmed("спасибо, помогло")
    assert not problem_confirmed("не помогло")
    assert not problem_confirmed("да, но принтер всё ещё не печатает")
    assert not problem_confirmed("оператор")


@pytest.mark.anyio
async def test_yes_after_followup_question_resolves(session_factory) -> None:
    conversation, ticket, user_message = await _arm(session_factory)
    service = TicketService()
    at_question = user_message.created_at + timedelta(seconds=901)
    async with session_factory() as session:
        assert await service.process_followup_due(
            session, conversation.id, now=at_question
        )

    async with session_factory() as session:
        await MessageService().handle_incoming_user_message(
            session,
            channel_type="tag",
            external_user_id=USER_ID,
            external_user_name="Тестовый Пользователь",
            text="помогло",
            external_post_id=f"post-{uuid.uuid4().hex[:8]}",
        )
        await session.commit()

    async with session_factory() as session:
        resolved = await session.get(Ticket, ticket.id)
        assert resolved.status == TicketStatus.RESOLVED
        fresh = await session.get(Conversation, conversation.id)
        assert fresh.ai_followup_close_at is None
