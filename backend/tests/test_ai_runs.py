"""Integration tests of the AI orchestration flow on real PostgreSQL (stage 6).

Covers the D-043 contract end to end with a fake gateway (the real client is
unit-tested against MockTransport separately):
- happy path: user message -> run -> AI answer published (ticket -> OPEN);
- operator trigger: dialog -> HUMAN_PENDING + handoff (no AI message);
- resolved trigger: ticket -> RESOLVED (no AI message);
- gateway 503: run FAILED (no retry), ticket stays AI_PROCESSING (Q-04);
- run dedup (at-least-once trigger events);
- CANCELLED: the dialog left AI mode while the answer was in flight;
- worker fallback: message.user_received enqueues process_ai_runs.
"""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.integrations.ai.gateway_client import GatewayAnswer, GatewayUnavailable
from app.models import (
    AiHandoff,
    AiProcessingRun,
    AiRunStatus,
    AuditActorType,
    AuditLog,
    Conversation,
    DialogMode,
    HelpedOffer,
    Message,
    MessageAuthorType,
    OutboxEvent,
    Tag,
    Ticket,
    TicketStatus,
    TicketTag,
)
from app.services.ai_runs import AI_ERROR_TEXT, HANDOFF_QUEUED_TEXT, AiRunService
from app.services.messages import MessageService
from app.worker.tasks import _outbox_handler, process_ai_runs, send_helped_yes_stats  # noqa: SLF001

USER_ID = "tag-user-fixed-1"


class FakeGateway:
    """Scripted gateway: pops answers/exceptions per send_message call."""

    def __init__(self, *answers: object) -> None:
        self.answers = list(answers) or ["Ответ ИИ"]
        self.chat_creations = 0
        self.sent: list[dict] = []

    async def create_chat(self, *, title: str, x_user_id: str) -> int:
        self.chat_creations += 1
        return 1000 + self.chat_creations

    async def send_message(
        self, *, chat_id: int, query: str, x_user_id: str
    ) -> GatewayAnswer:
        self.sent.append(
            {"chat_id": chat_id, "query": query, "x_user_id": x_user_id}
        )
        item = self.answers.pop(0)
        if isinstance(item, Exception):
            raise item
        if isinstance(item, GatewayAnswer):
            return item
        return GatewayAnswer(answer=str(item))


async def _seed_user_message(
    session_factory, *, external_user_id: str = USER_ID, text: str = "Не работает VPN"
) -> tuple[uuid.UUID, uuid.UUID]:
    """Seed a greeting-only message, then the user question and its dialog."""
    service = MessageService()
    async with session_factory() as session:
        await service.handle_incoming_user_message(
            session,
            channel_type="tag",
            external_user_id=external_user_id,
            external_user_name="Тестовый Пользователь",
            text="здравствуйте",
            external_post_id=f"post-hello-{uuid.uuid4().hex[:8]}",
        )
        result = await service.handle_incoming_user_message(
            session,
            channel_type="tag",
            external_user_id=external_user_id,
            external_user_name="Тестовый Пользователь",
            text=text,
            external_post_id=f"post-{uuid.uuid4().hex[:8]}",
        )
        await session.commit()
        return result.message.id, result.conversation.id


async def _get_run(session_factory, message_id: uuid.UUID) -> AiProcessingRun:
    async with session_factory() as session:
        stmt = select(AiProcessingRun).where(
            AiProcessingRun.input_message_id == message_id
        )
        return (await session.scalars(stmt)).one()


async def _get_ticket(session_factory, conversation_id: uuid.UUID) -> Ticket:
    async with session_factory() as session:
        stmt = select(Ticket).where(Ticket.conversation_id == conversation_id)
        return (await session.scalars(stmt)).one()


@pytest.mark.anyio
async def test_first_question_is_sent_to_gateway_after_greeting(session_factory) -> None:
    question = "Привет, у меня проблема с форти"
    async with session_factory() as session:
        first = await MessageService().handle_incoming_user_message(
            session,
            channel_type="tag",
            external_user_id=USER_ID,
            external_user_name="Тестовый Пользователь",
            text=question,
            external_post_id="first-question",
        )
    gateway = FakeGateway(GatewayAnswer("Краткая инструкция", buttons=True))
    service = AiRunService(gateway=gateway)
    assert (
        await service.ensure_run_for_message(session_factory, first.message.id)
        == first.conversation.id
    )
    assert await service.process_pending(session_factory) == 1
    assert gateway.sent[0]["query"] == question
    async with session_factory() as session:
        messages = list((await session.scalars(
            select(Message).where(Message.conversation_id == first.conversation.id)
            .order_by(Message.sequence_no)
        )).all())
        assert [(message.author_type, message.sequence_no) for message in messages] == [
            (MessageAuthorType.USER, 1),
            (MessageAuthorType.SYSTEM, 2),
            (MessageAuthorType.AI, 3),
        ]
        offer = await session.get(HelpedOffer, messages[2].id)
        assert offer is not None and offer.ticket_id == first.ticket.id
        outbound = await session.scalar(select(OutboxEvent).where(
            OutboxEvent.aggregate_id == messages[2].id,
            OutboxEvent.event_type == "message.outbound",
        ))
        assert outbound is not None and outbound.payload["helped_buttons"] is True


@pytest.mark.anyio
async def test_first_plain_greeting_is_sent_to_gateway(session_factory) -> None:
    async with session_factory() as session:
        first = await MessageService().handle_incoming_user_message(
            session,
            channel_type="tag",
            external_user_id=USER_ID,
            external_user_name="Тестовый Пользователь",
            text="Привет!",
        )
    gateway = FakeGateway("Расскажите, с чем нужна помощь")
    service = AiRunService(gateway=gateway)
    assert (
        await service.ensure_run_for_message(session_factory, first.message.id)
        == first.conversation.id
    )
    assert await service.process_pending(session_factory) == 1
    assert gateway.sent[0]["query"] == "Привет!"
    async with session_factory() as session:
        messages = list((await session.scalars(
            select(Message).where(Message.conversation_id == first.conversation.id)
            .order_by(Message.sequence_no)
        )).all())
        assert [message.author_type for message in messages] == [
            MessageAuthorType.USER, MessageAuthorType.SYSTEM, MessageAuthorType.AI,
        ]
        assert messages[1].text.endswith(
            "Вы обратились в чат технической поддержки пользователей офисов."
        )
        assert messages[2].text == "Расскажите, с чем нужна помощь"


@pytest.mark.anyio
async def test_happy_path_publishes_ai_answer_and_opens_ticket(session_factory) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    gateway = FakeGateway("Проверьте подключение и перезагрузите роутер")
    service = AiRunService(gateway=gateway)

    registered = await service.ensure_run_for_message(session_factory, message_id)
    assert registered == conversation_id
    processed = await service.process_pending(session_factory)
    assert processed == 1

    # The run succeeded and points at the published AI message.
    run = await _get_run(session_factory, message_id)
    assert run.status == AiRunStatus.SUCCEEDED
    assert run.trigger_code is None
    assert run.response_message_id is not None
    assert run.external_chat_id == 1001
    # The gateway got exactly one chat and one message; X-User-Id = our UUID.
    assert gateway.chat_creations == 1
    assert len(gateway.sent) == 1
    assert gateway.sent[0]["query"] == "Не работает VPN"

    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        assert conversation is not None and conversation.ai_chat_id == 1001
        messages = list(
            (
                await session.scalars(
                    select(Message).where(Message.conversation_id == conversation_id)
                )
            ).all()
        )
        assert len(messages) == 4  # greeting msg + greeting + question + AI answer
        assert sum(1 for m in messages if m.author_type == MessageAuthorType.AI) == 1
        ai_message = [m for m in messages if m.author_type == MessageAuthorType.AI][0]
        assert ai_message.id == run.response_message_id
        assert ai_message.text == "Проверьте подключение и перезагрузите роутер"

    ticket = await _get_ticket(session_factory, conversation_id)
    # Owner's final FSM (2026-11-19): the AI stage is AI_PROCESSING end to
    # end — the AI answer does NOT open the ticket.
    assert ticket.status == TicketStatus.AI_PROCESSING

    # Outbound delivery event for the AI message is registered.
    async with session_factory() as session:
        outbound = list(
            (
                await session.scalars(
                    select(OutboxEvent).where(
                        OutboxEvent.event_type == "message.outbound"
                    )
                )
            ).all()
        )
        assert len(outbound) == 2  # greeting note + AI answer


@pytest.mark.anyio
async def test_helped_answer_registers_offer_and_edits_indicator(session_factory) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    gateway = FakeGateway(GatewayAnswer("Проверьте сеть", buttons=True))

    class Indicator:
        def __init__(self) -> None:
            self.calls = 0

        async def send_processing_indicator(self, conversation_id, factory):
            self.calls += 1
            assert conversation_id and factory is session_factory
            assert gateway.sent == []
            return "indicator-1"

    indicator = Indicator()
    service = AiRunService(gateway=gateway, indicator_sender=indicator)
    await service.ensure_run_for_message(session_factory, message_id)
    assert await service.process_pending(session_factory) == 1
    run = await _get_run(session_factory, message_id)
    assert run.indicator_post_id == "indicator-1"
    assert indicator.calls == 1
    async with session_factory() as session:
        offer = await session.get(HelpedOffer, run.response_message_id)
        assert offer is not None
        assert offer.ticket_id == (await _get_ticket(session_factory, conversation_id)).id
        outbound = await session.scalar(
            select(OutboxEvent).where(
                OutboxEvent.event_type == "message.outbound",
                OutboxEvent.aggregate_id == run.response_message_id,
            )
        )
        assert outbound is not None
        assert outbound.payload["indicator_post_id"] == "indicator-1"
        assert outbound.payload["helped_buttons"] is True


@pytest.mark.anyio
async def test_gateway_failure_queues_indicator_replacement(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    gateway = FakeGateway(GatewayUnavailable("unavailable"))

    class Indicator:
        async def send_processing_indicator(self, conversation_id, factory):
            return "pending-post"

    service = AiRunService(gateway=gateway, indicator_sender=Indicator())
    await service.ensure_run_for_message(session_factory, message_id)
    assert await service.process_pending(session_factory) == 1
    run = await _get_run(session_factory, message_id)
    assert run.status == AiRunStatus.FAILED
    async with session_factory() as session:
        cleanup = await session.scalar(
            select(OutboxEvent).where(
                OutboxEvent.idempotency_key == f"tag.indicator_cleanup:{run.id}"
            )
        )
        assert cleanup is not None
        assert cleanup.payload["post_id"] == "pending-post"
        assert "Не удалось" in cleanup.payload["text"]


@pytest.mark.anyio
async def test_helped_no_reuses_chat_and_sends_gateway_code(session_factory) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    gateway = FakeGateway(GatewayAnswer("Ответ", buttons=True), "Другой ответ")
    service = AiRunService(gateway=gateway)
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)
    run = await _get_run(session_factory, message_id)
    async with session_factory() as session:
        offer = await session.get(HelpedOffer, run.response_message_id)
        assert offer is not None
        offer.choice = "no"
        offer.active = False
        await session.commit()
        result = await MessageService().handle_incoming_user_message(
            session, channel_type="tag", external_user_id=USER_ID,
            text="Нет", external_post_id=f"helped:no:{run.response_message_id}",
        )
        await session.commit()
    assert result.message.text == "Нет"
    await service.ensure_run_for_message(session_factory, result.message.id)
    await service.process_pending(session_factory)
    assert gateway.chat_creations == 1
    assert gateway.sent[-1]["chat_id"] == 1001
    assert gateway.sent[-1]["query"] == "__helped_no__"
    ticket = await _get_ticket(session_factory, conversation_id)
    assert ticket.status == TicketStatus.AI_PROCESSING


@pytest.mark.anyio
async def test_unaccepted_helped_marker_is_not_sent_as_gateway_code(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    gateway = FakeGateway(GatewayAnswer("Ответ"), "Уточнение")
    service = AiRunService(gateway=gateway)
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)
    async with session_factory() as session:
        result = await MessageService().handle_incoming_user_message(
            session, channel_type="tag", external_user_id=USER_ID,
            text="Нет", external_post_id=f"helped:no:{uuid.uuid4()}",
        )
    await service.ensure_run_for_message(session_factory, result.message.id)
    await service.process_pending(session_factory)
    assert gateway.sent[-1]["query"] == "Нет"


@pytest.mark.anyio
async def test_helped_yes_stats_only_once(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    gateway = FakeGateway(GatewayAnswer("Ответ", buttons=True), "resolved")
    service = AiRunService(gateway=gateway)
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)
    run = await _get_run(session_factory, message_id)
    async with session_factory() as session:
        offer = await session.get(HelpedOffer, run.response_message_id)
        assert offer is not None
        offer.choice = "yes"
        offer.active = False
        await session.commit()
    ctx = {"session_factory": session_factory, "ai_gateway": gateway}
    await send_helped_yes_stats(ctx, str(run.response_message_id))
    await send_helped_yes_stats(ctx, str(run.response_message_id))
    assert gateway.chat_creations == 1
    assert len(gateway.sent) == 2
    assert gateway.sent[-1]["query"] == "__helped_yes__"
    assert gateway.sent[-1]["chat_id"] == 1001
    async with session_factory() as session:
        offer = await session.get(HelpedOffer, run.response_message_id)
        assert offer is not None and offer.stats_started_at is not None


@pytest.mark.anyio
async def test_gateway_services_become_ticket_tags(session_factory) -> None:
    """v1.2 (2026-12): the orchestrator's `services` map to ticket tags 1:1
    (no dictionary on our side); case-insensitive duplicates collapse and a
    repeated group on the next message never duplicates the link."""
    message_id, conversation_id = await _seed_user_message(session_factory)
    gateway = FakeGateway(GatewayAnswer("Ответ", ("VDI", "vdi", "Почтовый сервис")))
    service = AiRunService(gateway=gateway)
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)

    # Second message in the same dialog recognizes the same group again.
    second_id, _ = await _seed_user_message(session_factory, text="Ещё вопрос")
    gateway.answers.append(GatewayAnswer("Ответ 2", ("VDI",)))
    await service.ensure_run_for_message(session_factory, second_id)
    await service.process_pending(session_factory)

    ticket = await _get_ticket(session_factory, conversation_id)
    async with session_factory() as session:
        tags = list(
            (
                await session.scalars(
                    select(Tag)
                    .join(TicketTag, TicketTag.tag_id == Tag.id)
                    .where(TicketTag.ticket_id == ticket.id)
                    .order_by(Tag.name)
                )
            ).all()
        )
        audits = list(
            (
                await session.scalars(
                    select(AuditLog).where(
                        AuditLog.action == "ticket.tag_added",
                        AuditLog.actor_type == AuditActorType.AI,
                    )
                )
            ).all()
        )
    assert [t.name for t in tags] == ["VDI", "Почтовый сервис"]
    # One audit entry per ACTUALLY added link (3 duplicates -> 2 entries).
    assert len(audits) == 2
    assert all(a.details["source"] == "gateway" for a in audits)


@pytest.mark.anyio
async def test_services_attached_even_on_operator_trigger(session_factory) -> None:
    """The orchestrator sends `services` with trigger codes too; the tags
    attach in the same transaction as the handoff."""
    message_id, conversation_id = await _seed_user_message(session_factory)
    operator_code = get_settings().ai_trigger_operator_code
    gateway = FakeGateway(GatewayAnswer(operator_code, ("Принтеры",)))
    service = AiRunService(gateway=gateway)
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)

    ticket = await _get_ticket(session_factory, conversation_id)
    assert ticket.status == TicketStatus.OPEN  # handoff happened
    async with session_factory() as session:
        tags = list(
            (
                await session.scalars(
                    select(Tag)
                    .join(TicketTag, TicketTag.tag_id == Tag.id)
                    .where(TicketTag.ticket_id == ticket.id)
                )
            ).all()
        )
    assert [t.name for t in tags] == ["Принтеры"]


@pytest.mark.anyio
async def test_second_message_reuses_cached_gateway_chat(session_factory) -> None:
    """One dialog = one gateway chat (D-043): the second user message in the
    same dialog goes to the SAME chat id without creating a new one."""
    gateway = FakeGateway("Ответ 1", "Ответ 2")
    service_with_gateway = AiRunService(gateway=gateway)

    first_id, conversation_id = await _seed_user_message(session_factory)
    await service_with_gateway.ensure_run_for_message(session_factory, first_id)
    await service_with_gateway.process_pending(session_factory)

    second_id, same_conversation = await _seed_user_message(
        session_factory, text="Второй вопрос"
    )
    assert same_conversation == conversation_id  # P-04: same user's dialog
    await service_with_gateway.ensure_run_for_message(session_factory, second_id)
    await service_with_gateway.process_pending(session_factory)

    assert gateway.chat_creations == 1  # reused for the whole dialog
    assert [s["chat_id"] for s in gateway.sent] == [1001, 1001]

    run2 = await _get_run(session_factory, second_id)
    assert run2.status == AiRunStatus.SUCCEEDED
    assert run2.external_chat_id == 1001


@pytest.mark.anyio
async def test_operator_trigger_hands_dialog_to_human(session_factory) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    operator_code = get_settings().ai_trigger_operator_code
    gateway = FakeGateway(operator_code)
    service = AiRunService(gateway=gateway)
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)

    run = await _get_run(session_factory, message_id)
    assert run.status == AiRunStatus.SUCCEEDED
    assert run.trigger_code == operator_code
    assert run.response_message_id is None  # no AI message for trigger codes

    ticket = await _get_ticket(session_factory, conversation_id)
    assert ticket.status == TicketStatus.OPEN  # AI_REQUESTED_HANDOFF target

    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        assert conversation is not None
        assert conversation.mode == DialogMode.HUMAN_PENDING
        handoffs = list((await session.scalars(select(AiHandoff))).all())
        assert len(handoffs) == 1
        assert handoffs[0].conversation_id == conversation_id
        assert handoffs[0].run_id == run.id
        assert handoffs[0].is_accepted is False
        assert handoffs[0].reason == "OPERATOR_TRIGGER"
        note = (await session.scalars(select(Message).where(
            Message.conversation_id == conversation_id,
            Message.text == HANDOFF_QUEUED_TEXT,
        ))).one()
        assert note.author_type == MessageAuthorType.SYSTEM
        event = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.idempotency_key == f"ai.handoff_queued:{conversation_id}",
        ))).one()
        assert event.aggregate_id == note.id
        assert event.payload["text"] == HANDOFF_QUEUED_TEXT


@pytest.mark.anyio
async def test_resolved_trigger_resolves_ticket_without_message(session_factory) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    resolved_code = get_settings().ai_trigger_resolved_code
    gateway = FakeGateway(resolved_code)
    service = AiRunService(gateway=gateway)
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)

    run = await _get_run(session_factory, message_id)
    assert run.status == AiRunStatus.SUCCEEDED
    assert run.trigger_code == resolved_code

    ticket = await _get_ticket(session_factory, conversation_id)
    assert ticket.status == TicketStatus.RESOLVED

    async with session_factory() as session:
        messages = list(
            (
                await session.scalars(
                    select(Message).where(Message.conversation_id == conversation_id)
                )
            ).all()
        )
        assert len(messages) == 4  # question + greeting + farewell note; no AI answer
        assert not any(m.author_type == MessageAuthorType.AI for m in messages)


@pytest.mark.anyio
async def test_gateway_503_fails_run_ticket_stays_ai_processing(session_factory) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    gateway = FakeGateway(GatewayUnavailable("Gateway answered 503"))
    service = AiRunService(gateway=gateway)
    await service.ensure_run_for_message(session_factory, message_id)
    processed = await service.process_pending(session_factory)

    assert processed == 1
    run = await _get_run(session_factory, message_id)
    assert run.status == AiRunStatus.FAILED
    assert "503" in (run.error or "")
    assert run.response_message_id is None

    # Q-04 (D-043): no retries; the operator/next user message unblocks.
    ticket = await _get_ticket(session_factory, conversation_id)
    assert ticket.status == TicketStatus.AI_PROCESSING

    async with session_factory() as session:
        messages = list(
            (
                await session.scalars(
                    select(Message).where(Message.conversation_id == conversation_id)
                )
            ).all()
        )
        assert len(messages) == 3  # greeting stage: hello + greeting + question
        assert not any(m.author_type == MessageAuthorType.AI for m in messages)


@pytest.mark.anyio
async def test_trigger_event_redelivery_does_not_create_second_run(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    gateway = FakeGateway("Ответ ИИ")
    service = AiRunService(gateway=gateway)

    first = await service.ensure_run_for_message(session_factory, message_id)
    second = await service.ensure_run_for_message(session_factory, message_id)
    assert first is not None and second is None  # dedup

    processed = await service.process_pending(session_factory)
    assert processed == 1
    async with session_factory() as session:
        runs = len(
            list(
                (
                    await session.scalars(
                        select(AiProcessingRun).where(
                            AiProcessingRun.input_message_id == message_id
                        )
                    )
                ).all()
            )
        )
    assert runs == 1


@pytest.mark.anyio
async def test_dialog_left_ai_mode_run_is_cancelled(session_factory) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    gateway = FakeGateway("Поздний ответ ИИ")
    service = AiRunService(gateway=gateway)
    registered = await service.ensure_run_for_message(session_factory, message_id)
    assert registered is not None

    # The operator preempts the AI while the run waits in the queue (D-011).
    ticket = await _get_ticket(session_factory, conversation_id)
    message_service = MessageService()
    async with session_factory() as session:
        await message_service.add_operator_reply(
            session, ticket_id=ticket.id, text="Оператор подключился"
        )
        await session.commit()

    await service.process_pending(session_factory)
    run = await _get_run(session_factory, message_id)
    assert run.status == AiRunStatus.CANCELLED

    async with session_factory() as session:
        messages = list(
            (
                await session.scalars(
                    select(Message).where(Message.conversation_id == conversation_id)
                )
            ).all()
        )
        assert "Поздний ответ ИИ" not in [m.text for m in messages]


@pytest.mark.anyio
async def test_worker_fallback_enqueues_process_ai_runs(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)

    class FakeRedis:
        def __init__(self) -> None:
            self.jobs: list[tuple[str, tuple]] = []

        async def enqueue_job(self, name: str, *args) -> None:
            self.jobs.append((name, args))

    redis = FakeRedis()
    handler = _outbox_handler({"redis": redis})
    event = OutboxEvent(
        event_type="message.user_received",
        aggregate_type="message",
        aggregate_id=message_id,
        idempotency_key=f"message:{message_id}",
        payload={
            "message_id": str(message_id),
            "conversation_id": str(uuid.uuid4()),
        },
    )
    await handler(event)
    assert redis.jobs == [("process_ai_runs", (str(message_id),))]


@pytest.mark.anyio
async def test_processed_ai_run_broadcasts_tickets_changed(session_factory) -> None:
    """Owner (2026-12-08): after an applied AI answer (handoff/resolved/
    answer) the worker broadcasts tickets.changed so the operator's queue
    updates instantly, not on the next 15 s poll."""

    class FakeRedis:
        def __init__(self) -> None:
            self.published: list[tuple[str, str]] = []

        async def publish(self, channel: str, payload: str) -> None:
            self.published.append((channel, payload))

    message_id, _ = await _seed_user_message(session_factory)
    redis = FakeRedis()
    ctx = {"session_factory": session_factory, "ai_gateway": FakeGateway("Ответ"), "redis": redis}
    processed = await process_ai_runs(ctx, str(message_id))
    assert processed == 1
    assert any("tickets.changed" in payload for _, payload in redis.published)


@pytest.mark.anyio
async def test_process_ai_runs_task_end_to_end(session_factory) -> None:
    """The ARQ task itself: ensure + process in one call (wiring check)."""
    message_id, conversation_id = await _seed_user_message(session_factory)
    gateway = FakeGateway("Ответ через задачу")
    ctx = {"session_factory": session_factory, "ai_gateway": gateway}
    processed = await process_ai_runs(ctx, str(message_id))
    assert processed == 1

    ticket = await _get_ticket(session_factory, conversation_id)
    # Owner's final FSM (2026-11-19): the AI stage stays AI_PROCESSING.
    assert ticket.status == TicketStatus.AI_PROCESSING


@pytest.mark.anyio
async def test_periodic_sweep_processes_registered_run_after_lost_job(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    gateway = FakeGateway("Ответ")
    ctx = {"session_factory": session_factory, "ai_gateway": gateway}
    await AiRunService().ensure_run_for_message(session_factory, message_id)
    assert await process_ai_runs(ctx) == 1
    assert await process_ai_runs(ctx, str(message_id)) == 0
    assert len(gateway.sent) == 1


@pytest.mark.anyio
async def test_stale_running_fails_once_and_replaces_indicator(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    gateway = FakeGateway("Не отправлять")
    await AiRunService().ensure_run_for_message(session_factory, message_id)
    async with session_factory() as session:
        run = await session.scalar(select(AiProcessingRun).where(
            AiProcessingRun.input_message_id == message_id
        ))
        run.status = AiRunStatus.RUNNING
        run.indicator_post_id = "stale-post"
        run.created_at = datetime.now(UTC) - timedelta(minutes=10)
        run.updated_at = datetime.now(UTC) - timedelta(minutes=10)
        await session.commit()
    ctx = {"session_factory": session_factory, "ai_gateway": gateway}
    assert await process_ai_runs(ctx) == 0
    assert await process_ai_runs(ctx) == 0
    run = await _get_run(session_factory, message_id)
    assert run.status == AiRunStatus.FAILED
    assert gateway.sent == []
    async with session_factory() as session:
        events = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.idempotency_key == f"tag.indicator_cleanup:{run.id}"
        ))).all()
        assert len(events) == 1
        assert events[0].payload == {"post_id": "stale-post", "text": AI_ERROR_TEXT}


@pytest.mark.anyio
async def test_recent_running_is_not_recovered(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    service = AiRunService()
    await service.ensure_run_for_message(session_factory, message_id)
    async with session_factory() as session:
        run = await session.scalar(select(AiProcessingRun).where(
            AiProcessingRun.input_message_id == message_id
        ))
        run.status = AiRunStatus.RUNNING
        run.indicator_post_id = "recent-post"
        run.created_at = datetime.now(UTC) - timedelta(minutes=10)
        run.updated_at = datetime.now(UTC) - timedelta(seconds=130)
        await session.commit()
    assert await service.recover_stale_runs(session_factory) == 0
    assert (await _get_run(session_factory, message_id)).status == AiRunStatus.RUNNING


@pytest.mark.anyio
async def test_terminal_indicator_cleanup_never_deletes_answer_post(session_factory) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    service = AiRunService(gateway=FakeGateway("Ответ"))
    await service.ensure_run_for_message(session_factory, message_id)
    assert await service.process_pending(session_factory) == 1
    async with session_factory() as session:
        run = await session.scalar(select(AiProcessingRun).where(
            AiProcessingRun.input_message_id == message_id
        ))
        run.indicator_post_id = "answer-post"
        await session.commit()
    assert await service.recover_stale_runs(session_factory) == 0
    run = await _get_run(session_factory, message_id)
    async with session_factory() as session:
        assert await session.scalar(select(OutboxEvent).where(
            OutboxEvent.idempotency_key == f"tag.indicator_cleanup:{run.id}"
        )) is None

@pytest.mark.anyio
@pytest.mark.parametrize(
    "status", [AiRunStatus.CANCELLED, AiRunStatus.SUCCEEDED, AiRunStatus.FAILED]
)
async def test_orphaned_terminal_indicator_is_cleaned_without_gateway_call(
    session_factory, status
) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    await AiRunService().ensure_run_for_message(session_factory, message_id)
    async with session_factory() as session:
        run = await session.scalar(select(AiProcessingRun).where(
            AiProcessingRun.input_message_id == message_id
        ))
        run.status = status
        run.indicator_post_id = "orphaned-post"
        await session.commit()
    service = AiRunService(gateway=FakeGateway("Не отправлять"))
    assert await service.recover_stale_runs(session_factory) == 0
    async with session_factory() as session:
        cleanup = await session.scalar(select(OutboxEvent).where(
            OutboxEvent.idempotency_key == f"tag.indicator_cleanup:{run.id}"
        ))
        assert cleanup is not None
        assert cleanup.payload == {
            "post_id": "orphaned-post",
            "text": AI_ERROR_TEXT if status == AiRunStatus.FAILED else None,
        }
    assert await service.recover_stale_runs(session_factory) == 0


@pytest.mark.anyio
async def test_indicator_save_failure_removes_post_without_gateway_retry(
    session_factory
) -> None:
    message_id, _ = await _seed_user_message(session_factory)
    gateway = FakeGateway("Ответ")

    class Indicator:
        def __init__(self):
            self.removed = []

        async def send_processing_indicator(self, conversation_id, factory):
            return "unsaved-post"

        async def remove_processing_indicator(self, post_id):
            self.removed.append(post_id)

    indicator = Indicator()
    service = AiRunService(gateway=gateway, indicator_sender=indicator)
    await service.ensure_run_for_message(session_factory, message_id)

    def fail_indicator_save(session, flush_context, instances):
        if any(
            isinstance(obj, AiProcessingRun) and obj.indicator_post_id == "unsaved-post"
            for obj in session.dirty
        ):
            raise RuntimeError("database temporarily unavailable")

    event.listen(Session, "before_flush", fail_indicator_save)
    try:
        assert await service.process_pending(session_factory) == 1
    finally:
        event.remove(Session, "before_flush", fail_indicator_save)
    assert indicator.removed == ["unsaved-post"]
    assert len(gateway.sent) == 1
    assert (await _get_run(session_factory, message_id)).status == AiRunStatus.SUCCEEDED


@pytest.mark.anyio
async def test_late_answer_does_not_publish_on_resolved_ticket(session_factory) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)

    class LateGateway(FakeGateway):
        async def send_message(self, *, chat_id, query, x_user_id):
            async with session_factory() as session:
                ticket = await session.scalar(select(Ticket).where(
                    Ticket.conversation_id == conversation_id
                ))
                ticket.status = TicketStatus.RESOLVED
                await session.commit()
            return await super().send_message(
                chat_id=chat_id, query=query, x_user_id=x_user_id
            )

    service = AiRunService(gateway=LateGateway("Поздний ответ"))
    await service.ensure_run_for_message(session_factory, message_id)
    assert await service.process_pending(session_factory) == 1
    assert (await _get_run(session_factory, message_id)).status == AiRunStatus.CANCELLED
    async with session_factory() as session:
        assert await session.scalar(select(Message.id).where(
            Message.text == "Поздний ответ"
        )) is None
