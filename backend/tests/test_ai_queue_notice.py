import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import get_settings
from app.integrations.ai.gateway_client import GatewayAnswer
from app.models import (
    AiHandoff,
    AiProcessingRun,
    AiRunStatus,
    AuditActorType,
    AuditLog,
    Conversation,
    DialogMode,
    Message,
    MessageAuthorType,
    Operator,
    OutboxEvent,
    PresenceStatus,
    Tag,
    Ticket,
    TicketStatus,
    TicketTag,
    User,
)
from app.repositories.ai_runs import AiRunRepository
from app.services.ai_runs import HANDOFF_QUEUED_TEXT, AiRunService
from app.services.messages import MessageService
from app.services.outbox import OutboxService
from app.services.tickets import TicketService
from tests.test_ai_runs import FakeGateway, _seed_user_message

SessionFactory = async_sessionmaker[AsyncSession]
ASSIGNED_TEXT = (
    "Специалист ответит через некоторое время. "
    "Время ожидания зависит от количества обращений в очереди."
)


async def seed_capacity(
    session_factory: SessionFactory, scenario: str,
) -> tuple[uuid.UUID | None, uuid.UUID | None]:
    if scenario == "no_operators":
        return None, None
    async with session_factory() as session:
        operator = Operator(
            email="queue-notice@example.test",
            is_active=scenario != "inactive",
            presence_status=(
                PresenceStatus.OFFLINE if scenario == "offline" else PresenceStatus.ACTIVE
            ),
            max_active_tickets=1,
        )
        session.add(operator)
        await session.flush()
        older_id = None
        if scenario in ("busy", "older"):
            user = User(display_name="Older queue user")
            session.add(user)
            await session.flush()
            conversation = Conversation(user_id=user.id, mode=DialogMode.HUMAN_PENDING)
            session.add(conversation)
            await session.flush()
            ticket = Ticket(
                conversation_id=conversation.id,
                user_id=user.id,
                status=TicketStatus.OPEN,
                assignee_id=operator.id if scenario == "busy" else None,
                created_at=datetime.now(UTC) - timedelta(hours=1),
            )
            session.add(ticket)
            await session.flush()
            older_id = ticket.id
        await session.commit()
        return operator.id, older_id


async def assert_notice(
    session: AsyncSession, conversation_id: uuid.UUID, *, expected: int = 1,
) -> None:
    messages = list(await session.scalars(select(Message).where(
        Message.conversation_id == conversation_id,
        Message.text == HANDOFF_QUEUED_TEXT,
    )))
    events = list(await session.scalars(select(OutboxEvent).where(
        OutboxEvent.idempotency_key == f"ai.handoff_queued:{conversation_id}",
    )))
    assert len(messages) == len(events) == expected
    if not expected:
        return
    message, event = messages[0], events[0]
    assert message.author_type == MessageAuthorType.SYSTEM
    assert event.event_type == "message.outbound"
    assert event.aggregate_type == "message"
    assert event.aggregate_id == message.id
    assert event.payload == {
        "message_id": str(message.id),
        "conversation_id": str(conversation_id),
        "text": HANDOFF_QUEUED_TEXT,
    }
    audits = list(await session.scalars(select(AuditLog).where(
        AuditLog.entity_id == message.id,
        AuditLog.action == "message.created",
    )))
    assert len(audits) == 1
    assert audits[0].actor_type == AuditActorType.SYSTEM


@pytest.mark.anyio
@pytest.mark.parametrize("instant", [False, True], ids=["normal", "instant"])
@pytest.mark.parametrize(
    "scenario", ["busy", "no_operators", "offline", "inactive", "free", "older"],
)
async def test_handoff_notice_uses_current_ticket_after_routing(
    session_factory: SessionFactory, instant: bool, scenario: str,
) -> None:
    operator_id, older_id = await seed_capacity(session_factory, scenario)
    message_id, conversation_id = await _seed_user_message(session_factory)
    gateway = FakeGateway(GatewayAnswer(get_settings().ai_trigger_operator_code, ("VPN",)))
    service = AiRunService(gateway=gateway)
    if instant:
        async with session_factory() as session:
            conversation = await session.get(Conversation, conversation_id)
            message = await session.get(Message, message_id)
            assert conversation is not None and message is not None
            assert await service.instant_handoff(
                session, conversation=conversation, message=message,
            )
            await session.commit()
        assert not gateway.sent
    else:
        await service.ensure_run_for_message(session_factory, message_id)
        assert await service.process_pending(session_factory) == 1
    async with session_factory() as session:
        ticket = (await session.scalars(select(Ticket).where(
            Ticket.conversation_id == conversation_id,
        ))).one()
        assert ticket.status == TicketStatus.OPEN
        assert ticket.assignee_id == (operator_id if scenario == "free" else None)
        run = (await session.scalars(select(AiProcessingRun).where(
            AiProcessingRun.input_message_id == message_id,
        ))).one()
        assert run.status == AiRunStatus.SUCCEEDED
        assert run.response_message_id is None
        conversation = await session.get(Conversation, conversation_id)
        assert conversation is not None and conversation.mode == DialogMode.HUMAN_PENDING
        await assert_notice(session, conversation_id, expected=int(scenario != "free"))
        assigned = list(await session.scalars(select(Message).where(
            Message.conversation_id == conversation_id, Message.text == ASSIGNED_TEXT,
        )))
        assert len(assigned) == int(scenario == "free")
        if not instant:
            tags = list(await session.scalars(select(Tag.name).join(
                TicketTag, TicketTag.tag_id == Tag.id,
            ).where(TicketTag.ticket_id == ticket.id)))
            assert "VPN" in tags
        if scenario == "older":
            older = await session.get(Ticket, older_id)
            assert older is not None and older.assignee_id == operator_id
            await assert_notice(session, older.conversation_id, expected=0)


@pytest.mark.anyio
@pytest.mark.parametrize("instant", [False, True], ids=["normal", "instant"])
async def test_handoff_notice_retry_and_human_messages_do_not_duplicate(
    session_factory: SessionFactory, instant: bool,
) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    service = AiRunService(gateway=FakeGateway(get_settings().ai_trigger_operator_code))
    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        message = await session.get(Message, message_id)
        assert conversation is not None and message is not None
        if instant:
            assert await service.instant_handoff(
                session, conversation=conversation, message=message,
            )
            await session.commit()
        else:
            await service.register_run(session, conversation=conversation, message=message)
            await session.commit()
    if not instant:
        assert await service.process_pending(session_factory) == 1
        assert await service.process_pending(session_factory) == 0
    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        message = await session.get(Message, message_id)
        assert conversation is not None and message is not None
        assert not await service.instant_handoff(
            session, conversation=conversation, message=message,
        )
        ticket = (await session.scalars(select(Ticket).where(
            Ticket.conversation_id == conversation_id,
        ))).one()
        sequence = conversation.last_message_sequence
        with patch.object(service._messages, "create", new_callable=AsyncMock) as create:
            await service._notify_handoff_queued(session, conversation, ticket)
            create.assert_not_awaited()
        assert conversation.last_message_sequence == sequence
        await TicketService().route_unassigned(session)
        await TicketService().route_unassigned(session)
        await session.commit()
    await _seed_user_message(session_factory, text="Когда подключится специалист?")
    async with session_factory() as session:
        await assert_notice(session, conversation_id)
        assert await session.scalar(select(func.count()).select_from(AiHandoff)) == 1


@pytest.mark.anyio
@pytest.mark.parametrize("instant", [False, True], ids=["normal", "instant"])
async def test_handoff_notice_rolls_back_with_caller(
    session_factory: SessionFactory, instant: bool,
) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    service = AiRunService()
    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        message = await session.get(Message, message_id)
        assert conversation is not None and message is not None
        if instant:
            assert await service.instant_handoff(
                session, conversation=conversation, message=message,
            )
        else:
            await service.register_run(session, conversation=conversation, message=message)
            run = await AiRunRepository().claim_next_pending(
                session, conversation_id=conversation_id,
            )
            assert run is not None
            await service._apply_answer(
                session, run_id=run.id,
                answer=GatewayAnswer(get_settings().ai_trigger_operator_code, ("Rollback tag",)),
                chat_id=123,
            )
        await assert_notice(session, conversation_id)
        await session.rollback()
    async with session_factory() as session:
        await assert_notice(session, conversation_id, expected=0)
        conversation = await session.get(Conversation, conversation_id)
        assert conversation is not None and conversation.mode == DialogMode.AI_ACTIVE
        ticket = (await session.scalars(select(Ticket).where(
            Ticket.conversation_id == conversation_id,
        ))).one()
        assert ticket.status == TicketStatus.AI_PROCESSING
        assert await session.scalar(select(func.count()).select_from(AiHandoff)) == 0
        assert await session.scalar(select(func.count()).select_from(TicketTag)) == 0
        assert await session.scalar(select(func.count()).select_from(AiProcessingRun)) == 0


@pytest.mark.anyio
async def test_lost_notice_key_rolls_back_message_and_sequence_only(
    session_factory: SessionFactory,
) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    service = AiRunService()
    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        message = await session.get(Message, message_id)
        assert conversation is not None and message is not None
        assert await service.instant_handoff(session, conversation=conversation, message=message)
        await session.commit()
    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        ticket = (await session.scalars(select(Ticket).where(
            Ticket.conversation_id == conversation_id,
        ))).one()
        assert conversation is not None
        sequence = conversation.last_message_sequence
        ticket.priority = "HIGH"
        with patch.object(session, "scalar", new_callable=AsyncMock, return_value=None):
            await service._notify_handoff_queued(session, conversation, ticket)
        assert conversation.last_message_sequence == sequence
        await session.commit()
    async with session_factory() as session:
        await assert_notice(session, conversation_id)
        ticket = (await session.scalars(select(Ticket).where(
            Ticket.conversation_id == conversation_id,
        ))).one()
        assert ticket.priority == "HIGH"


@pytest.mark.anyio
async def test_notice_outbox_failure_rolls_back_instant_handoff(
    session_factory: SessionFactory,
) -> None:
    message_id, conversation_id = await _seed_user_message(session_factory)
    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        message = await session.get(Message, message_id)
        assert conversation is not None and message is not None
        with patch.object(OutboxService, "register", side_effect=RuntimeError("outbox failed")):
            with pytest.raises(RuntimeError, match="outbox failed"):
                await AiRunService().instant_handoff(
                    session, conversation=conversation, message=message,
                )
        await session.rollback()
    async with session_factory() as session:
        await assert_notice(session, conversation_id, expected=0)
        assert await session.scalar(select(func.count()).select_from(AiHandoff)) == 0


@pytest.mark.anyio
async def test_generic_human_queue_does_not_send_ai_handoff_notice(
    session_factory: SessionFactory,
) -> None:
    operator_id, ticket_id = await seed_capacity(session_factory, "older")
    async with session_factory() as session:
        operator = await session.get(Operator, operator_id)
        assert operator is not None
        operator.presence_status = PresenceStatus.OFFLINE
        await session.flush()
        assert await TicketService().route_unassigned(session) == 0
        assert await TicketService().route_unassigned(session) == 0
        await session.commit()
        ticket = await session.get(Ticket, ticket_id)
        assert ticket is not None and ticket.assignee_id is None
        await MessageService().add_operator_reply(session, ticket_id=ticket.id, text="Здравствуйте")
        await assert_notice(session, ticket.conversation_id, expected=0)


@pytest.mark.parametrize(
    "scenario", ["waiting", "assigned", "closed", "ai", "duplicate", "lost_key"],
)
def test_unit_notice_refresh_guards_and_savepoint(scenario: str) -> None:
    conversation = Conversation(id=uuid.uuid4(), mode=DialogMode.AI_ACTIVE)
    ticket = Ticket(id=uuid.uuid4(), assignee_id=uuid.uuid4(), status=TicketStatus.AI_PROCESSING)
    session = MagicMock(spec=AsyncSession)

    async def refresh(row: Conversation | Ticket) -> None:
        session.flush.assert_awaited_once_with()
        if isinstance(row, Ticket):
            row.assignee_id = uuid.uuid4() if scenario == "assigned" else None
            row.status = TicketStatus.CLOSED if scenario == "closed" else TicketStatus.OPEN
        else:
            row.mode = DialogMode.AI_ACTIVE if scenario == "ai" else DialogMode.HUMAN_PENDING

    session.refresh.side_effect = refresh
    session.scalar.return_value = uuid.uuid4() if scenario == "duplicate" else None
    service = AiRunService()
    message = Message(id=uuid.uuid4(), text=HANDOFF_QUEUED_TEXT)
    with (
        patch.object(
            service._conversations, "allocate_sequence", new_callable=AsyncMock,
        ) as sequence,
        patch.object(service._messages, "create", new_callable=AsyncMock) as create,
        patch("app.services.ai_runs.OutboxService.register", new_callable=AsyncMock) as register,
        patch("app.services.ai_runs.AuditService.log", new_callable=AsyncMock) as audit,
    ):
        sequence.return_value = 4
        create.return_value = message
        register.return_value = None if scenario == "lost_key" else OutboxEvent(id=uuid.uuid4())
        asyncio.run(service._notify_handoff_queued(session, conversation, ticket))
        assert session.refresh.await_args_list[:2] == [call(ticket), call(conversation)]
        if scenario in ("assigned", "closed", "ai", "duplicate"):
            create.assert_not_awaited()
            sequence.assert_not_awaited()
            register.assert_not_awaited()
            audit.assert_not_awaited()
            session.begin_nested.assert_not_called()
        else:
            create.assert_awaited_once()
            assert create.await_args is not None
            assert create.await_args.kwargs["author_type"] == MessageAuthorType.SYSTEM
            assert create.await_args.kwargs["text"] == HANDOFF_QUEUED_TEXT
            register.assert_awaited_once_with(
                session, event_type="message.outbound", aggregate_type="message",
                aggregate_id=message.id, idempotency_key=f"ai.handoff_queued:{conversation.id}",
                payload={
                    "message_id": str(message.id), "conversation_id": str(conversation.id),
                    "text": HANDOFF_QUEUED_TEXT,
                },
            )
            savepoint = session.begin_nested.return_value.__aenter__.return_value
            if scenario == "lost_key":
                savepoint.rollback.assert_awaited_once()
                audit.assert_not_awaited()
                assert session.refresh.await_count == 3
            else:
                savepoint.rollback.assert_not_called()
                audit.assert_awaited_once()
        session.commit.assert_not_awaited()
        session.rollback.assert_not_awaited()
