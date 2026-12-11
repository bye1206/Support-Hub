import asyncio
import json
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI, WebSocketDisconnect
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import RedisError
from sqlalchemy import func, inspect, select, update
from starlette.websockets import WebSocketState

from app.api import notifications, ws
from app.auth.sessions import SESSION_PREFIX
from app.config import get_settings
from app.errors import install_error_handlers
from app.models import (
    Conversation,
    Notification,
    NotificationRecipientState,
    Operator,
    OperatorRole,
    OutboxEvent,
    OutboxStatus,
    Ticket,
    User,
)
from app.models.notification import NOTIFICATION_KINDS
from app.services.notifications import NotificationService, emit, resolve
from app.services.operator_presence_guard import state
from app.services.outbox import OutboxService
from app.worker import tasks

pytestmark = pytest.mark.anyio
BASE = "/api/v1/operator/notifications"


async def seed(factory, role=OperatorRole.OPERATOR):
    async with factory() as session, session.begin():
        operator = Operator(email=f"{uuid.uuid4()}@corp.test", role=role)
        user = User(display_name="User")
        session.add_all([operator, user])
        await session.flush()
        conversation = Conversation(user_id=user.id)
        session.add(conversation)
        await session.flush()
        ticket = Ticket(user_id=user.id, conversation_id=conversation.id)
        session.add(ticket)
        await session.flush()
        return operator, ticket


async def add(session, operator, ticket, key, **kwargs):
    return await emit(
        session, recipient_id=operator.id, source_key=key,
        kind=kwargs.pop("kind", "ticket.assigned"), ticket_id=ticket.id,
        user_id=ticket.user_id, conversation_id=ticket.conversation_id, **kwargs,
    )


@pytest.fixture
async def api(session_factory):
    from tests.test_operator_presence_guard import FakeRedis

    tokens = {}
    store = FakeRedis()
    store.values = tokens
    redis = SimpleNamespace(
        get_string=AsyncMock(side_effect=lambda key: tokens.get(key)),
        eval=store.eval, lock=store.lock,
    )
    app = FastAPI()
    app.state.deps = SimpleNamespace(
        db=SimpleNamespace(session_factory=session_factory), redis=redis,
    )
    install_error_handlers(app)
    app.include_router(notifications.router)

    def headers(operator):
        token = f"notification-test-{operator.id}"
        tokens[SESSION_PREFIX + token] = json.dumps({"operator_id": str(operator.id)})
        return {"Authorization": f"Bearer {token}"}

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test",
    ) as client:
        yield client, headers, app.state.deps, tokens


async def test_emit_dedups_source_key_and_skips_inactive(session_factory):
    operator, ticket = await seed(session_factory)
    other, _ = await seed(session_factory)
    async with session_factory() as session, session.begin():
        await session.execute(update(Operator).where(
            Operator.id == other.id,
        ).values(is_active=False))
        first = await add(session, operator, ticket, "same")
        duplicate = await add(session, operator, ticket, "same")
        inactive = await add(session, other, ticket, "same")
        second = await add(session, operator, ticket, "other")
    assert first is not None and duplicate is None and inactive is None
    assert second is not None and second.seq == 2 and first.seq == 1
    async with session_factory() as session:
        rows = list(await session.scalars(select(Notification)))
        assert {row.recipient_operator_id for row in rows} == {operator.id}
        assert sorted(row.source_key for row in rows) == ["other", "same"]


async def test_emit_deduplicates_concurrently_and_commits_outbox(session_factory):
    operator, ticket = await seed(session_factory)
    started = asyncio.Event()

    async def duplicate():
        async with session_factory() as session, session.begin():
            started.set()
            return await add(session, operator, ticket, "same")

    async with session_factory() as first:
        row = await add(first, operator, ticket, "same")
        task = asyncio.create_task(duplicate())
        await started.wait()
        await asyncio.sleep(0.05)
        assert not task.done()
        async with session_factory() as observer:
            assert await observer.scalar(select(func.count()).select_from(Notification)) == 0
            assert await observer.scalar(select(func.count()).select_from(OutboxEvent)) == 0
        await first.commit()
        assert await asyncio.wait_for(task, 3) is None
    async with session_factory() as session:
        state = await session.get(NotificationRecipientState, operator.id)
        assert state.last_seq == row.seq == 1
        events = list(await session.scalars(select(OutboxEvent)))
        assert sorted(event.event_type for event in events) == [
            "notifications.changed", "operator.alert",
        ]
        event = next(event for event in events if event.event_type == "notifications.changed")
        assert event.payload == {"operator_id": str(operator.id)}
        alert = next(event for event in events if event.event_type == "operator.alert")
        assert alert.payload == {
            "operator_id": str(operator.id), "alert_id": f"notification:{row.id}",
            "kind": "ticket.assigned", "ticket_id": str(ticket.id),
            "conversation_id": str(ticket.conversation_id),
        }


async def test_rollback_removes_notification_state_and_outbox(session_factory):
    operator, ticket = await seed(session_factory)
    async with session_factory() as session:
        await add(session, operator, ticket, "rolled-back")
        await session.rollback()
    async with session_factory() as session, session.begin():
        for model in (Notification, NotificationRecipientState, OutboxEvent):
            assert await session.scalar(select(func.count()).select_from(model)) == 0
        row = await add(session, operator, ticket, "rolled-back")
        assert row.seq == 1


async def test_read_all_waits_for_held_sequence_but_never_reads_newer(session_factory):
    operator, ticket = await seed(session_factory)
    service = NotificationService()
    async with session_factory() as session, session.begin():
        await add(session, operator, ticket, "old")
    async with session_factory() as session, session.begin():
        snapshot = await service.page(session, operator)
    started = asyncio.Event()

    async def read_all():
        async with session_factory() as session, session.begin():
            started.set()
            return await service.read_all(
                session, recipient_id=operator.id, through=snapshot["watermark"],
            )

    async with session_factory() as writer:
        newer = await add(writer, operator, ticket, "new-held")
        task = asyncio.create_task(read_all())
        await started.wait()
        await asyncio.sleep(0.05)
        assert not task.done()
        await writer.commit()
        result = await asyncio.wait_for(task, 3)
    assert result == {"through": "1", "updated": 1, "unread_count": 1, "watermark": "2"}
    async with session_factory() as session:
        assert (await session.get(Notification, newer.id)).read_at is None


async def test_emit_waits_for_read_all_commit(session_factory):
    operator, ticket = await seed(session_factory)
    service = NotificationService()
    async with session_factory() as session, session.begin():
        await add(session, operator, ticket, "old")
    started = asyncio.Event()

    async def create():
        async with session_factory() as session, session.begin():
            started.set()
            return await add(session, operator, ticket, "new")

    async with session_factory() as reader:
        result = await service.read_all(reader, recipient_id=operator.id, through="1")
        task = asyncio.create_task(create())
        await started.wait()
        await asyncio.sleep(0.05)
        assert not task.done()
        assert result["unread_count"] == 0
        await reader.commit()
        row = await asyncio.wait_for(task, 3)
        assert row.seq == 2 and row.read_at is None


@pytest.mark.parametrize("role", list(OperatorRole))
async def test_api_isolation_read_idempotency_and_resolve(session_factory, api, role):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory, role)
    other, other_ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        row = await add(session, operator, ticket, "one", kind="delivery.problem")
        foreign = await add(session, other, other_ticket, "one")
    auth = headers(operator)
    listing = (await client.get(BASE, headers=auth)).json()
    assert [item["id"] for item in listing["items"]] == [str(row.id)]
    assert set(listing["items"][0]) == {
        "id", "seq", "kind", "ticket_id", "user_id", "conversation_id", "actor_id", "data",
        "created_at", "read_at", "resolved_at",
    }
    assert listing["items"][0]["seq"] == "1"
    for notification_id in (foreign.id, uuid.uuid4()):
        response = await client.post(f"{BASE}/{notification_id}/read", headers=auth)
        assert response.status_code == 404
    async with session_factory() as session, session.begin():
        assert await resolve(session, recipient_id=operator.id, source_key="one") is True
        assert await resolve(session, recipient_id=operator.id, source_key="one") is False
        assert await resolve(session, recipient_id=operator.id, source_key="missing") is False
    assert (await client.get(f"{BASE}/unread-count", headers=auth)).json() == {
        "unread_count": 1, "watermark": "1",
    }
    first = await client.post(f"{BASE}/{row.id}/read", headers=auth)
    repeat = await client.post(f"{BASE}/{row.id}/read", headers=auth)
    assert first.status_code == repeat.status_code == 200
    assert first.json() == repeat.json()
    assert first.json()["read_at"] is not None
    assert first.json()["unread_count"] == 0
    all_read = await client.post(f"{BASE}/read-all", headers=auth, json={"through": "1"})
    assert all_read.json()["updated"] == 0
    assert (await client.get(f"{BASE}/unread-count", headers=headers(other))).json() == {
        "unread_count": 1, "watermark": "1",
    }
    final = (await client.get(BASE, headers=auth)).json()["items"][0]
    assert final["resolved_at"] and final["read_at"]
    async with session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(Notification)) == 2
        assert await session.scalar(select(func.count()).select_from(OutboxEvent)) == 5
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "notifications.changed",
        )) == 4
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "operator.alert",
            OutboxEvent.aggregate_id == other.id,
        )) == 1
        stored = await session.get(Ticket, ticket.id)
        assert stored.assignee_id is None


async def test_keyset_unread_paging_bound_snapshot_and_cursor_validation(session_factory, api):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    other, _ = await seed(session_factory)
    async with session_factory() as session, session.begin():
        rows = [await add(session, operator, ticket, str(index)) for index in range(5)]
    auth = headers(operator)
    first = (await client.get(BASE, headers=auth, params={
        "unread_only": "true", "limit": 2,
    })).json()
    assert [item["seq"] for item in first["items"]] == ["5", "4"]
    cursor = first["next_cursor"]
    for row in (rows[4], rows[3], rows[1]):
        assert (await client.post(f"{BASE}/{row.id}/read", headers=auth)).status_code == 200
    async with session_factory() as session, session.begin():
        await add(session, operator, ticket, "new")
    second = (await client.get(BASE, headers=auth, params={
        "unread_only": "true", "limit": 2, "cursor": cursor,
    })).json()
    assert [item["seq"] for item in second["items"]] == ["3", "1"]
    assert second["watermark"] == first["watermark"] == "5"
    assert second["unread_count"] == 3
    assert second["next_cursor"] is None and second["has_more"] is False
    for bad_auth, params in (
        (headers(other), {"cursor": cursor, "unread_only": "true"}),
        (auth, {"cursor": cursor, "unread_only": "false"}),
        (auth, {"cursor": cursor[:-3] + "abc", "unread_only": "true"}),
        (auth, {"cursor": "malformed"}),
        (auth, {"cursor": "!"}),
        (auth, {"limit": 101}),
        (auth, {"limit": 0}),
    ):
        assert (await client.get(BASE, headers=bad_auth, params=params)).status_code == 422
    response = await client.post(f"{BASE}/read-all", headers=auth, json={"through": "5"})
    assert response.json() == {"through": "5", "updated": 2, "unread_count": 1, "watermark": "6"}
    repeat = await client.post(f"{BASE}/read-all", headers=auth, json={"through": "5"})
    assert repeat.json()["updated"] == 0


@pytest.mark.parametrize("through", ["2", "-1", "01", "1.0", "1e2", "9223372036854775808", 1, None])
async def test_bad_or_future_watermarks_do_not_mutate(session_factory, api, through):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        await add(session, operator, ticket, "one")
    auth = headers(operator)
    response = await client.post(f"{BASE}/read-all", headers=auth, json={"through": through})
    assert response.status_code == 422
    assert (await client.get(f"{BASE}/unread-count", headers=auth)).json()["unread_count"] == 1
    assert (await client.post(f"{BASE}/read-all", headers=auth, json={
        "through": "1", "recipient_id": str(uuid.uuid4()),
    })).status_code == 422


async def test_large_sequence_is_string_and_safe_payload(session_factory, api):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        session.add(NotificationRecipientState(recipient_operator_id=operator.id, last_seq=2**53))
    async with session_factory() as session, session.begin():
        for kind in NOTIFICATION_KINDS:
            row = await add(session, operator, ticket, kind, kind=kind, actor_id=operator.id, data={
                "actor_name": " Actor \n Name ", "specialist_name": "s" * 300,
                "previous_operator_name": "Previous", "target_operator_name": "Target",
                "reason": "replaced", "delivery_state": "unknown", "chat": "private",
                "raw_exception": "private", "ad_fields": {"secret": True}, "token": "private",
            })
            assert set(row.data) == {
                "actor_name", "specialist_name", "previous_operator_name", "target_operator_name",
                "reason", "delivery_state",
            }
            assert row.data["actor_name"] == "Actor Name"
            assert len(row.data["specialist_name"]) == 200
    response = (await client.get(BASE, headers=headers(operator))).json()
    assert response["watermark"] == str(2**53 + len(NOTIFICATION_KINDS))
    assert all(isinstance(row["seq"], str) for row in response["items"])


async def test_disabled_missing_and_expired_identity(session_factory, api):
    client, headers, deps, tokens = api
    operator, ticket = await seed(session_factory)
    auth = headers(operator)
    token = auth["Authorization"].removeprefix("Bearer ")
    assert await ws._identity(token, deps) == (True, operator.id)
    async with session_factory() as session, session.begin():
        await add(session, operator, ticket, "existing")
        await session.execute(update(Operator).where(
            Operator.id == operator.id,
        ).values(is_active=False))
    assert await ws._identity(token, deps) == (False, None)
    for method, path, body in (
        ("GET", BASE, None), ("GET", f"{BASE}/unread-count", None),
        ("POST", f"{BASE}/{uuid.uuid4()}/read", None),
        ("DELETE", f"{BASE}/{uuid.uuid4()}", None),
        ("POST", f"{BASE}/clear", {}),
        ("POST", f"{BASE}/read-all", {"through": "1"}),
        ("POST", f"{BASE}/status", {"ids": []}),
    ):
        assert (await client.request(method, path, headers=auth, json=body)).status_code == 403
    async with session_factory() as session, session.begin():
        assert await add(session, operator, ticket, "disabled") is None
        assert await resolve(session, recipient_id=operator.id, source_key="existing") is False
        missing = SimpleNamespace(id=uuid.uuid4())
        assert await add(session, missing, ticket, "missing") is None
        assert await resolve(session, recipient_id=missing.id, source_key="missing") is False
    tokens.clear()
    assert await ws._identity(token, deps) == (False, None)
    assert (await client.get(BASE, headers=auth)).status_code == 401
    assert (await client.get(BASE)).status_code == 401


class FakePubsub:
    def __init__(self):
        self.queue = asyncio.Queue()
        self.subscribe = AsyncMock()
        self.unsubscribe = AsyncMock()
        self.aclose = AsyncMock()

    async def get_message(self, timeout):
        try:
            return await asyncio.wait_for(self.queue.get(), timeout=timeout)
        except TimeoutError:
            return None

    async def publish(self, kind, operator_id=None):
        await self.queue.put({"data": json.dumps({
            "type": kind, "payload": {"operator_id": str(operator_id)},
        })})


class FakeSocket:
    def __init__(self, deps):
        self.app = SimpleNamespace(state=SimpleNamespace(deps=deps))
        self.frames = asyncio.Queue()
        self.closed = asyncio.Event()
        self.accept = AsyncMock()
        self.code = None
        self.client_state = WebSocketState.CONNECTED
        self.application_state = WebSocketState.CONNECTED

    async def send_text(self, text):
        await self.frames.put(json.loads(text))

    async def receive_text(self):
        await self.closed.wait()
        raise WebSocketDisconnect()

    async def close(self, code):
        self.code = code
        self.client_state = WebSocketState.DISCONNECTED
        self.application_state = WebSocketState.DISCONNECTED
        self.closed.set()

    async def next(self):
        return await asyncio.wait_for(self.frames.get(), 3)


@pytest.mark.parametrize("dev", [False, True])
async def test_websocket_filters_all_personal_events_preserves_global(session_factory, api, dev):
    _, headers, deps, _ = api
    operator, _ = await seed(session_factory)
    await state(deps.redis, operator.id, "start")
    other = uuid.uuid4()
    token = get_settings().operator_dev_token if dev else headers(operator)["Authorization"][7:]
    pubsub = FakePubsub()
    deps.redis.pubsub = lambda: pubsub
    socket = FakeSocket(deps)
    task = asyncio.create_task(ws.workspace_ws(socket, token))
    try:
        assert await socket.next() == {"type": "ready"}
        for kind in ws.PERSONAL_EVENTS:
            await pubsub.publish(kind, other)
            await pubsub.publish(kind, None)
            await pubsub.publish(kind, operator.id)
            await pubsub.publish("tickets.changed")
            if not dev:
                assert (await socket.next())["type"] == kind
            assert (await socket.next())["type"] == "tickets.changed"
        await pubsub.publish("message.created")
        assert (await socket.next())["type"] == "message.created"
    finally:
        socket.closed.set()
        await asyncio.wait_for(task, 3)
    pubsub.aclose.assert_awaited_once()


@pytest.mark.parametrize("error", [ConnectionError, RedisConnectionError, RedisError])
async def test_websocket_recovers_after_pubsub_connection_error(
    session_factory, api, monkeypatch, error,
):
    _, headers, deps, _ = api
    operator, _ = await seed(session_factory)
    await state(deps.redis, operator.id, "start")
    token = headers(operator)["Authorization"][7:]
    monkeypatch.setattr(ws, "REDIS_RETRY_DELAYS", (0.0, 0.0, 0.0, 0.0))
    monkeypatch.setattr(ws, "REDIS_RETRY_BUDGET_SECONDS", 5.0)
    pubsubs = []

    class FlakyPubsub(FakePubsub):
        def __init__(self):
            super().__init__()
            self.reads = 0
            pubsubs.append(self)

        async def get_message(self, timeout):
            self.reads += 1
            if self is pubsubs[0] and self.reads == 1:
                raise error("redis blip")
            return await super().get_message(timeout)

    deps.redis.pubsub = FlakyPubsub
    socket = FakeSocket(deps)
    task = asyncio.create_task(ws.workspace_ws(socket, token))
    try:
        assert await socket.next() == {"type": "ready"}
        for _ in range(50):
            if len(pubsubs) >= 2:
                break
            await asyncio.sleep(0.01)
        assert len(pubsubs) >= 2
        other = uuid.uuid4()
        await pubsubs[-1].publish("operator.changed", other)
        await pubsubs[-1].publish("operator.changed", operator.id)
        await pubsubs[-1].publish("tickets.changed")
        own = await socket.next()
        assert own == {"type": "operator.changed", "payload": {"operator_id": str(operator.id)}}
        assert (await socket.next())["type"] == "tickets.changed"
        assert socket.code is None
        pubsubs[0].aclose.assert_awaited()
    finally:
        socket.closed.set()
        await asyncio.wait_for(task, 3)


async def test_websocket_closes_when_pubsub_retries_exceed_budget(
    session_factory, api, monkeypatch,
):
    _, headers, deps, _ = api
    operator, _ = await seed(session_factory)
    await state(deps.redis, operator.id, "start")
    token = headers(operator)["Authorization"][7:]
    monkeypatch.setattr(ws, "REDIS_RETRY_DELAYS", (0.01,))
    monkeypatch.setattr(ws, "REDIS_RETRY_BUDGET_SECONDS", 0.03)

    class DeadPubsub(FakePubsub):
        async def get_message(self, timeout):
            raise RedisConnectionError("redis down")

    deps.redis.pubsub = DeadPubsub
    socket = FakeSocket(deps)
    task = asyncio.create_task(ws.workspace_ws(socket, token))
    try:
        assert await socket.next() == {"type": "ready"}
        await asyncio.wait_for(socket.closed.wait(), 3)
        assert socket.code == ws.WS_CLOSE_GOING_AWAY
    finally:
        socket.closed.set()
        await asyncio.wait_for(task, 3)


@pytest.mark.parametrize("change", ["disabled", "expired", "heartbeat"])
async def test_websocket_rechecks_identity(session_factory, api, monkeypatch, change):
    _, headers, deps, tokens = api
    operator, _ = await seed(session_factory)
    await state(deps.redis, operator.id, "start")
    token = headers(operator)["Authorization"][7:]
    pubsub = FakePubsub()
    deps.redis.pubsub = lambda: pubsub
    if change == "heartbeat":
        monkeypatch.setattr(ws, "KEEPALIVE_SECONDS", 0.05)
    socket = FakeSocket(deps)
    task = asyncio.create_task(ws.workspace_ws(socket, token))
    try:
        assert await socket.next() == {"type": "ready"}
        if change == "disabled":
            async with session_factory() as session, session.begin():
                await session.execute(update(Operator).where(
                    Operator.id == operator.id,
                ).values(is_active=False))
        else:
            tokens.clear()
        if change != "heartbeat":
            await pubsub.publish("operator.changed", operator.id)
            assert (await socket.next())["type"] == "operator.changed"
        await asyncio.wait_for(socket.closed.wait(), 3)
        assert socket.code == 1008
        assert socket.frames.empty()
    finally:
        socket.closed.set()
        await asyncio.wait_for(task, 3)


async def test_websocket_reuses_identity_within_20s_until_operator_changed(
    session_factory, api, monkeypatch,
):
    _, headers, deps, _ = api
    operator, _ = await seed(session_factory)
    await state(deps.redis, operator.id, "start")
    token = headers(operator)["Authorization"][7:]
    pubsub = FakePubsub()
    deps.redis.pubsub = lambda: pubsub
    calls = 0
    resolve = ws._resolve_identity

    async def counted(token, deps):
        nonlocal calls
        calls += 1
        return await resolve(token, deps)

    monkeypatch.setattr(ws, "_resolve_identity", counted)
    socket = FakeSocket(deps)
    task = asyncio.create_task(ws.workspace_ws(socket, token))
    try:
        assert await socket.next() == {"type": "ready"}
        initial_calls = calls
        assert initial_calls == 2
        cached = socket.identity_cache
        assert cached[0] == operator.id and cached[2] is True and "OPERATOR" in cached[1]
        for kind in ("notifications.changed", "specialist.invited", "specialist.left"):
            await pubsub.publish(kind, uuid.uuid4())
            await pubsub.publish(kind, operator.id)
            assert (await socket.next())["type"] == kind
        await pubsub.publish("operator.changed", uuid.uuid4())
        await pubsub.publish("tickets.changed")
        assert (await socket.next())["type"] == "tickets.changed"
        assert calls == initial_calls
        await pubsub.publish("operator.changed", operator.id)
        assert (await socket.next())["type"] == "operator.changed"
        assert calls == initial_calls + 1
        assert socket.code is None
    finally:
        socket.closed.set()
        await asyncio.wait_for(task, 3)


async def test_worker_personal_event_publish_failure_retries(session_factory):
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        row = await add(session, operator, ticket, "one")
    redis = SimpleNamespace(publish=AsyncMock(side_effect=RuntimeError("unavailable")))
    ctx = {"session_factory": session_factory, "redis": redis}
    handler = tasks._outbox_handler(ctx)
    service = OutboxService(handler=handler)
    try:
        async with session_factory() as session:
            assert await service.process_batch(session) == 0
        async with session_factory() as session, session.begin():
            events = list(await session.scalars(select(OutboxEvent)))
            assert sorted(event.event_type for event in events) == [
                "notifications.changed", "operator.alert",
            ]
            for event in events:
                assert event.status == OutboxStatus.NEW
                assert event.attempts == 1 and event.next_attempt_at is not None
                event.next_attempt_at = datetime.now(UTC) - timedelta(seconds=1)
        assert redis.publish.await_count == 2
        redis.publish.reset_mock()
        redis.publish.side_effect = None
        async with session_factory() as session:
            assert await service.process_batch(session) == 2
        assert redis.publish.await_count == 2
        sent = {
            frame["type"]: frame
            for frame in (json.loads(call.args[1]) for call in redis.publish.await_args_list)
        }
        event_ids = {event.event_type: str(event.id) for event in events}
        assert sent == {
            "notifications.changed": {
                "type": "notifications.changed", "payload": {"operator_id": str(operator.id)},
                "event_id": event_ids["notifications.changed"],
            },
            "operator.alert": {
                "type": "operator.alert", "event_id": event_ids["operator.alert"],
                "payload": {
                    "operator_id": str(operator.id), "alert_id": f"notification:{row.id}",
                    "kind": "ticket.assigned", "ticket_id": str(ticket.id),
                    "conversation_id": str(ticket.conversation_id),
                },
            },
        }
    finally:
        await handler.aclose()


async def test_worker_requires_publisher_and_bounds_publish(session_factory):
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        await add(session, operator, ticket, "one")
        events = list(await session.scalars(select(OutboxEvent)))
        assert sorted(event.event_type for event in events) == [
            "notifications.changed", "operator.alert",
        ]
    ctx = {"session_factory": session_factory}
    handler = tasks._outbox_handler(ctx)
    try:
        for event in events:
            with pytest.raises(RuntimeError, match="publisher unavailable"):
                await handler(event)

        async def blocked(*args):
            await asyncio.sleep(10)

        ctx["redis"] = SimpleNamespace(publish=blocked)
        for event in events:
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(handler(event), timeout=2)
    finally:
        await handler.aclose()


async def test_migration_schema_matches_models(session_factory):
    async with session_factory() as session:
        connection = await session.connection()

        def check(conn):
            inspector = inspect(conn)
            for model in (Notification, NotificationRecipientState):
                columns = {col["name"]: col for col in inspector.get_columns(model.__tablename__)}
                assert set(columns) == set(model.__table__.columns.keys())
            indexes = {item["name"] for item in inspector.get_indexes("notifications")}
            assert {"uq_notification_source", "uq_notification_seq",
                    "ix_notification_unread_recipient_seq"} <= indexes
            constraints = {
                item["name"] for item in inspector.get_check_constraints("notifications")
            }
            assert {
                "ck_notification_kind", "ck_notification_seq", "ck_notification_data",
            } <= constraints
        await connection.run_sync(check)


async def test_concurrent_resolve_and_read_preserve_once_only_timestamps(session_factory):
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        row = await add(session, operator, ticket, "problem", kind="delivery.problem")

    async def resolve_once():
        async with session_factory() as session, session.begin():
            return await resolve(session, recipient_id=operator.id, source_key="problem")

    results = await asyncio.wait_for(asyncio.gather(resolve_once(), resolve_once()), 3)
    assert sorted(results) == [False, True]
    async with session_factory() as session:
        stored = await session.get(Notification, row.id)
        resolved_at = stored.resolved_at
        assert resolved_at is not None and stored.read_at is None

    async def read_once():
        async with session_factory() as session, session.begin():
            return await NotificationService().read(
                session, recipient_id=operator.id, notification_id=row.id,
            )

    reads = await asyncio.wait_for(asyncio.gather(read_once(), read_once()), 3)
    assert reads[0] == reads[1]
    async with session_factory() as session:
        stored = await session.get(Notification, row.id)
        assert stored.resolved_at == resolved_at
        assert stored.read_at is not None
        assert await session.scalar(select(func.count()).select_from(OutboxEvent)) == 3


async def test_different_recipient_does_not_wait_for_held_sequence(session_factory):
    operator, ticket = await seed(session_factory)
    other, other_ticket = await seed(session_factory, OperatorRole.ADMIN)
    async with session_factory() as first:
        await add(first, operator, ticket, "held")

        async def independent():
            async with session_factory() as second, second.begin():
                return await add(second, other, other_ticket, "held")

        row = await asyncio.wait_for(independent(), 3)
        assert row.seq == 1
        await first.rollback()
    async with session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(Notification)) == 1


async def test_empty_recipient_and_unidentified_dev_rest(session_factory, api):
    client, headers, _, _ = api
    operator, _ = await seed(session_factory)
    auth = headers(operator)
    assert (await client.get(BASE, headers=auth)).json() == {
        "items": [], "next_cursor": None, "has_more": False, "unread_count": 0, "watermark": "0",
    }
    assert (await client.post(f"{BASE}/read-all", headers=auth, json={"through": "0"})).json() == {
        "through": "0", "updated": 0, "unread_count": 0, "watermark": "0",
    }
    assert (await client.get(BASE, headers={
        "Authorization": f"Bearer {get_settings().operator_dev_token}",
    })).status_code == 401


@pytest.mark.parametrize("change", ["disabled", "missing", "expired"])
async def test_websocket_rejects_inactive_identity_on_connect(session_factory, api, change):
    _, headers, deps, tokens = api
    if change == "missing":
        operator = SimpleNamespace(id=uuid.uuid4())
    else:
        operator, _ = await seed(session_factory)
    await state(deps.redis, operator.id, "start")
    token = headers(operator)["Authorization"][7:]
    if change == "expired":
        tokens.clear()
    elif change == "disabled":
        async with session_factory() as session, session.begin():
            await session.execute(update(Operator).where(
                Operator.id == operator.id,
            ).values(is_active=False))
    socket = FakeSocket(deps)
    await ws.workspace_ws(socket, token)
    assert socket.code == 1008
    socket.accept.assert_not_awaited()
    assert socket.frames.empty()


async def test_ws_auth_timeout_and_dev_without_session_lookup(api, monkeypatch):
    _, _, deps, _ = api
    monkeypatch.setattr(ws, "AUTH_TIMEOUT_SECONDS", 0.02)

    async def stalled(key):
        await asyncio.sleep(10)

    deps.redis.get_string.side_effect = stalled
    assert await asyncio.wait_for(ws._identity("session-token", deps), 1) == (False, None)
    deps.redis.get_string.reset_mock()
    token = get_settings().operator_dev_token
    assert await ws._identity(token, deps) == (True, None)
    deps.redis.get_string.assert_not_awaited()
    for ldap, issuer in ((True, ""), (False, "https://issuer.test")):
        settings = SimpleNamespace(
            ldap_enabled=ldap, keycloak_issuer_url=issuer, operator_dev_token=token,
            auth_session_ttl_seconds=60,
        )
        monkeypatch.setattr(ws, "get_settings", lambda settings=settings: settings)
        assert await ws._identity(token, deps) == (False, None)


async def notification_storage_snapshot(factory):
    async with factory() as session:
        return [
            (await session.execute(select(model.__table__).order_by(order))).all()
            for model, order in (
                (Notification, Notification.id), (OutboxEvent, OutboxEvent.id),
                (NotificationRecipientState, NotificationRecipientState.recipient_operator_id),
            )
        ]


async def test_status_reconciles_older_loaded_ids_without_mutating(session_factory, api):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    auth = headers(operator)
    async with session_factory() as session, session.begin():
        loaded = [await add(session, operator, ticket, f"loaded:{i}") for i in range(150)]
    pinned = (await client.get(BASE, headers=auth)).json()["watermark"]
    assert pinned == "150"
    service = NotificationService()
    async with session_factory() as session, session.begin():
        for index in (0, 80, 149):
            await service.read(session, recipient_id=operator.id, notification_id=loaded[index].id)
        for index in (1, 80, 140):
            assert await resolve(
                session, recipient_id=operator.id, source_key=f"loaded:{index}",
            )
        for index in range(60):
            await add(session, operator, ticket, f"new:{index}")
    newest = (await client.get(BASE, headers=auth)).json()
    assert not {item["id"] for item in newest["items"]} & {str(row.id) for row in loaded}
    before = await notification_storage_snapshot(session_factory)
    body = {"ids": [str(row.id) for row in reversed(loaded)] + [str(loaded[0].id)]}
    response = await client.post(f"{BASE}/status", headers=auth, json=body)
    assert response.status_code == 200
    result = response.json()
    assert set(result) == {"items", "unread_count", "watermark"}
    assert result["watermark"] == "210" and result["unread_count"] == 207
    assert [item["id"] for item in result["items"]] == [str(row.id) for row in reversed(loaded)]
    states = {item["id"]: item for item in result["items"]}
    async with session_factory() as session:
        for index, row in enumerate(loaded):
            item = states[str(row.id)]
            assert set(item) == {"id", "read_at", "resolved_at"}
            assert bool(item["read_at"]) == (index in (0, 80, 149))
            assert bool(item["resolved_at"]) == (index in (1, 80, 140))
            stored = await session.get(Notification, row.id)
            assert item["read_at"] == (stored.read_at.isoformat() if stored.read_at else None)
            assert item["resolved_at"] == (
                stored.resolved_at.isoformat() if stored.resolved_at else None
            )
    repeat = await client.post(f"{BASE}/status", headers=auth, json=body)
    assert repeat.json() == result
    assert await notification_storage_snapshot(session_factory) == before
    read_all = await client.post(f"{BASE}/read-all", headers=auth, json={"through": pinned})
    assert read_all.json()["unread_count"] == 60


@pytest.mark.parametrize("role", list(OperatorRole))
async def test_status_scopes_ids_and_counts_even_for_admin(session_factory, api, role):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory, role)
    other, other_ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        own = await add(session, operator, ticket, "own")
        foreign = [await add(session, other, other_ticket, str(i)) for i in range(3)]
    before = await notification_storage_snapshot(session_factory)
    response = await client.post(f"{BASE}/status", headers=headers(operator), json={
        "ids": [str(foreign[0].id), str(own.id), str(uuid.uuid4()), str(own.id)],
    })
    assert response.status_code == 200
    assert response.json() == {
        "items": [{"id": str(own.id), "read_at": None, "resolved_at": None}],
        "unread_count": 1, "watermark": "1",
    }
    foreign_only = await client.post(f"{BASE}/status", headers=headers(operator), json={
        "ids": [str(row.id) for row in foreign],
    })
    assert foreign_only.json() == {"items": [], "unread_count": 1, "watermark": "1"}
    boundary = await client.post(f"{BASE}/status", headers=headers(operator), json={
        "ids": [str(own.id)] * 200,
    })
    assert boundary.status_code == 200 and boundary.json() == response.json()
    assert await notification_storage_snapshot(session_factory) == before


@pytest.mark.parametrize("body", [
    {}, {"ids": None}, {"ids": "not-a-list"}, {"ids": ["bad"]}, {"ids": [1]},
    {"ids": [None]}, {"ids": [{}]}, {"ids": [str(uuid.uuid4())] * 201},
    {"ids": [], "recipient_id": str(uuid.uuid4())},
])
async def test_status_rejects_bad_or_oversized_body(session_factory, api, body):
    client, headers, _, _ = api
    operator, _ = await seed(session_factory)
    before = await notification_storage_snapshot(session_factory)
    response = await client.post(f"{BASE}/status", headers=headers(operator), json=body)
    assert response.status_code == 422
    assert await notification_storage_snapshot(session_factory) == before


async def test_status_empty_recipient_is_read_only_and_requires_auth(session_factory, api):
    client, headers, _, tokens = api
    operator, _ = await seed(session_factory)
    before = await notification_storage_snapshot(session_factory)
    auth = headers(operator)
    for ids in ([], [str(uuid.uuid4())]):
        response = await client.post(f"{BASE}/status", headers=auth, json={"ids": ids})
        assert response.status_code == 200
        assert response.json() == {"items": [], "unread_count": 0, "watermark": "0"}
    assert await notification_storage_snapshot(session_factory) == before
    tokens.clear()
    assert (await client.post(f"{BASE}/status", headers=auth, json={"ids": []})).status_code == 401
    assert (await client.post(f"{BASE}/status", json={"ids": []})).status_code == 401


async def test_status_waits_for_recipient_commit_and_returns_consistent_batch(session_factory, api):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        row = await add(session, operator, ticket, "one")
    started = asyncio.Event()

    async def request_status():
        started.set()
        return await client.post(f"{BASE}/status", headers=headers(operator), json={
            "ids": [str(row.id)],
        })

    async with session_factory() as writer:
        await NotificationService().read(writer, recipient_id=operator.id, notification_id=row.id)
        await resolve(writer, recipient_id=operator.id, source_key="one")
        await add(writer, operator, ticket, "two")
        task = asyncio.create_task(request_status())
        await started.wait()
        await asyncio.sleep(0.05)
        assert not task.done()
        await writer.commit()
        response = await asyncio.wait_for(task, 3)
    assert response.status_code == 200
    result = response.json()
    assert result["watermark"] == "2" and result["unread_count"] == 1
    assert result["items"][0]["read_at"] and result["items"][0]["resolved_at"]
