import asyncio
import json
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi import FastAPI
from sqlalchemy import delete, event, func, inspect, select, text
from sqlalchemy.orm import Session

from app.api import operator
from app.auth.sessions import SESSION_PREFIX
from app.errors import install_error_handlers
from app.infra.redis_client import EVENTS_CHANNEL
from app.models import (
    AuditLog,
    Conversation,
    DialogMode,
    DialogParticipant,
    InternalNote,
    Message,
    MessageAttachment,
    MessageAuthorType,
    MessageDeliveryState,
    Operator,
    OperatorRole,
    OutboxEvent,
    OutboxStatus,
    Ticket,
    TicketStatus,
    TicketStatusHistory,
    User,
)
from app.repositories.conversations import ConversationRepository
from app.repositories.messages import MessageRepository
from app.repositories.participants import ParticipantRepository
from app.repositories.tickets import TicketRepository
from app.services.messages import MessageService
from app.services.outbox import OutboxService
from app.worker import tasks
from tests.conftest import BACKEND_DIR

pytestmark = pytest.mark.anyio


@pytest.fixture
async def api(session_factory):
    tokens = {}
    redis = SimpleNamespace(
        get_string=AsyncMock(side_effect=lambda key: tokens.get(key)),
        publish_event=AsyncMock(),
    )
    app = FastAPI()
    app.state.deps = SimpleNamespace(
        db=SimpleNamespace(session_factory=session_factory), redis=redis
    )
    install_error_handlers(app)
    app.include_router(operator.router)

    def headers(actor):
        token = f"stage1-{actor.id}"
        tokens[SESSION_PREFIX + token] = json.dumps({"operator_id": str(actor.id)})
        return {"Authorization": f"Bearer {token}"}

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        yield client, headers, redis


async def seed(session_factory):
    async with session_factory() as session, session.begin():
        user = User(display_name="User")
        staff = [Operator(email=f"op{i}@test.local", display_name=f"Operator {i}")
                 for i in range(4)]
        session.add_all([user, *staff])
        await session.flush()
        conversation = Conversation(user_id=user.id, mode=DialogMode.HUMAN_ACTIVE)
        session.add(conversation)
        await session.flush()
        ticket = Ticket(
            conversation_id=conversation.id, user_id=user.id, assignee_id=staff[0].id,
            status=TicketStatus.OPEN, sla_deadline=datetime.now(UTC) + timedelta(minutes=15),
        )
        session.add(ticket)
        await MessageRepository().create(
            session, conversation_id=conversation.id,
            sequence_no=await ConversationRepository().allocate_sequence(session, conversation.id),
            author_type=MessageAuthorType.USER, author_user_id=user.id, text="Question",
        )
        return ticket, staff


def ticket_url(ticket, suffix=""):
    return f"/api/v1/operator/tickets/{ticket.id}{suffix}"


async def invite(api, ticket, inviter, specialist):
    client, headers, _ = api
    response = await client.post(
        ticket_url(ticket, "/specialists"), headers=headers(inviter),
        json={"operator_id": str(specialist.id)},
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "ticket_id": str(ticket.id), "specialist_id": str(specialist.id)
    }


async def counts(session_factory):
    async with session_factory() as session:
        return {model.__tablename__: await session.scalar(select(func.count()).select_from(model))
                for model in (Message, InternalNote, AuditLog, OutboxEvent, TicketStatusHistory)}


async def test_persisted_authors_all_pages_reply_attachments_and_note_contract(
    session_factory, api,
):
    ticket, staff = await seed(session_factory)
    client, headers, _ = api
    replies = []
    for actor in staff[:2]:
        response = await client.post(
            ticket_url(ticket, "/replies"), headers=headers(actor),
            json={"text": actor.display_name},
        )
        assert response.status_code == 200
        body = response.json()
        assert set(body) == {"message_id", "ticket_id", "status", "message"}
        assert body["message_id"] == body["message"]["message_id"]
        assert body["status"] == "PENDING_USER"
        replies.append(body["message"])
    await invite(api, ticket, staff[0], staff[2])
    async with session_factory() as session, session.begin():
        attachment = MessageAttachment(
            conversation_id=ticket.conversation_id, file_name="details.txt", mime_type="text/plain",
            size_bytes=7, storage_key=uuid.uuid4().hex, uploaded_by_operator_id=staff[2].id,
        )
        session.add(attachment)
        await session.flush()
        attachment_id = attachment.id
    response = await client.post(
        ticket_url(ticket, "/replies"), headers=headers(staff[2]),
        json={"text": "", "attachment_ids": [str(attachment_id)]},
    )
    assert response.status_code == 200
    replies.append(response.json()["message"])
    assert set(replies[-1]) == {
        "message_id", "sequence_no", "author_type", "author_operator_id", "author_name",
        "text", "created_at", "attachments",
    }
    assert replies[-1]["attachments"] == [{
        "id": str(attachment_id), "file_name": "details.txt", "mime_type": "text/plain",
        "size_bytes": 7,
    }]
    async with session_factory() as session, session.begin():
        stored = await session.get(Ticket, ticket.id)
        stored.assignee_id = staff[3].id
        legacy = await MessageRepository().create(
            session, conversation_id=ticket.conversation_id,
            sequence_no=await ConversationRepository().allocate_sequence(
                session, ticket.conversation_id
            ), author_type=MessageAuthorType.OPERATOR, text="Legacy",
        )
        legacy_id = str(legacy.id)
    page = (await client.get(
        ticket_url(ticket), headers=headers(staff[0]), params={"message_limit": 2}
    )).json()
    found = page["messages"]
    cursor = page["message_page"]["before_sequence"]
    while cursor:
        page = (await client.get(
            ticket_url(ticket, "/messages"), headers=headers(staff[0]),
            params={"limit": 2, "before_sequence": cursor},
        )).json()
        found = page["messages"] + found
        cursor = page["message_page"]["before_sequence"]
    by_id = {message["message_id"]: message for message in found}
    assert len(by_id) == 5
    for actor, reply in zip(staff, replies, strict=False):
        assert by_id[reply["message_id"]] == reply
        assert reply["author_operator_id"] == str(actor.id)
        assert reply["author_name"] == actor.display_name
    assert by_id[legacy_id]["author_operator_id"] is None
    assert by_id[legacy_id]["author_name"] is None
    assert found[0]["author_operator_id"] is None
    assert found[0]["author_name"] == "User"
    before = await counts(session_factory)
    notes_url = f"/api/v1/operator/conversations/{ticket.conversation_id}/notes"
    note_response = await client.post(
        notes_url, headers=headers(staff[2]), json={"body": "Internal only"}
    )
    assert note_response.status_code == 201
    note = note_response.json()
    assert set(note) == {"note_id", "conversation_id", "author_id", "author_name", "body",
                         "created_at"}
    assert note["author_id"] == str(staff[2].id)
    assert note["author_name"] == staff[2].display_name
    assert (await client.get(notes_url, headers=headers(staff[0]))).json()["notes"] == [note]
    after = await counts(session_factory)
    assert after["messages"] == before["messages"]
    assert after["outbox_events"] == before["outbox_events"]


async def test_reply_workspace_event_precedes_blocked_tag_and_rolls_back(
    session_factory, monkeypatch,
):
    ticket, staff = await seed(session_factory)
    registered = []
    original = OutboxService.register

    async def recording(self, session, **kwargs):
        registered.append(kwargs["event_type"])
        return await original(self, session, **kwargs)

    monkeypatch.setattr(OutboxService, "register", recording)
    async with session_factory() as session:
        result = await MessageService().add_operator_reply(
            session, ticket_id=ticket.id, operator_id=staff[1].id, text="Private reply body"
        )
    assert registered == ["message.created", "message.outbound"]
    async with session_factory() as session:
        events = list(await session.scalars(select(OutboxEvent).order_by(OutboxEvent.created_at)))
        assert [row.event_type for row in events] == registered
        assert events[0].created_at < events[1].created_at
        assert events[0].payload == {
            "ticket_id": str(ticket.id), "conversation_id": str(ticket.conversation_id),
            "message_id": str(result.message.id),
        }
        assert events[0].idempotency_key == f"message.created:{result.message.id}"
    published = []
    outbound_started = asyncio.Event()
    release = asyncio.Event()

    async def publish(channel, body):
        assert channel == EVENTS_CHANNEL
        published.append(json.loads(body))

    async def send(payload):
        assert published[0]["type"] == "message.created"
        assert published[0]["event_id"] == str(events[0].id)
        outbound_started.set()
        await release.wait()

    ctx = {"session_factory": session_factory, "redis": SimpleNamespace(publish=publish)}
    handler = tasks._outbox_handler(ctx)
    handler._bot.send_message = send
    work = asyncio.create_task(tasks.process_outbox(ctx))
    try:
        await asyncio.wait_for(outbound_started.wait(), 3)
        assert not work.done()
    finally:
        release.set()
        assert await asyncio.wait_for(work, 3) == 2
        await handler.aclose()
    before = await counts(session_factory)

    async def fail_outbound(self, session, **kwargs):
        if kwargs["event_type"] == "message.outbound":
            raise RuntimeError("registration failed")
        return await original(self, session, **kwargs)

    monkeypatch.setattr(OutboxService, "register", fail_outbound)
    async with session_factory() as session:
        with pytest.raises(RuntimeError):
            await MessageService().add_operator_reply(
                session, ticket_id=ticket.id, operator_id=staff[0].id, text="Rolled back"
            )
    assert await counts(session_factory) == before


@pytest.mark.parametrize("recipient_case", ["same", "changed", "legacy", "leaver", "none"])
async def test_leave_exactly_once_recipients_internal_line_and_unchanged_ticket(
    session_factory, api, recipient_case,
):
    ticket, staff = await seed(session_factory)
    client, headers, redis = api
    await invite(api, ticket, staff[0], staff[2])
    async with session_factory() as session, session.begin():
        participant = await session.scalar(select(DialogParticipant))
        generation = participant.joined_at
        if recipient_case in {"legacy", "none"}:
            participant.invited_by_operator_id = None
        stored = await session.get(Ticket, ticket.id)
        if recipient_case == "changed":
            stored.assignee_id = staff[1].id
        elif recipient_case == "leaver":
            stored.assignee_id = staff[2].id
        elif recipient_case == "none":
            stored.assignee_id = None
        await session.flush()
        snapshot = (stored.status, stored.sla_deadline, stored.sla_breached_at,
                    stored.state_version, stored.updated_at)
        unread = await MessageRepository().unread_counts(session, [ticket.conversation_id])
        queue_unread = await TicketRepository().queue_unread_counts(
            session, [ticket.conversation_id]
        )
    redis.publish_event.reset_mock()
    responses = await asyncio.wait_for(asyncio.gather(*[
        client.post(ticket_url(ticket, "/leave"), headers=headers(staff[2])) for _ in range(2)
    ]), 5)
    assert sorted(response.status_code for response in responses) == [200, 409]
    assert (await client.post(
        ticket_url(ticket, "/leave"), headers=headers(staff[2])
    )).status_code == 409
    published = [json.loads(call.args[0]) for call in redis.publish_event.await_args_list]
    async with session_factory() as session:
        participant = await session.scalar(select(DialogParticipant))
        assert participant.left_at is not None
        assert participant.joined_at == generation
        stored = await session.get(Ticket, ticket.id)
        assert (stored.status, stored.sla_deadline, stored.sla_breached_at,
                stored.state_version, stored.updated_at) == snapshot
        assert await MessageRepository().unread_counts(session, [ticket.conversation_id]) == unread
        assert await TicketRepository().queue_unread_counts(
            session, [ticket.conversation_id]
        ) == queue_unread
        assert await session.scalar(select(func.count()).select_from(TicketStatusHistory)) == 0
        lines = list(await session.scalars(select(Message).where(
            Message.author_type == MessageAuthorType.SYSTEM
        )))
        assert len(lines) == 1
        line = lines[0]
        assert line.text == "Operator 2 покинул(а) чат"
        assert line.delivery_state == MessageDeliveryState.DELIVERED
        assert line.author_operator_id is None
        assert line.sequence_no == 2
        audits = list(await session.scalars(select(AuditLog).where(
            AuditLog.action == "specialist.left"
        )))
        assert len(audits) == 1
        events = list(await session.scalars(select(OutboxEvent)))
        assert not any(row.event_type == "message.outbound" for row in events)
        notifications = [row for row in events if row.event_type == "specialist.left"]
        expected = set() if recipient_case == "none" else {str(staff[0].id)}
        if recipient_case == "changed":
            expected.add(str(staff[1].id))
        assert {row.payload["operator_id"] for row in notifications} == expected
        assert len(notifications) == len(expected)
        for row in notifications:
            assert row.payload == {
                "operator_id": row.payload["operator_id"], "ticket_id": str(ticket.id),
                "conversation_id": str(ticket.conversation_id), "specialist_id": str(staff[2].id),
                "specialist_name": staff[2].display_name, "message_id": str(line.id),
            }
            assert generation.isoformat() in row.idempotency_key
        created = [row for row in events if row.event_type == "message.created"]
        assert len(created) == 1
        assert created[0].payload["message_id"] == str(line.id)
        live_events = [row for row in events if row.event_type != "notifications.changed"]
        assert {body["event_id"] for body in published} == {str(row.id) for row in live_events}
        assert len(published) == len(live_events)
        durable = [row for row in events if row.event_type == "notifications.changed"]
        assert len(durable) == 1 + len(expected)
        assert {row.payload["operator_id"] for row in durable} == expected | {str(staff[2].id)}


async def test_duplicate_invite_preserves_inviter_reinvite_resets_generation(session_factory, api):
    ticket, staff = await seed(session_factory)
    client, headers, redis = api
    async with session_factory() as session, session.begin():
        stored = await session.get(Operator, staff[1].id)
        stored.role = OperatorRole.SUPERVISOR
    await asyncio.wait_for(asyncio.gather(*[
        invite(api, ticket, staff[0], staff[2]) for _ in range(2)
    ]), 5)
    async with session_factory() as session:
        participant = await session.scalar(select(DialogParticipant))
        generation = participant.joined_at
    await invite(api, ticket, staff[1], staff[2])
    async with session_factory() as session:
        participant = await session.scalar(select(DialogParticipant))
        assert participant.invited_by_operator_id == staff[0].id
        assert participant.joined_at == generation
        assert await session.scalar(select(func.count()).select_from(AuditLog).where(
            AuditLog.action == "specialist.invited"
        )) == 1
    invites = [json.loads(call.args[0]) for call in redis.publish_event.await_args_list
               if json.loads(call.args[0])["type"] == "specialist.invited"]
    assert invites == [{"type": "specialist.invited", "payload": {
        "operator_id": str(staff[2].id), "ticket_id": str(ticket.id),
        "invited_by": staff[0].display_name,
    }}]
    assert (await client.post(
        ticket_url(ticket, "/leave"), headers=headers(staff[2])
    )).status_code == 200
    await invite(api, ticket, staff[1], staff[2])
    async with session_factory() as session:
        participant = await session.scalar(select(DialogParticipant))
        assert participant.joined_at > generation
        assert participant.invited_by_operator_id == staff[1].id
        assert participant.left_at is None
    assert (await client.post(
        ticket_url(ticket, "/leave"), headers=headers(staff[2])
    )).status_code == 200
    async with session_factory() as session:
        notifications = list(await session.scalars(select(OutboxEvent).where(
            OutboxEvent.event_type == "specialist.left"
        )))
        assert len(notifications) == 3
        assert len({row.idempotency_key for row in notifications}) == 3


@pytest.mark.parametrize("operation", ["invite", "leave", "reply"])
async def test_commit_failure_has_no_notifications_or_partial_rows(
    session_factory, api, operation,
):
    ticket, staff = await seed(session_factory)
    client, headers, redis = api
    if operation == "leave":
        await invite(api, ticket, staff[0], staff[2])
    before = await counts(session_factory)
    redis.publish_event.reset_mock()

    def fail_commit(session):
        raise RuntimeError("commit failed")

    event.listen(Session, "before_commit", fail_commit)
    try:
        with pytest.raises(RuntimeError, match="commit failed"):
            if operation == "invite":
                await invite(api, ticket, staff[0], staff[2])
            elif operation == "leave":
                await client.post(ticket_url(ticket, "/leave"), headers=headers(staff[2]))
            else:
                await client.post(
                    ticket_url(ticket, "/replies"), headers=headers(staff[0]), json={"text": "No"}
                )
    finally:
        event.remove(Session, "before_commit", fail_commit)
    assert await counts(session_factory) == before
    redis.publish_event.assert_not_awaited()
    async with session_factory() as session:
        participant = await session.scalar(select(DialogParticipant))
        if operation == "leave":
            assert participant.left_at is None
        else:
            assert participant is None


@pytest.mark.parametrize("event_type", ["message.created", "specialist.left", "note.created"])
@pytest.mark.parametrize("failure", ["error", "timeout", "missing"])
async def test_workspace_publish_failure_retries_with_same_event_id(
    session_factory, event_type, failure,
):
    async with session_factory() as session, session.begin():
        registered = await OutboxService().register(
            session, event_type=event_type, aggregate_type="message", aggregate_id=uuid.uuid4(),
            idempotency_key=f"stage1:{event_type}", payload={"message_id": str(uuid.uuid4())},
        )
    published = []

    async def publish(channel, body):
        published.append(json.loads(body))
        assert channel == EVENTS_CHANNEL
        if failure == "timeout":
            await asyncio.sleep(30)
        raise RuntimeError("Redis unavailable")

    ctx = {"session_factory": session_factory}
    if failure != "missing":
        ctx["redis"] = SimpleNamespace(publish=publish)
    handler = tasks._outbox_handler(ctx)
    try:
        assert await asyncio.wait_for(tasks.process_outbox(ctx), 3) == 0
        async with session_factory() as session, session.begin():
            row = await session.get(OutboxEvent, registered.id)
            assert row.status == OutboxStatus.NEW
            assert row.attempts == 1
            assert row.last_error
            assert row.next_attempt_at
            row.next_attempt_at = datetime.now(UTC) - timedelta(seconds=1)
        publisher = AsyncMock()
        ctx["redis"] = SimpleNamespace(publish=publisher)
        assert await tasks.process_outbox(ctx) == 1
        sent = json.loads(publisher.await_args.args[1])
        assert sent == {
            "type": event_type, "payload": registered.payload, "event_id": str(registered.id)
        }
        if published:
            assert published == [sent]
    finally:
        await handler.aclose()


async def test_inviter_migration_nullable_uuid_set_null_and_repository_compatibility(
    session_factory,
):
    ticket, staff = await seed(session_factory)
    async with session_factory() as session, session.begin():
        conn = await session.connection()
        columns, foreign_keys = await conn.run_sync(lambda connection: (
            inspect(connection).get_columns("dialog_participants"),
            inspect(connection).get_foreign_keys("dialog_participants"),
        ))
        column = next(col for col in columns if col["name"] == "invited_by_operator_id")
        assert column["nullable"]
        assert str(column["type"]) == "UUID"
        fk = next(fk for fk in foreign_keys
                  if fk["constrained_columns"] == ["invited_by_operator_id"])
        assert fk["referred_table"] == "operators"
        assert fk["options"]["ondelete"] == "SET NULL"
        repo = ParticipantRepository()
        legacy = await repo.invite(
            session, conversation_id=ticket.conversation_id, operator_id=staff[2].id
        )
        assert legacy.invited_by_operator_id is None
        other = await repo.invite(
            session, conversation_id=ticket.conversation_id, operator_id=staff[3].id,
            invited_by_operator_id=staff[1].id,
        )
        await session.execute(delete(Operator).where(Operator.id == staff[1].id))
        await session.refresh(other)
        assert other.invited_by_operator_id is None


async def test_migration0032_roundtrip_preserves_legacy_membership(session_factory):
    ticket, staff = await seed(session_factory)
    async with session_factory() as session, session.begin():
        participant = await ParticipantRepository().invite(
            session, conversation_id=ticket.conversation_id, operator_id=staff[2].id
        )
        participant_id, generation = participant.id, participant.joined_at
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    await asyncio.to_thread(command.downgrade, config, "0031_user_interaction_ratings")
    try:
        async with session_factory() as session:
            assert await session.scalar(text(
                "SELECT version_num FROM alembic_version"
            )) == "0031_user_interaction_ratings"
            columns = await (await session.connection()).run_sync(
                lambda conn: inspect(conn).get_columns("dialog_participants")
            )
            assert "invited_by_operator_id" not in {column["name"] for column in columns}
            assert await session.scalar(text(
                "SELECT joined_at FROM dialog_participants WHERE id = :id"
            ), {"id": participant_id}) == generation
    finally:
        await asyncio.to_thread(command.upgrade, config, "head")
    async with session_factory() as session:
        row = (await session.execute(text(
            "SELECT joined_at, invited_by_operator_id FROM dialog_participants WHERE id = :id"
        ), {"id": participant_id})).one()
        assert row.joined_at == generation
        assert row.invited_by_operator_id is None


async def test_concurrent_leave_invite_and_reply_finish_without_deadlocks(session_factory, api):
    ticket, staff = await seed(session_factory)
    client, headers, _ = api
    await invite(api, ticket, staff[0], staff[2])

    async def reply():
        async with session_factory() as session:
            return await MessageService().add_operator_reply(
                session, ticket_id=ticket.id, operator_id=staff[0].id, text="Concurrent"
            )

    results = await asyncio.wait_for(asyncio.gather(
        client.post(ticket_url(ticket, "/leave"), headers=headers(staff[2])),
        invite(api, ticket, staff[0], staff[2]), reply(),
    ), 5)
    assert results[0].status_code == 200
    async with session_factory() as session:
        messages = list(await session.scalars(select(Message).order_by(Message.sequence_no)))
        assert [message.sequence_no for message in messages] == [1, 2, 3]
        assert await session.scalar(select(func.count()).select_from(DialogParticipant)) == 1


async def test_existing_invite_auth_and_read_access_are_preserved(session_factory, api):
    ticket, staff = await seed(session_factory)
    client, headers, _ = api
    response = await client.post(
        ticket_url(ticket, "/specialists"), headers=headers(staff[1]),
        json={"operator_id": str(staff[2].id)},
    )
    assert response.status_code == 403
    assert (await client.get(ticket_url(ticket), headers=headers(staff[1]))).status_code == 200
    await invite(api, ticket, staff[0], staff[2])
    await invite(api, ticket, staff[2], staff[3])


@pytest.mark.parametrize("operation", ["reply", "leave"])
async def test_fast_publish_bypasses_already_blocked_old_outbound(
    session_factory, api, operation,
):
    ticket, staff = await seed(session_factory)
    client, headers, redis = api
    if operation == "leave":
        await invite(api, ticket, staff[0], staff[2])
    async with session_factory() as session, session.begin():
        old = await OutboxService().register(
            session, event_type="message.outbound", aggregate_type="message",
            aggregate_id=uuid.uuid4(), idempotency_key="old-blocked",
            payload={"message_id": "old-blocked"},
        )
    outbound_started = asyncio.Event()
    release = asyncio.Event()
    published = []
    worker_published = []

    async def fast_publish(body):
        sent = json.loads(body)
        async with session_factory() as session:
            stored = await session.get(OutboxEvent, uuid.UUID(sent["event_id"]))
            assert stored is not None
            assert sent == {
                "type": stored.event_type, "payload": stored.payload, "event_id": str(stored.id)
            }
            assert await session.get(Message, uuid.UUID(stored.payload["message_id"])) is not None
            if operation == "leave":
                participant = await session.scalar(select(DialogParticipant))
                assert participant.left_at is not None
            else:
                assert (await session.get(Ticket, ticket.id)).status == TicketStatus.PENDING_USER
        published.append(sent)

    async def worker_publish(channel, body):
        assert channel == EVENTS_CHANNEL
        worker_published.append(json.loads(body))

    async def send(payload):
        if payload["message_id"] == "old-blocked":
            outbound_started.set()
            await release.wait()

    redis.publish_event = AsyncMock(side_effect=fast_publish)
    ctx = {"session_factory": session_factory,
           "redis": SimpleNamespace(publish=worker_publish)}
    handler = tasks._outbox_handler(ctx)
    handler._bot.send_message = send
    worker = asyncio.create_task(tasks.process_outbox(ctx))
    try:
        await asyncio.wait_for(outbound_started.wait(), 3)
        if operation == "reply":
            response = await asyncio.wait_for(client.post(
                ticket_url(ticket, "/replies"), headers=headers(staff[1]), json={"text": "New"}
            ), 3)
        else:
            response = await asyncio.wait_for(client.post(
                ticket_url(ticket, "/leave"), headers=headers(staff[2])
            ), 3)
        assert response.status_code == 200, response.text
        assert not worker.done()
        assert {body["type"] for body in published} == (
            {"message.created"} if operation == "reply" else {"message.created", "specialist.left"}
        )
        async with session_factory() as session:
            assert (await session.get(OutboxEvent, old.id)).status == OutboxStatus.PROCESSING
            pending = list(await session.scalars(select(OutboxEvent).where(
                OutboxEvent.event_type.in_(["message.created", "specialist.left"])
            )))
            assert {str(row.id) for row in pending} == {body["event_id"] for body in published}
            assert all(row.status == OutboxStatus.NEW for row in pending)
    finally:
        release.set()
        await asyncio.wait_for(worker, 3)
    try:
        await tasks.process_outbox(ctx)
        live = [body for body in worker_published if body["type"] != "notifications.changed"]
        assert sorted(live, key=lambda body: body["event_id"]) == sorted(
            published, key=lambda body: body["event_id"]
        )
        assert len(worker_published) == len(published) + (2 if operation == "leave" else 0)
    finally:
        await handler.aclose()


@pytest.mark.parametrize("operation", ["reply", "leave"])
@pytest.mark.parametrize("failure", ["error", "timeout", "mixed"])
async def test_fast_publish_failure_keeps_success_and_durable_fallback(
    session_factory, api, operation, failure,
):
    ticket, staff = await seed(session_factory)
    client, headers, redis = api
    if operation == "leave":
        await invite(api, ticket, staff[0], staff[2])
        async with session_factory() as session, session.begin():
            stored = await session.get(Ticket, ticket.id)
            stored.assignee_id = staff[1].id
    attempted = []
    active = set()

    async def fail(body):
        sent = json.loads(body)
        attempted.append(sent)
        active.add(sent["event_id"])
        try:
            if failure == "timeout" or failure == "mixed" and sent["type"] == "specialist.left":
                await asyncio.sleep(30)
            raise RuntimeError("Redis unavailable")
        finally:
            active.remove(sent["event_id"])

    redis.publish_event = AsyncMock(side_effect=fail)
    if operation == "reply":
        response = await asyncio.wait_for(client.post(
            ticket_url(ticket, "/replies"), headers=headers(staff[0]), json={"text": "Committed"}
        ), 2)
    else:
        response = await asyncio.wait_for(client.post(
            ticket_url(ticket, "/leave"), headers=headers(staff[2])
        ), 2)
    assert response.status_code == 200, response.text
    assert not active
    assert len(attempted) == (1 if operation == "reply" else 3)
    async with session_factory() as session:
        events = list(await session.scalars(select(OutboxEvent)))
        assert all(row.status == OutboxStatus.NEW for row in events)
        assert all(row.attempts == 0 for row in events)
        messages = list(await session.scalars(select(Message).where(
            Message.id.in_({uuid.UUID(body["payload"]["message_id"]) for body in attempted})
        )))
        assert len(messages) == 1
    publisher = AsyncMock()
    ctx = {"session_factory": session_factory, "redis": SimpleNamespace(publish=publisher)}
    handler = tasks._outbox_handler(ctx)
    handler._bot.send_message = AsyncMock()
    try:
        assert await tasks.process_outbox(ctx) == len(events)
        retried = [json.loads(call.args[1]) for call in publisher.await_args_list]
        live = [body for body in retried if body["type"] != "notifications.changed"]
        assert sorted(live, key=lambda body: body["event_id"]) == sorted(
            attempted, key=lambda body: body["event_id"]
        )
        assert len(retried) == len(attempted) + (3 if operation == "leave" else 0)
    finally:
        await handler.aclose()
