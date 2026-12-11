import asyncio
import json
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api import ws
from app.integrations.tag.dispatch import RoutingOutboxHandler
from app.models import (
    Conversation,
    DialogMode,
    DialogParticipant,
    Message,
    Notification,
    Operator,
    OutboxEvent,
    PresenceStatus,
    Ticket,
    TicketStatus,
)
from app.models.notification import NOTIFICATION_KINDS
from app.services.messages import MessageService
from app.services.notifications import NotificationService
from app.worker import tasks
from tests.test_notifications import FakePubsub, FakeSocket

pytestmark = pytest.mark.anyio
Factory = async_sessionmaker[AsyncSession]


def ingress(**kwargs: Any) -> dict[str, Any]:
    return {
        "channel_type": "tag", "external_user_id": "operator-alert-user",
        "text": "private body user@example.test +79991234567", **kwargs,
    }


async def alerts(session: AsyncSession) -> list[OutboxEvent]:
    return list(await session.scalars(select(OutboxEvent).where(
        OutboxEvent.event_type == "operator.alert",
    ).order_by(OutboxEvent.id)))


def payload(
    operator_id: uuid.UUID, alert_id: str, kind: str, ticket: Ticket,
) -> dict[str, str]:
    return {
        "operator_id": str(operator_id), "alert_id": alert_id, "kind": kind,
        "ticket_id": str(ticket.id), "conversation_id": str(ticket.conversation_id),
    }


@pytest.fixture
async def inbound(session_factory: Factory) -> tuple[list[Operator], Ticket]:
    async with session_factory() as session:
        operators = [Operator(email=f"alert-{index}@test.local") for index in range(6)]
        session.add_all(operators)
        await session.commit()
        first = await MessageService().handle_incoming_user_message(session, **ingress())
        owner, contributor, disabled, left, pending, foreign = operators
        first.ticket.assignee_id = owner.id
        first.ticket.pending_assignee_id = pending.id
        first.ticket.status = TicketStatus.PENDING_USER
        first.conversation.mode = DialogMode.HUMAN_ACTIVE
        owner.presence_status = contributor.presence_status = PresenceStatus.OFFLINE
        disabled.is_active = False
        for operator in (owner, contributor, disabled, left):
            session.add(DialogParticipant(
                conversation_id=first.conversation.id, operator_id=operator.id,
                left_at=datetime.now(UTC) if operator.id == left.id else None,
            ))
        other = Conversation(user_id=first.ticket.user_id, mode=DialogMode.HUMAN_ACTIVE)
        session.add(other)
        await session.flush()
        session.add(DialogParticipant(conversation_id=other.id, operator_id=foreign.id))
        await session.commit()
        return operators, first.ticket


async def test_incoming_alerts_use_personal_db_audience_and_no_pii(
    session_factory: Factory, inbound: tuple[list[Operator], Ticket],
) -> None:
    operators, ticket = inbound
    async with session_factory() as session:
        result = await MessageService().handle_incoming_user_message(session, **ingress())
        events = await alerts(session)
        assert {event.payload["operator_id"] for event in events} == {
            str(operator.id) for operator in operators[:2]
        }
        assert len(events) == 2
        for event in events:
            operator_id = uuid.UUID(event.payload["operator_id"])
            alert_id = f"message:{result.message.id}:{operator_id}"
            assert event.payload == payload(operator_id, alert_id, "message.received", ticket)
            assert event.idempotency_key == f"operator.alert:{alert_id}"
            assert event.aggregate_type == "operator" and event.aggregate_id == operator_id
        # Since 2026-12-11 the FIRST message also reaches the RAG stage, so
        # the fixture's greeting-stage message has its own user_received
        # event; scope the legacy check to THIS message.
        legacy = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.event_type == "message.user_received",
            OutboxEvent.aggregate_id == result.message.id,
        ))).one()
        assert legacy.payload == {
            "message_id": str(result.message.id), "conversation_id": str(ticket.conversation_id),
            "alerts_emitted": True,
        }
        assert await session.scalar(select(func.count()).select_from(Notification)) == 0


@pytest.mark.parametrize("mode,assigned", [
    (DialogMode.AI_ACTIVE, True), (DialogMode.AI_ACTIVE, False),
    (DialogMode.HUMAN_PENDING, False), (DialogMode.HUMAN_ACTIVE, False),
])
async def test_ai_and_unassigned_never_alert_even_with_active_contributors(
    session_factory: Factory, inbound: tuple[list[Operator], Ticket],
    mode: DialogMode, assigned: bool,
) -> None:
    operators, ticket = inbound
    async with session_factory() as session:
        await session.execute(update(Conversation).where(
            Conversation.id == ticket.conversation_id,
        ).values(mode=mode))
        await session.execute(update(Ticket).where(Ticket.id == ticket.id).values(
            assignee_id=operators[0].id if assigned else None,
        ))
        await session.commit()
        result = await MessageService().handle_incoming_user_message(session, **ingress())
        assert await alerts(session) == []
        legacy = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.event_type == "message.user_received",
            OutboxEvent.aggregate_id == result.message.id,
        ))).one()
        assert legacy.payload["alerts_emitted"] is True


async def test_disabled_owner_does_not_suppress_active_contributor(
    session_factory: Factory, inbound: tuple[list[Operator], Ticket],
) -> None:
    operators, _ = inbound
    async with session_factory() as session:
        await session.execute(update(Operator).where(
            Operator.id == operators[0].id,
        ).values(is_active=False))
        await session.commit()
        await MessageService().handle_incoming_user_message(session, **ingress())
        assert [event.payload["operator_id"] for event in await alerts(session)] == [
            str(operators[1].id),
        ]


async def test_incoming_alert_idempotence_and_distinct_messages(
    session_factory: Factory, inbound: tuple[list[Operator], Ticket],
) -> None:
    async with session_factory() as session:
        service = MessageService()
        first = await service.handle_incoming_user_message(
            session, **ingress(external_post_id="alert-duplicate"),
        )
        initial = {event.id: event.payload for event in await alerts(session)}
        duplicate = await service.handle_incoming_user_message(
            session, **ingress(external_post_id="alert-duplicate"),
        )
        assert duplicate.deduplicated and duplicate.message.id == first.message.id
        await service._emit_incoming_alerts(session, first.message)
        assert {event.id: event.payload for event in await alerts(session)} == initial
        await session.commit()
        await service.handle_incoming_user_message(
            session, **ingress(external_post_id="alert-next"),
        )
        assert len(await alerts(session)) == 4
        assert await session.scalar(select(func.count()).select_from(Notification).where(
            Notification.kind == "message.received",
        )) == 0


async def test_audience_uses_actual_assignment_not_cached_or_pending(
    session_factory: Factory, inbound: tuple[list[Operator], Ticket],
) -> None:
    operators, ticket = inbound
    async with session_factory() as session:
        cached = await session.get(Ticket, ticket.id)
        assert cached is not None
        message = (await session.scalars(select(Message).where(
            Message.conversation_id == ticket.conversation_id,
        ).order_by(Message.sequence_no))).first()
        assert message is not None
        await session.execute(update(Ticket).where(Ticket.id == ticket.id).values(
            assignee_id=operators[5].id,
        ).execution_options(synchronize_session=False))
        await session.execute(update(DialogParticipant).where(
            DialogParticipant.conversation_id == ticket.conversation_id,
            DialogParticipant.operator_id == operators[0].id,
        ).values(left_at=datetime.now(UTC)))
        assert cached.assignee_id == operators[0].id
        await MessageService()._emit_incoming_alerts(session, message)
        assert {event.payload["operator_id"] for event in await alerts(session)} == {
            str(operators[1].id), str(operators[5].id),
        }


@pytest.mark.parametrize(
    "kind", [kind for kind in NOTIFICATION_KINDS if kind != "message.received"],
)
async def test_only_new_assignment_notifications_alert(
    session_factory: Factory, inbound: tuple[list[Operator], Ticket], kind: str,
) -> None:
    operators, ticket = inbound
    operator = operators[0]
    service = NotificationService()
    async with session_factory() as session:
        arguments: dict[str, Any] = dict(
            recipient_id=operator.id, source_key="alert-notification", kind=kind,
            ticket_id=ticket.id, user_id=ticket.user_id, conversation_id=ticket.conversation_id,
            actor_id=operators[1].id, data={"actor_name": "Private Name"},
        )
        row = await service.emit(session, **arguments)
        assert row is not None
        expected = [payload(operator.id, f"notification:{row.id}", kind, ticket)] if (
            kind in {"ticket.assigned", "ticket.transferred", "assignment.fulfilled"}
        ) else []
        initial = {event.id: event.payload for event in await alerts(session)}
        assert list(initial.values()) == expected
        assert await service.emit(session, **arguments) is None
        await service.status(session, recipient_id=operator.id, ids=[row.id])
        await service.page(session, operator)
        await service.unread_count(session, operator.id)
        await service.read(session, recipient_id=operator.id, notification_id=row.id)
        await service.read_all(session, recipient_id=operator.id, through=str(row.seq))
        await service.resolve(session, recipient_id=operator.id, source_key=row.source_key)
        await service.delete(session, recipient_id=operator.id, notification_id=row.id)
        await service.clear_read(session, recipient_id=operator.id)
        assert {event.id: event.payload for event in await alerts(session)} == initial


async def test_assignment_batch_dedups_and_skips_invalid_accounts(
    session_factory: Factory, inbound: tuple[list[Operator], Ticket],
) -> None:
    operators, ticket = inbound
    service = NotificationService()
    async with session_factory() as session:
        async def send() -> None:
            for recipient in (operators[0].id, operators[0].id, operators[2].id, uuid.uuid4()):
                await service.emit(
                    session, recipient_id=recipient, source_key="batch", kind="ticket.assigned",
                    ticket_id=ticket.id, user_id=ticket.user_id,
                    conversation_id=ticket.conversation_id,
                )

        await service.emit_all(session, send)
        assert len(await alerts(session)) == 1
        assert await session.scalar(select(func.count()).select_from(Notification)) == 1
        await session.rollback()
    async with session_factory() as session:
        assert await alerts(session) == []
        assert await session.scalar(select(func.count()).select_from(Notification)) == 0


async def test_alert_failure_rolls_back_incoming_message_and_legacy_event(
    session_factory: Factory, inbound: tuple[list[Operator], Ticket], monkeypatch: Any,
) -> None:
    async with session_factory() as session:
        before = await session.scalar(select(func.count()).select_from(Message))
        baseline_events = await session.scalar(
            select(func.count()).select_from(OutboxEvent).where(
                OutboxEvent.event_type == "message.user_received",
            )
        )
        await session.rollback()
        monkeypatch.setattr(
            "app.services.messages.emit_operator_alert",
            AsyncMock(side_effect=RuntimeError("alert registration failed")),
        )
        with pytest.raises(RuntimeError, match="alert registration failed"):
            await MessageService().handle_incoming_user_message(session, **ingress())
        assert await session.scalar(select(func.count()).select_from(Message)) == before
        assert await alerts(session) == []
        # The fixture's greeting-stage message has its own user_received event
        # (first message reaches the RAG stage since 2026-12-11); the failed
        # ingestion must not add another one.
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "message.user_received",
        )) == baseline_events


@pytest.mark.parametrize("dev", [False, True])
async def test_ws_alert_audience_is_personal_including_dev_and_malformed(
    monkeypatch: Any, dev: bool,
) -> None:
    operator_id = uuid.uuid4()
    identity = (True, None if dev else operator_id, ("ADMIN",), True)
    monkeypatch.setattr(ws, "_resolve_identity", AsyncMock(return_value=identity))
    monkeypatch.setattr(ws, "_register_lease", AsyncMock(return_value=True))
    monkeypatch.setattr(ws, "state", AsyncMock())
    pubsub = FakePubsub()
    socket: Any = FakeSocket(SimpleNamespace(redis=SimpleNamespace(
        pubsub=lambda: pubsub, lock=lambda _: MagicMock(),
    )))
    task = asyncio.create_task(ws.workspace_ws(socket, "alert-test-session"))
    try:
        assert await socket.next() == {"type": "ready"}
        targets: list[Any] = [
            None, {}, [], {"operator_id": str(uuid.uuid4())}, {"operator_id": None},
        ]
        for target in targets:
            await pubsub.queue.put({"data": json.dumps({
                "type": "operator.alert", "payload": target,
            })})
        event = {
            "type": "operator.alert", "event_id": str(uuid.uuid4()),
            "payload": {
                "operator_id": str(operator_id), "alert_id": "message:test",
                "kind": "message.received", "ticket_id": str(uuid.uuid4()),
                "conversation_id": str(uuid.uuid4()),
            },
        }
        await pubsub.queue.put({"data": json.dumps(event)})
        await pubsub.publish("message.user_received")
        if not dev:
            assert await socket.next() == event
        assert (await socket.next())["type"] == "message.user_received"
        assert socket.frames.empty()
    finally:
        socket.closed.set()
        await asyncio.wait_for(task, 3)


@pytest.mark.parametrize("publisher", ["ok", "missing", "failed"])
async def test_dispatch_alert_to_workspace_not_tag_with_stable_event_id(
    monkeypatch: Any, publisher: str,
) -> None:
    bot = SimpleNamespace(send_message=AsyncMock())

    def build(**kwargs: Any) -> RoutingOutboxHandler:
        return RoutingOutboxHandler(bot=bot, fallback=kwargs["fallback"])

    monkeypatch.setattr(tasks, "build_default_outbox_handler", build)
    redis = SimpleNamespace(publish=AsyncMock(), enqueue_job=AsyncMock())
    ctx: dict[str, Any] = {"session_factory": AsyncMock()}
    if publisher != "missing":
        ctx["redis"] = redis
    if publisher == "failed":
        redis.publish.side_effect = RuntimeError("publisher failed")
    event = OutboxEvent(
        id=uuid.uuid4(), event_type="operator.alert", payload={
            "operator_id": str(uuid.uuid4()), "alert_id": "notification:test",
            "kind": "ticket.assigned", "ticket_id": str(uuid.uuid4()),
            "conversation_id": str(uuid.uuid4()),
        },
    )
    handler = tasks._outbox_handler(ctx)
    if publisher == "ok":
        await handler(event)
        await handler(event)
        assert redis.publish.await_count == 2
        assert redis.publish.await_args_list[0] == redis.publish.await_args_list[1]
        channel, encoded = redis.publish.await_args.args
        assert channel == tasks.EVENTS_CHANNEL
        assert json.loads(encoded) == {
            "type": "operator.alert", "payload": event.payload, "event_id": str(event.id),
        }
    else:
        with pytest.raises(RuntimeError):
            await handler(event)
    bot.send_message.assert_not_awaited()
    redis.enqueue_job.assert_not_awaited()
