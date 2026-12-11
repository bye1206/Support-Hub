import asyncio
from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select
from sqlalchemy.exc import DBAPIError

from app.infra.file_storage import LocalFileStorage
from app.models import (
    Conversation,
    DialogMode,
    DialogParticipant,
    Message,
    MessageAttachment,
    MessageAuthorType,
    Notification,
    NotificationRecipientState,
    Operator,
    OutboxEvent,
    PresenceStatus,
    Ticket,
    TicketRating,
    TicketStatus,
)
from app.repositories.messages import MessageRepository
from app.services.messages import IncomingFile, MessageService
from app.services.notifications import emit
from app.services.tickets import TicketService
from tests.test_notifications import api as api
from tests.test_routing_backend import seed
from tests.test_routing_backend import test_db_url as test_db_url

pytestmark = pytest.mark.anyio


def ingress(user="message-notification-user", **kwargs):
    return {"channel_type": "tag", "external_user_id": user, "text": "private body", **kwargs}


async def received(factory):
    async with factory() as session:
        return list(await session.scalars(select(Notification).where(
            Notification.kind == "message.received",
        ).order_by(Notification.seq)))


@pytest.fixture
async def inbound(session_factory):
    async with session_factory() as session:
        operators, _ = await seed(session, count=0, capacities=(10,) * 6)
        first = await MessageService().handle_incoming_user_message(session, **ingress())
        ticket = first.ticket
        owner, specialist, disabled, left, pending, _ = operators
        ticket.assignee_id = owner.id
        ticket.pending_assignee_id = pending.id
        ticket.status = TicketStatus.PENDING_USER
        first.conversation.mode = DialogMode.HUMAN_ACTIVE
        owner.presence_status = specialist.presence_status = PresenceStatus.OFFLINE
        disabled.is_active = False
        for operator in (owner, specialist, disabled, left):
            session.add(DialogParticipant(
                conversation_id=ticket.conversation_id, operator_id=operator.id,
                invited_by_operator_id=owner.id,
                left_at=datetime.now(UTC) if operator.id == left.id else None,
            ))
        await session.commit()
        return operators, ticket


async def test_inbound_keeps_message_event_without_notification(session_factory, inbound, api):
    operators, ticket = inbound
    async with session_factory() as session:
        result = await MessageService().handle_incoming_user_message(
            session, **ingress(text="private body user@example.test +79991234567"),
        )
        assert "routing_notifications" not in session.info
        assert result.ticket.status == TicketStatus.OPEN
        assert result.ticket.sla_deadline is not None
        assert result.ticket.pending_assignee_id == operators[4].id
        ai_event = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.event_type == "message.user_received",
            OutboxEvent.aggregate_id == result.message.id,
        ))).one()
        assert ai_event.aggregate_id == result.message.id
        assert ai_event.idempotency_key == f"message:{result.message.id}"
        assert ai_event.payload == {
            "message_id": str(result.message.id), "conversation_id": str(ticket.conversation_id),
            "alerts_emitted": True,
        }
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "notifications.changed",
        )) == 0
        assert await MessageRepository().unread_counts(session, [ticket.conversation_id]) == {
            ticket.conversation_id: 2,
        }
        assert await session.scalar(select(func.count()).select_from(Message)) == 3
    assert await received(session_factory) == []
    client, headers, _, _ = api
    response = await client.get("/api/v1/operator/notifications", headers=headers(operators[0]))
    assert response.status_code == 200
    page = response.json()
    assert page["unread_count"] == 0 and page["watermark"] == "0" and page["items"] == []


async def test_disabled_owner_still_creates_no_message_notification(session_factory, inbound):
    operators, _ticket = inbound
    async with session_factory() as session:
        owner = await session.get(Operator, operators[0].id)
        owner.is_active = False
        await session.commit()
        await MessageService().handle_incoming_user_message(session, **ingress())
    assert await received(session_factory) == []


async def test_files_only_user_notifies_without_body(session_factory, inbound, tmp_path):
    async with session_factory() as session:
        service = MessageService(storage=LocalFileStorage(str(tmp_path)))
        result = await service.handle_incoming_user_message(
            session, **ingress(text="", files=[IncomingFile("private.txt", "text/plain", b"data")]),
        )
        assert result.message.text == ""
        attachment = (await session.scalars(select(MessageAttachment))).one()
        assert attachment.message_id == result.message.id
    assert await received(session_factory) == []


async def test_duplicate_ingress_cleans_collector_and_does_not_notify_twice(
    session_factory, inbound,
):
    async with session_factory() as session:
        service = MessageService()
        first = await service.handle_incoming_user_message(
            session, **ingress(external_post_id="notification-duplicate"),
        )
        duplicate = await service.handle_incoming_user_message(
            session, **ingress(external_post_id="notification-duplicate"),
        )
        assert duplicate.deduplicated and duplicate.message.id == first.message.id
        assert "routing_notifications" not in session.info
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "notifications.changed",
        )) == 0
        await service.handle_incoming_user_message(session, **ingress(external_post_id="next"))
        assert "routing_notifications" not in session.info
    assert await received(session_factory) == []


@pytest.mark.parametrize("first_message", [True, False])
@pytest.mark.parametrize("available", [True, False])
async def test_handoff_uses_final_assignment(session_factory, first_message, available):
    async with session_factory() as session:
        operators, _ = await seed(session, count=0, capacities=(10,))
        if not available:
            operators[0].presence_status = PresenceStatus.OFFLINE
            await session.commit()
        service = MessageService()
        if not first_message:
            await service.handle_incoming_user_message(session, **ingress())
        result = await service.handle_incoming_user_message(session, **ingress(text="оператор"))
        assert result.instant_handoff and result.conversation_created == first_message
        assert result.ticket.assignee_id == (operators[0].id if available else None)
        assert "routing_notifications" not in session.info
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "message.user_received",
        )) == int(not first_message)
    assert await received(session_factory) == []
    if available:
        async with session_factory() as session:
            assigned = list(await session.scalars(select(Notification).where(
                Notification.kind == "ticket.assigned",
            )))
        assert len(assigned) == 1
        assert assigned[0].recipient_operator_id == result.ticket.assignee_id


@pytest.mark.parametrize("human", [True, False])
async def test_unassigned_and_ai_do_not_broadcast(session_factory, human):
    async with session_factory() as session:
        await seed(session, count=0, capacities=(10,) * 3)
        service = MessageService()
        first = await service.handle_incoming_user_message(session, **ingress())
        if human:
            first.conversation.mode = DialogMode.HUMAN_PENDING
            first.ticket.status = TicketStatus.OPEN
            await session.commit()
        await service.handle_incoming_user_message(session, **ingress())
    assert await received(session_factory) == []


@pytest.mark.parametrize("score", ["2", "5"])
async def test_rating_and_review_consumed_without_message_notifications(
    session_factory, inbound, score,
):
    operators, ticket = inbound
    async with session_factory() as session:
        await TicketService().resolve(session, ticket.id, actor_id=operators[0].id)
        existing_notifications = set(await session.scalars(select(Notification.id)))
        existing_events = set(await session.scalars(select(OutboxEvent.id).where(
            OutboxEvent.event_type.in_(["message.user_received", "notifications.changed"]),
        )))
        service = MessageService()
        result = await service.handle_incoming_user_message(session, **ingress(text=score))
        assert result.message.author_type == MessageAuthorType.SYSTEM
        review = await service.handle_incoming_user_message(
            session, **ingress(text="private review"),
        )
        assert review.message.author_type == MessageAuthorType.SYSTEM
        assert "routing_notifications" not in session.info
        rating = (await session.scalars(select(TicketRating))).one()
        assert rating.score == int(score)
        assert rating.review_text == "private review"
        assert await session.scalar(select(func.count()).select_from(Message).where(
            Message.author_type == MessageAuthorType.USER,
        )) == 1
        assert set(await session.scalars(select(Notification.id))) == existing_notifications
        assert set(await session.scalars(select(OutboxEvent.id).where(
            OutboxEvent.event_type.in_(["message.user_received", "notifications.changed"]),
        ))) == existing_events
    assert await received(session_factory) == []


async def test_ai_operator_and_system_messages_never_notify(session_factory, inbound):
    operators, ticket = inbound
    async with session_factory() as session:
        conversation = await session.get(Conversation, ticket.conversation_id)
        conversation.mode = DialogMode.AI_ACTIVE
        current_ticket = await session.get(Ticket, ticket.id)
        current_ticket.status = TicketStatus.AI_PROCESSING
        await session.commit()
        service = MessageService()
        await service.add_ai_reply(session, conversation_id=conversation.id, text="AI answer")
        await service.add_operator_reply(
            session, ticket_id=ticket.id, operator_id=operators[0].id, text="operator answer",
        )
        await TicketService().create_bot_note(session, conversation.id, "system note")
        await session.commit()
    assert await received(session_factory) == []


async def test_assignment_emit_failure_rolls_back_ingress(session_factory, monkeypatch):
    async with session_factory() as session:
        await seed(session, count=0, capacities=(10,))
        service = MessageService()
        models = (Message, Ticket, Notification, NotificationRecipientState, OutboxEvent)
        before = [await session.scalar(select(func.count()).select_from(model)) for model in models]
        await session.rollback()

        async def fail_assignment(session, **kwargs):
            if kwargs["kind"] == "ticket.assigned":
                raise RuntimeError("notification failure")
            return await emit(session, **kwargs)

        monkeypatch.setattr("app.services.tickets.emit", fail_assignment)
        with pytest.raises(RuntimeError, match="notification failure"):
            await service.handle_incoming_user_message(session, **ingress(text="оператор"))
        assert "routing_notifications" not in session.info
        after = [await session.scalar(select(func.count()).select_from(model)) for model in models]
        assert after == before


async def test_savepoint_retry_discards_failed_assignment_notifications(
    session_factory, monkeypatch,
):
    original = TicketService._notify_assignment
    attempts = 0
    failed_sources = []

    class Contention(Exception):
        sqlstate = "55P03"

    async def retry_once(service, session, conversation_id):
        nonlocal attempts
        await original(service, session, conversation_id)
        attempts += 1
        if attempts == 1:
            failed_sources.extend(
                item["source_key"] for item in session.info["routing_notifications"]
            )
            raise DBAPIError("test contention", {}, Contention())

    monkeypatch.setattr(TicketService, "_notify_assignment", retry_once)
    async with session_factory() as session:
        operators, _ = await seed(session, count=0, capacities=(10,))
        result = await MessageService().handle_incoming_user_message(
            session, **ingress(text="оператор"),
        )
        assert "routing_notifications" not in session.info
        rows = list(await session.scalars(select(Notification)))
        assert [row.kind for row in rows] == ["ticket.assigned"]
        assert all(row.source_key not in failed_sources for row in rows)
        assert all(row.recipient_operator_id == operators[0].id for row in rows)
        assert [row.seq for row in rows] == [1]
        assert result.ticket.assignee_id == operators[0].id
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "notifications.changed",
        )) == 1
    assert attempts == 2 and len(failed_sources) == 1


async def test_concurrent_ingress_creates_no_message_notifications(session_factory):
    async with session_factory() as session:
        operators, _ = await seed(session, count=0, capacities=(10, 10))
        low, _high = sorted(operators, key=lambda operator: operator.id)
        low.presence_status = PresenceStatus.OFFLINE
        await session.commit()
        service = MessageService()
        await service.handle_incoming_user_message(session, **ingress("handoff"))
        second = await service.handle_incoming_user_message(session, **ingress("human"))
        second.ticket.assignee_id = low.id
        second.conversation.mode = DialogMode.HUMAN_ACTIVE
        second.ticket.status = TicketStatus.OPEN
        await session.commit()

    async def handoff():
        async with session_factory() as session:
            return await MessageService().handle_incoming_user_message(
                session, **ingress("handoff", text="оператор"),
            )

    async def human():
        async with session_factory() as session:
            return await MessageService().handle_incoming_user_message(session, **ingress("human"))

    _first, second = await asyncio.wait_for(asyncio.gather(handoff(), human()), 10)
    assert await received(session_factory) == []
    async with session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "message.user_received",
            OutboxEvent.aggregate_id == second.message.id,
        )) == 1
        for operator in operators:
            sequences = list(await session.scalars(select(Notification.seq).where(
                Notification.recipient_operator_id == operator.id,
            ).order_by(Notification.seq)))
            assert sequences == list(range(1, len(sequences) + 1))
