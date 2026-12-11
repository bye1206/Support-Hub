import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import event as sqlalchemy_event
from sqlalchemy import func, select, text, update
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.admin import OperatorDeactivation, deactivate_operator
from app.api.operator import InviteSpecialistIn, invite_specialist
from app.domain.state_machines import TicketTrigger
from app.errors import ApiError
from app.integrations.tag.bot_client import TagDeliveryRejected, TagDeliveryUnknown
from app.integrations.tag.direct import TagDirectRejected, TagDirectUnknown
from app.models import (
    AuditLog,
    DialogParticipant,
    Message,
    MessageAuthorType,
    Notification,
    Operator,
    OperatorRole,
    OutboxEvent,
    OutboxStatus,
    PresenceStatus,
    Ticket,
)
from app.repositories.outbox import OutboxRepository
from app.repositories.participants import ParticipantRepository
from app.services.messages import MessageService
from app.services.notifications import NotificationService, emit
from app.services.outbox import OutboxService, resolve_all_for_source
from app.services.tickets import TicketService
from app.worker import tasks
from tests.test_routing_backend import seed

pytestmark = pytest.mark.anyio


async def notifications(factory, ticket_id=None):
    async with factory() as session:
        query = select(Notification).order_by(Notification.created_at, Notification.seq)
        if ticket_id is not None:
            query = query.where(Notification.ticket_id == ticket_id)
        return list(await session.scalars(query))


async def assign(factory, ticket, target, actor):
    async with factory() as session:
        return await TicketService().assign(
            session, ticket.id, assignee_id=target.id if target else None, actor_id=actor.id,
        )


async def test_assign_transfer_back_noop_unassign_and_self(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(20, 20, 20))
    first, second, actor = operators
    ticket = tickets[0]
    await assign(session_factory, ticket, first, actor)
    await assign(session_factory, ticket, first, actor)
    await assign(session_factory, ticket, second, actor)
    await assign(session_factory, ticket, first, actor)
    await assign(session_factory, ticket, None, actor)
    await assign(session_factory, tickets[1], actor, actor)
    rows = await notifications(session_factory)
    assert len(rows) == 6
    assert [row.kind for row in rows if row.recipient_operator_id == first.id] == [
        "ticket.assigned", "ticket.unassigned", "ticket.transferred", "ticket.unassigned",
    ]
    assert len({row.source_key for row in rows}) == 6
    away = next(row for row in rows if row.kind == "ticket.unassigned" and row.data)
    assert away.data["target_operator_name"] == second.email.split("@")[0]
    async with session_factory() as session:
        for row in rows:
            assert await session.get(AuditLog, uuid.UUID(row.source_key.rsplit(":", 1)[1]))


async def test_pending_replace_clear_and_manual_fulfil(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=4, capacities=(1, 1, 20, 20))
        first, second, owner, actor = operators
        tickets[0].assignee_id = first.id
        tickets[1].assignee_id = second.id
        tickets[2].assignee_id = owner.id
        await session.commit()
    ticket = tickets[2]
    await assign(session_factory, ticket, first, actor)
    await assign(session_factory, ticket, first, actor)
    await assign(session_factory, ticket, second, actor)
    await assign(session_factory, ticket, None, actor)
    await assign(session_factory, ticket, first, actor)
    async with session_factory() as session:
        await session.execute(update(Operator).where(Operator.id == first.id).values(
            max_active_tickets=3,
        ))
        await session.commit()
    await assign(session_factory, ticket, first, actor)
    rows = await notifications(session_factory, ticket.id)
    assert [row.kind for row in rows].count("assignment.pending") == 3
    assert rows[0].data["target_operator_name"] == first.email.split("@")[0]
    cancelled = [row for row in rows if row.kind == "assignment.cancelled"]
    assert {(row.recipient_operator_id, row.data["reason"]) for row in cancelled} == {
        (first.id, "replaced"), (second.id, "unassigned"),
    }
    assert sum(row.kind == "assignment.fulfilled" for row in rows) == 1
    assert not any(row.kind in ("ticket.assigned", "ticket.transferred") for row in rows)


async def test_deferred_fulfil_notifies_target_and_previous_owner(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(1, 1, 10))
        target, owner, actor = operators
        tickets[0].assignee_id = target.id
        tickets[1].assignee_id = owner.id
        await session.commit()
    await assign(session_factory, tickets[1], target, actor)
    async with session_factory() as session:
        await TicketService().resolve(session, tickets[0].id, actor_id=actor.id)
    rows = await notifications(session_factory, tickets[1].id)
    assert {(row.kind, row.recipient_operator_id) for row in rows} == {
        ("assignment.pending", target.id), ("assignment.fulfilled", target.id),
        ("ticket.unassigned", owner.id),
    }


@pytest.mark.parametrize("operation", ["resolve", "close", "timeout", "message"])
async def test_terminal_cancels_pending_without_routing_changes(session_factory, operation):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(1, 10))
        target, actor = operators
        tickets[0].assignee_id = target.id
        await session.commit()
    await assign(session_factory, tickets[1], target, actor)
    async with session_factory() as session:
        service = TicketService()
        if operation == "timeout":
            await service.close_on_timeout(session, tickets[1].id)
            await session.commit()
        elif operation == "message":
            ticket = await session.get(Ticket, tickets[1].id)
            await MessageService().apply_ticket_trigger(
                session, ticket, TicketTrigger.OPERATOR_RESOLVED,
            )
            await session.commit()
        else:
            await getattr(service, operation)(session, tickets[1].id, actor_id=actor.id)
    rows = await notifications(session_factory, tickets[1].id)
    assert [row.kind for row in rows] == ["assignment.pending", "assignment.cancelled"]
    assert rows[-1].data == {"reason": "completed"}
    async with session_factory() as session:
        ticket = await session.get(Ticket, tickets[1].id)
        assert ticket.pending_assignee_id == target.id


async def test_auto_assignment_release_and_pending_same_target(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(2,))
        tickets[0].pending_assignee_id = operators[0].id
        await session.commit()
        assert await TicketService().route_unassigned(session) == 2
        await session.commit()
    rows = await notifications(session_factory)
    assert sorted(row.kind for row in rows) == ["assignment.fulfilled", "ticket.assigned"]
    async with session_factory() as session:
        await session.execute(update(Operator).values(presence_status=PresenceStatus.BREAK))
        await session.commit()
        assert await TicketService().release_operator_tickets(session, operators[0].id) == 2
    rows = await notifications(session_factory)
    assert sum(row.kind == "ticket.unassigned" for row in rows) == 2


async def test_assignment_notification_failure_rolls_back(session_factory, monkeypatch):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=1, capacities=(2, 2))
    monkeypatch.setattr("app.services.tickets.emit", AsyncMock(side_effect=RuntimeError("failed")))
    with pytest.raises(RuntimeError):
        await assign(session_factory, tickets[0], operators[0], operators[1])
    async with session_factory() as session:
        assert (await session.get(Ticket, tickets[0].id)).assignee_id is None
        assert await session.scalar(select(func.count()).select_from(AuditLog)) == 0
        assert await session.scalar(select(func.count()).select_from(OutboxEvent)) == 0


async def test_concurrent_transfers_order_recipients_across_tickets(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=4, capacities=(20, 20, 20))
        for index, ticket in enumerate(tickets):
            ticket.assignee_id = operators[index % 2].id
        await session.commit()
    await asyncio.wait_for(asyncio.gather(*(
        assign(session_factory, ticket, operators[1 - index % 2], operators[2])
        for index, ticket in enumerate(tickets)
    )), timeout=15)
    rows = await notifications(session_factory)
    assert len(rows) == 8
    for operator in operators[:2]:
        assert sorted(row.seq for row in rows if row.recipient_operator_id == operator.id) == [
            1, 2, 3, 4,
        ]


def request_for(factory):
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(deps=SimpleNamespace(
        db=SimpleNamespace(session_factory=factory),
        redis=SimpleNamespace(publish_event=AsyncMock()),
    ))))


async def invite(factory, ticket, target, actor, request=None):
    return await invite_specialist(
        ticket.id, InviteSpecialistIn(operator_id=target.id), actor,
        request or request_for(factory),
    )


async def test_specialist_generation_recipients_and_legacy_events(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=1, capacities=(10, 10, 10, 10))
        inviter, owner, specialist, stranger = operators
        tickets[0].assignee_id = inviter.id
        await session.commit()
    ticket = tickets[0]
    request = request_for(session_factory)
    await invite(session_factory, ticket, specialist, inviter, request)
    await invite(session_factory, ticket, specialist, inviter, request)
    assert request.app.state.deps.redis.publish_event.await_count == 2
    rows = await notifications(session_factory)
    assert len(rows) == 1 and rows[0].recipient_operator_id == specialist.id
    assert rows[0].data == {"actor_name": inviter.email.split("@")[0]}
    async with session_factory() as session:
        await session.execute(update(Ticket).values(assignee_id=owner.id))
        await session.commit()
        events = await MessageService().leave_specialist(
            session, ticket_id=ticket.id, operator_id=specialist.id,
        )
    assert sorted(event.event_type for event in events) == [
        "message.created", "specialist.left", "specialist.left",
    ]
    rows = await notifications(session_factory)
    assert {row.recipient_operator_id for row in rows if row.kind == "specialist.left"} == {
        inviter.id, owner.id,
    }
    assert not any(row.recipient_operator_id == stranger.id for row in rows)
    async with session_factory() as session:
        with pytest.raises(ValueError):
            await MessageService().leave_specialist(
                session, ticket_id=ticket.id, operator_id=specialist.id,
            )
    await invite(session_factory, ticket, specialist, owner)
    async with session_factory() as session:
        await MessageService().leave_specialist(
            session, ticket_id=ticket.id, operator_id=specialist.id,
        )
    rows = await notifications(session_factory)
    assert len(rows) == 5
    assert len({row.source_key for row in rows if row.kind == "specialist.invited"}) == 2


async def test_invite_forbidden_and_notification_rollback(session_factory, monkeypatch):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=1, capacities=(10, 10, 10))
        tickets[0].assignee_id = operators[0].id
        await session.commit()
    with pytest.raises(ApiError):
        await invite(session_factory, tickets[0], operators[1], operators[2])
    monkeypatch.setattr("app.services.notifications.emit", AsyncMock(side_effect=RuntimeError()))
    with pytest.raises(RuntimeError):
        await invite(session_factory, tickets[0], operators[1], operators[0])
    async with session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(DialogParticipant)) == 0
        assert await session.scalar(select(func.count()).select_from(Notification)) == 0


async def test_leave_notification_rollback(session_factory, monkeypatch):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=1, capacities=(10, 10))
        tickets[0].assignee_id = operators[0].id
        await ParticipantRepository().invite(
            session, conversation_id=tickets[0].conversation_id, operator_id=operators[1].id,
            invited_by_operator_id=operators[0].id,
        )
        await session.commit()
    monkeypatch.setattr("app.services.messages.emit", AsyncMock(side_effect=RuntimeError()))
    async with session_factory() as session:
        with pytest.raises(RuntimeError):
            await MessageService().leave_specialist(
                session, ticket_id=tickets[0].id, operator_id=operators[1].id,
            )
    async with session_factory() as session:
        participant = (await session.scalars(select(DialogParticipant))).one()
        assert participant.left_at is None
        assert await session.scalar(select(func.count()).select_from(Message)) == 0


async def test_sla_guard_once_actual_owner_and_new_deadline(session_factory, monkeypatch):
    monkeypatch.setattr("app.infra.redis_client.RedisClient.publish_event", AsyncMock())
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(10, 10))
        for ticket in tickets:
            ticket.sla_deadline = datetime.now(UTC) - timedelta(minutes=1)
        tickets[0].assignee_id = operators[0].id
        tickets[0].pending_assignee_id = operators[1].id
        await session.commit()
    assert await TicketService().breach_overdue_slas(session_factory) == 2
    assert await TicketService().breach_overdue_slas(session_factory) == 0
    rows = await notifications(session_factory)
    assert len(rows) == 1 and rows[0].recipient_operator_id == operators[0].id
    async with session_factory() as session:
        await session.execute(update(Ticket).where(Ticket.id == tickets[0].id).values(
            sla_deadline=datetime.now(UTC) - timedelta(seconds=1), sla_breached_at=None,
        ))
        await session.commit()
    assert await TicketService().breach_overdue_slas(session_factory) == 1
    assert len(await notifications(session_factory)) == 2


async def outbound_seed(factory, author=True, event_type="message.outbound"):
    async with factory() as session:
        operators, tickets = await seed(session, count=1, capacities=(10, 10))
        ticket = tickets[0]
        ticket.assignee_id = operators[0].id
        message = Message(
            conversation_id=ticket.conversation_id, sequence_no=1,
            author_type=MessageAuthorType.OPERATOR if author else MessageAuthorType.SYSTEM,
            author_operator_id=operators[1].id if author else None, text="private body",
        )
        session.add(message)
        await session.flush()
        event = await OutboxRepository().register(
            session, event_type=event_type, aggregate_type="message", aggregate_id=message.id,
            idempotency_key=f"test:{message.id}", payload={"message_id": str(message.id)},
        )
        await session.commit()
        return event.id, operators[1 if author else 0].id


@pytest.mark.parametrize("expired_lease", [False, True])
async def test_success_without_failure_has_no_resolution_work(session_factory, expired_lease):
    event_id, _ = await outbound_seed(session_factory)
    now = datetime.now(UTC)
    if expired_lease:
        async with session_factory() as session, session.begin():
            leased = await OutboxRepository().lease(
                session, batch_size=1, lease_seconds=1, now=now,
            )
            assert len(leased) == 1
        now += timedelta(seconds=2)
    statements = []
    engine = session_factory.kw["bind"].sync_engine

    def record(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement.upper())

    sender = AsyncMock()
    service = OutboxService(handler=sender)
    sqlalchemy_event.listen(engine, "before_cursor_execute", record)
    try:
        async with session_factory() as session:
            assert await service.process_batch(session, now=now) == 1
            assert await service.process_batch(session, now=now + timedelta(seconds=10)) == 0
    finally:
        sqlalchemy_event.remove(engine, "before_cursor_execute", record)
    sender.assert_awaited_once()
    assert not any("NOTIFICATIONS" in statement for statement in statements)
    async with session_factory() as session:
        rows = list(await session.scalars(select(OutboxEvent)))
        assert len(rows) == 1 and rows[0].id == event_id
        assert rows[0].status == OutboxStatus.PROCESSED
        assert rows[0].attempts == (2 if expired_lease else 1)
    assert await notifications(session_factory) == []


async def test_stale_first_success_sees_failed_lease_and_preserves_read_all(session_factory):
    event_id, recipient_id = await outbound_seed(session_factory)
    now = datetime.now(UTC)
    started, release = asyncio.Event(), asyncio.Event()
    attempts = []

    async def delayed(event):
        attempts.append(event.attempts)
        started.set()
        await release.wait()

    async def first_attempt():
        async with session_factory() as session:
            return await OutboxService(handler=delayed).process_batch(
                session, now=now, lease_seconds=1,
            )

    first = asyncio.create_task(first_attempt())
    try:
        await asyncio.wait_for(started.wait(), 5)
        async with session_factory() as session:
            service = OutboxService(handler=AsyncMock(side_effect=TagDirectRejected("rejected")))
            assert await service.process_batch(session, now=now + timedelta(seconds=2)) == 0
        original = (await notifications(session_factory))[0]
        async with session_factory() as session, session.begin():
            result = await NotificationService().read_all(
                session, recipient_id=recipient_id, through=str(original.seq),
            )
            assert result["updated"] == 1 and result["unread_count"] == 0
        read_at = (await notifications(session_factory))[0].read_at
    finally:
        release.set()
        assert await asyncio.wait_for(first, 5) == 1
    assert attempts == [1]
    async with session_factory() as session:
        source = await session.get(OutboxEvent, event_id)
        assert source.status == OutboxStatus.PROCESSED and source.attempts == 2
        operation = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.event_type == "notification.delivery_resolved",
        ))).one()
        assert operation.payload == {"source_event_id": str(event_id)}
    handler = tasks._outbox_handler({
        "session_factory": session_factory, "redis": SimpleNamespace(publish=AsyncMock()),
    })
    handler._bot.send_message = AsyncMock()
    try:
        async with session_factory() as session:
            service = OutboxService(handler=handler)
            assert await service.process_batch(session, now=now + timedelta(seconds=10)) == 3
            assert await service.process_batch(session, now=now + timedelta(seconds=20)) == 1
            assert await service.process_batch(session, now=now + timedelta(seconds=30)) == 0
        handler._bot.send_message.assert_not_awaited()
    finally:
        await handler.aclose()
    rows = await notifications(session_factory)
    assert len(rows) == 1 and rows[0].resolved_at is not None
    assert (rows[0].id, rows[0].seq, rows[0].read_at) == (original.id, original.seq, read_at)
    async with session_factory() as session:
        assert await NotificationService().unread_count(session, recipient_id) == {
            "unread_count": 0, "watermark": str(original.seq),
        }


@pytest.mark.parametrize("exception,state", [
    (TagDirectRejected, "rejected"), (TagDeliveryRejected, "rejected"),
    (TagDirectUnknown, "unknown"), (TagDeliveryUnknown, "unknown"),
    (ValueError, "local_error"),
])
@pytest.mark.parametrize("author", [True, False])
async def test_delivery_retry_one_issue_and_success_resolves(
    session_factory, exception, state, author,
):
    event_id, recipient_id = await outbound_seed(session_factory, author)
    now = datetime.now(UTC)

    async def failing(event):
        if event.event_type == "message.outbound":
            raise exception("private body token=secret")

    for seconds in (0, 10):
        async with session_factory() as session:
            await OutboxService(handler=failing).process_batch(
                session, now=now + timedelta(seconds=seconds),
            )
    rows = await notifications(session_factory)
    assert len(rows) == 1
    row = rows[0]
    assert row.recipient_operator_id == recipient_id
    assert row.data == {"delivery_state": state}
    assert row.read_at is None and row.resolved_at is None
    async with session_factory() as session:
        event = await session.get(OutboxEvent, event_id)
        assert event.attempts == 2 and event.status == OutboxStatus.NEW
        await session.execute(update(Ticket).values(assignee_id=None))
        await session.commit()
        await OutboxService(handler=AsyncMock()).process_batch(
            session, now=now + timedelta(seconds=30),
        )
    handler = tasks._outbox_handler({
        "session_factory": session_factory, "redis": SimpleNamespace(publish=AsyncMock()),
    })
    handler._bot.send_message = AsyncMock()
    try:
        async with session_factory() as session:
            await OutboxService(handler=handler).process_batch(
                session, now=now + timedelta(seconds=40),
            )
        handler._bot.send_message.assert_not_awaited()
    finally:
        await handler.aclose()
    rows = await notifications(session_factory)
    assert len(rows) == 1 and rows[0].id == row.id and rows[0].seq == row.seq
    assert rows[0].resolved_at is not None and rows[0].read_at is None


@pytest.mark.parametrize("event_type", [
    "message.created", "tickets.changed", "notifications.changed", "specialist.left",
    "message.user_received", "specialist.invited",
])
async def test_workspace_failures_are_not_delivery_problems(session_factory, event_type):
    event_id, _ = await outbound_seed(session_factory, event_type=event_type)
    async with session_factory() as session:
        failing = OutboxService(handler=AsyncMock(side_effect=TagDeliveryRejected("redis")))
        await failing.process_batch(session)
        event = await session.get(OutboxEvent, event_id)
        assert event.status == OutboxStatus.NEW and event.attempts == 1
    assert await notifications(session_factory) == []


@pytest.mark.parametrize("inactive", [False, True])
@pytest.mark.parametrize("read", [False, True])
async def test_resolve_notification_failure_retries_without_resending(
    session_factory, monkeypatch, inactive, read,
):
    import json

    event_id, recipient_id = await outbound_seed(session_factory)
    now = datetime.now(UTC)
    publisher = AsyncMock()
    handler = tasks._outbox_handler({
        "session_factory": session_factory, "redis": SimpleNamespace(publish=publisher),
    })
    sender = AsyncMock(side_effect=[TagDirectUnknown("timeout"), None])
    handler._bot.send_message = sender
    service = OutboxService(handler=handler)
    resolution_calls = 0

    async def transient(session, source_event_id):
        nonlocal resolution_calls
        resolution_calls += 1
        await resolve_all_for_source(session, source_event_id)
        if resolution_calls == 1:
            raise RuntimeError("resolution transaction failed")

    monkeypatch.setattr(tasks, "resolve_all_for_source", transient)
    try:
        async with session_factory() as session:
            assert await service.process_batch(session, now=now) == 0
        original = (await notifications(session_factory))[0]
        read_at = now if read else None
        async with session_factory() as session, session.begin():
            await session.execute(update(Notification).values(read_at=read_at))
            if inactive:
                await session.execute(update(Operator).where(Operator.id == recipient_id).values(
                    is_active=False,
                ))
        async with session_factory() as session:
            assert await service.process_batch(session, now=now + timedelta(seconds=10)) == 2
            source = await session.get(OutboxEvent, event_id)
            assert source.status == OutboxStatus.PROCESSED and source.attempts == 2
            operation = (await session.scalars(select(OutboxEvent).where(
                OutboxEvent.event_type == "notification.delivery_resolved",
            ))).one()
            operation_id = operation.id
            assert operation.payload == {"source_event_id": str(event_id)}
            assert operation.idempotency_key == f"notification.delivery_resolved:{event_id}"
            assert operation.status == OutboxStatus.NEW
            assert await OutboxRepository().register(
                session, event_type=operation.event_type, aggregate_type="outbox_event",
                aggregate_id=event_id, idempotency_key=operation.idempotency_key,
                payload=operation.payload,
            ) is None
            await session.commit()
        async with session_factory() as session:
            assert await service.process_batch(session, now=now + timedelta(seconds=20)) == 0
            operation = await session.get(OutboxEvent, operation_id)
            assert operation.status == OutboxStatus.NEW and operation.attempts == 1
            assert operation.next_attempt_at == now + timedelta(seconds=22)
        rows = await notifications(session_factory)
        assert len(rows) == 1 and rows[0].resolved_at is None
        async with session_factory() as session:
            assert await service.process_batch(session, now=now + timedelta(seconds=21)) == 0
            assert await service.process_batch(session, now=now + timedelta(seconds=30)) == 1
            operation = await session.get(OutboxEvent, operation_id)
            assert operation.status == OutboxStatus.PROCESSED and operation.attempts == 2
            assert await service.process_batch(session, now=now + timedelta(seconds=40)) == 1
        async with session_factory() as session, session.begin():
            await resolve_all_for_source(session, event_id)
            await resolve_all_for_source(session, uuid.uuid4())
            if inactive:
                await session.execute(update(Operator).where(Operator.id == recipient_id).values(
                    is_active=True,
                ))
        rows = await notifications(session_factory)
        assert len(rows) == 1 and rows[0].resolved_at is not None
        assert (rows[0].id, rows[0].seq, rows[0].read_at) == (
            original.id, original.seq, read_at,
        )
        assert sender.await_count == 2 and resolution_calls == 2
        published = [json.loads(call.args[1]) for call in publisher.await_args_list]
        assert len(published) == 2
        assert all(body["type"] == "notifications.changed" for body in published)
        assert all(body["payload"] == {"operator_id": str(recipient_id)} for body in published)
    finally:
        await handler.aclose()


async def test_delivery_and_invite_lock_business_before_notification(session_factory, monkeypatch):
    event_id, recipient_id = await outbound_seed(session_factory)
    locked, failed = asyncio.Event(), asyncio.Event()
    original = ParticipantRepository.lock_ticket

    async def hold_ticket(repo, session, ticket_id):
        ticket = await original(repo, session, ticket_id)
        locked.set()
        await failed.wait()
        await asyncio.sleep(0.1)
        return ticket

    monkeypatch.setattr(ParticipantRepository, "lock_ticket", hold_ticket)
    async with session_factory() as session:
        ticket = (await session.scalars(select(Ticket))).one()
        owner = await session.get(Operator, ticket.assignee_id)
        target = await session.get(Operator, recipient_id)

    async def deliver():
        await locked.wait()

        async def handler(event):
            failed.set()
            raise TagDirectRejected("rejected")

        async with session_factory() as session:
            await OutboxService(handler=handler).process_batch(session)

    await asyncio.wait_for(asyncio.gather(
        invite(session_factory, ticket, target, owner), deliver(),
    ), 5)
    rows = await notifications(session_factory)
    assert {row.kind for row in rows} == {"specialist.invited", "delivery.problem"}
    assert all(row.recipient_operator_id == recipient_id for row in rows)
    async with session_factory() as session:
        assert (await session.get(OutboxEvent, event_id)).attempts == 1


async def test_sla_and_participant_lock_order(session_factory, monkeypatch):
    from app.repositories.tickets import TicketRepository

    marked, joining = asyncio.Event(), asyncio.Event()
    monkeypatch.setattr("app.infra.redis_client.RedisClient.publish_event", AsyncMock())
    original = TicketRepository.mark_sla_breached

    async def hold_mark(repo, session, *args, **kwargs):
        result = await original(repo, session, *args, **kwargs)
        marked.set()
        await joining.wait()
        await asyncio.sleep(0.1)
        return result

    monkeypatch.setattr(TicketRepository, "mark_sla_breached", hold_mark)
    async with session_factory() as session:
        operators, tickets = await seed(session, count=1, capacities=(10, 10))
        tickets[0].assignee_id = operators[0].id
        tickets[0].sla_deadline = datetime.now(UTC) - timedelta(minutes=1)
        await session.commit()

    async def join():
        await marked.wait()
        joining.set()
        await invite(session_factory, tickets[0], operators[1], operators[0])

    await asyncio.wait_for(asyncio.gather(
        TicketService().breach_overdue_slas(session_factory), join(),
    ), 5)
    assert {row.kind for row in await notifications(session_factory)} == {
        "sla.breached", "specialist.invited",
    }


async def test_expiring_outbox_batch_retains_safe_context(session_factory):
    first, _ = await outbound_seed(session_factory)
    second, _ = await outbound_seed(session_factory)
    async with session_factory(expire_on_commit=True) as session:
        service = OutboxService(handler=AsyncMock(side_effect=TagDeliveryUnknown()))
        assert await service.process_batch(session) == 0
    assert len(await notifications(session_factory)) == 2
    async with session_factory() as session:
        events = list(await session.scalars(select(OutboxEvent).where(
            OutboxEvent.id.in_([first, second]),
        )))
        assert all(event.attempts == 1 and event.status == OutboxStatus.NEW for event in events)


async def test_auto_fulfilled_stale_pending_clear_is_not_another_event(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=1, capacities=(10, 10))
        tickets[0].pending_assignee_id = operators[0].id
        await session.commit()
        assert await TicketService().route_unassigned(session) == 1
        await session.commit()
    await assign(session_factory, tickets[0], operators[0], operators[1])
    rows = await notifications(session_factory)
    assert [row.kind for row in rows] == ["assignment.fulfilled"]


async def test_notification_sequence_is_allocated_after_all_routing_locks(
    session_factory, monkeypatch,
):
    async with session_factory() as session:
        operators, _ = await seed(session, count=4, capacities=(2, 2))
    emitted = []

    async def record(session, **kwargs):
        emitted.append(kwargs["recipient_id"])
        return await emit(session, **kwargs)

    monkeypatch.setattr("app.services.tickets.emit", record)
    async with session_factory() as session:
        assert await TicketService().route_unassigned(session) == 4
        await session.commit()
    assert emitted == sorted([operator.id for operator in operators] * 2)


async def test_sla_breach_and_deactivation_fk_lock_order(session_factory, monkeypatch):
    from app.repositories.tickets import TicketRepository

    marked, operator_locked = asyncio.Event(), asyncio.Event()
    admin_pid = None
    operator_lock_sql = []
    monkeypatch.setattr("app.infra.redis_client.RedisClient.publish_event", AsyncMock())
    async with session_factory() as session:
        operators, tickets = await seed(session, count=1, capacities=(10, 10, 10))
        owner, replacement, actor = operators
        actor.role = OperatorRole.ADMIN
        tickets[0].assignee_id = owner.id
        tickets[0].sla_deadline = datetime.now(UTC) - timedelta(minutes=1)
        await session.commit()

    class AdminSession(AsyncSession):
        async def scalar(self, statement, *args, **kwargs):
            nonlocal admin_pid
            result = await super().scalar(statement, *args, **kwargs)
            if isinstance(result, Operator):
                operator_lock_sql.append(str(statement.compile(dialect=postgresql.dialect())))
                if result.id == owner.id:
                    admin_pid = await super().scalar(text("SELECT pg_backend_pid()"))
                    operator_locked.set()
            return result

    original = TicketRepository.mark_sla_breached

    async def hold_mark(repo, session, *args, **kwargs):
        result = await original(repo, session, *args, **kwargs)
        marked.set()
        await operator_locked.wait()
        while not await session.scalar(text(
            "SELECT pg_backend_pid() = ANY(pg_blocking_pids(:pid))"
        ), {"pid": admin_pid}):
            await asyncio.sleep(0.01)
        return result

    monkeypatch.setattr(TicketRepository, "mark_sla_breached", hold_mark)
    admin_factory = async_sessionmaker(
        session_factory.kw["bind"], class_=AdminSession, expire_on_commit=False,
    )

    async def deactivate():
        await marked.wait()
        return await deactivate_operator(
            owner.id, OperatorDeactivation(reassign_to=replacement.id),
            request_for(admin_factory), actor,
        )

    breach_count, _ = await asyncio.wait_for(asyncio.gather(
        TicketService().breach_overdue_slas(session_factory), deactivate(),
    ), 10)
    assert breach_count == 1
    assert len(operator_lock_sql) == 2
    assert all("FOR NO KEY UPDATE" in statement for statement in operator_lock_sql)
    async with session_factory() as session:
        ticket = await session.get(Ticket, tickets[0].id)
        assert ticket.sla_breached_at is not None and ticket.assignee_id == replacement.id
        assert not (await session.get(Operator, owner.id)).is_active
        rows = list(await session.scalars(select(Notification)))
        assert len(rows) == 1
        assert rows[0].kind == "sla.breached" and rows[0].recipient_operator_id == owner.id
        assert await session.scalar(select(func.count()).select_from(AuditLog).where(
            AuditLog.action == "operator.deactivated",
        )) == 1
