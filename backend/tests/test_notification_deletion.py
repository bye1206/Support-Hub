import uuid

import pytest
from sqlalchemy import func, select, update

from app.models import Notification, NotificationRecipientState, Operator, OperatorRole, OutboxEvent
from tests.test_notifications import BASE, add, seed
from tests.test_notifications import api as api

pytestmark = pytest.mark.anyio


async def snapshot(factory, operator_id):
    async with factory() as session:
        state = await session.get(NotificationRecipientState, operator_id)
        rows = list(await session.scalars(select(Notification).where(
            Notification.recipient_operator_id == operator_id,
        )))
        return state.last_seq if state else 0, rows


@pytest.mark.parametrize("role", [OperatorRole.OPERATOR, OperatorRole.ADMIN])
async def test_delete_is_own_only_and_decrements_unread(session_factory, api, role):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory, role)
    other, other_ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        own = await add(session, operator, ticket, "own")
        kept = await add(session, operator, ticket, "kept")
        foreign = await add(session, other, other_ticket, "foreign")
    auth, other_auth = headers(operator), headers(other)
    assert (await client.get(f"{BASE}/unread-count", headers=auth)).json() == {
        "unread_count": 2, "watermark": "2",
    }
    for notification_id in (foreign.id, uuid.uuid4()):
        assert (await client.delete(f"{BASE}/{notification_id}", headers=auth)).status_code == 404
    deleted = await client.delete(f"{BASE}/{own.id}", headers=auth)
    assert deleted.status_code == 200
    assert deleted.json() == {
        "id": str(own.id), "deleted": True, "was_unread": True,
        "unread_count": 1, "watermark": "2",
    }
    assert (await client.delete(f"{BASE}/{own.id}", headers=auth)).status_code == 404
    assert (await client.delete(f"{BASE}/{own.id}", headers=other_auth)).status_code == 404
    assert (await client.get(f"{BASE}/unread-count", headers=auth)).json() == {
        "unread_count": 1, "watermark": "2",
    }
    assert (await client.get(f"{BASE}/unread-count", headers=other_auth)).json() == {
        "unread_count": 1, "watermark": "1",
    }
    page = (await client.get(BASE, headers=auth)).json()
    assert [item["id"] for item in page["items"]] == [str(kept.id)]
    seq, rows = await snapshot(session_factory, operator.id)
    assert seq == 2 and [row.id for row in rows] == [kept.id]
    async with session_factory() as session:
        assert await session.get(Notification, foreign.id) is not None
        assert await session.get(NotificationRecipientState, other.id)
        event = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.idempotency_key == f"notifications:deleted:{own.id}",
        ))).one()
        assert event.event_type == "notifications.changed"
        assert event.payload == {"operator_id": str(operator.id)}
        assert await session.scalar(select(func.count()).select_from(Notification).where(
            Notification.recipient_operator_id == other.id,
        )) == 1


async def test_delete_read_does_not_change_unread_count(session_factory, api):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        read = await add(session, operator, ticket, "read")
        await add(session, operator, ticket, "unread")
    auth = headers(operator)
    assert (await client.post(f"{BASE}/{read.id}/read", headers=auth)).status_code == 200
    before = (await client.get(f"{BASE}/unread-count", headers=auth)).json()
    assert before == {"unread_count": 1, "watermark": "2"}
    deleted = await client.delete(f"{BASE}/{read.id}", headers=auth)
    assert deleted.status_code == 200
    assert deleted.json()["was_unread"] is False
    assert deleted.json()["unread_count"] == 1 and deleted.json()["watermark"] == "2"
    assert (await client.get(f"{BASE}/unread-count", headers=auth)).json() == before
    seq, rows = await snapshot(session_factory, operator.id)
    assert seq == 2 and len(rows) == 1 and rows[0].read_at is None


@pytest.mark.parametrize("body", [None, {}])
async def test_clear_removes_only_own_read_rows(session_factory, api, body):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    other, other_ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        own_read = await add(session, operator, ticket, "read")
        own_unread = await add(session, operator, ticket, "unread")
        foreign_read = await add(session, other, other_ticket, "foreign-read")
        foreign_unread = await add(session, other, other_ticket, "foreign-unread")
    auth, other_auth = headers(operator), headers(other)
    assert (await client.post(f"{BASE}/{own_read.id}/read", headers=auth)).status_code == 200
    foreign_read_response = await client.post(
        f"{BASE}/{foreign_read.id}/read", headers=other_auth,
    )
    assert foreign_read_response.status_code == 200
    before = (await client.get(f"{BASE}/unread-count", headers=auth)).json()
    kwargs = {} if body is None else {"json": body}
    cleared = await client.post(f"{BASE}/clear", headers=auth, **kwargs)
    assert cleared.status_code == 200
    assert cleared.json() == {"deleted": 1, "unread_count": 1, "watermark": "2"}
    assert (await client.get(f"{BASE}/unread-count", headers=auth)).json() == before
    repeat = await client.post(f"{BASE}/clear", headers=auth, json={})
    assert repeat.json()["deleted"] == 0 and repeat.json()["unread_count"] == 1
    assert repeat.json()["watermark"] == "2"
    page = (await client.get(BASE, headers=auth)).json()
    assert [item["id"] for item in page["items"]] == [str(own_unread.id)]
    seq, rows = await snapshot(session_factory, operator.id)
    assert seq == 2 and [row.id for row in rows] == [own_unread.id]
    async with session_factory() as session:
        assert await session.get(Notification, foreign_read.id) is not None
        assert await session.get(Notification, foreign_unread.id) is not None
        assert (await session.get(NotificationRecipientState, other.id)).last_seq == 2
        changed = list(await session.scalars(select(OutboxEvent).where(
            OutboxEvent.event_type == "notifications.changed",
            OutboxEvent.aggregate_id == operator.id,
            OutboxEvent.idempotency_key.like("notifications:cleared:%"),
        )))
        assert len(changed) == 1
        assert changed[0].payload == {"operator_id": str(operator.id)}


async def test_clear_of_unread_only_does_not_publish(session_factory, api):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        await add(session, operator, ticket, "unread")
    auth = headers(operator)
    async with session_factory() as session:
        before = await session.scalar(select(func.count()).select_from(OutboxEvent))
    cleared = await client.post(f"{BASE}/clear", headers=auth)
    assert cleared.json() == {"deleted": 0, "unread_count": 1, "watermark": "1"}
    async with session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(OutboxEvent)) == before
        assert await session.scalar(select(func.count()).select_from(Notification)) == 1


async def test_delete_keeps_watermark_for_the_next_notification(session_factory, api):
    client, headers, _, _ = api
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        row = await add(session, operator, ticket, "one")
    auth = headers(operator)
    assert (await client.delete(f"{BASE}/{row.id}", headers=auth)).status_code == 200
    async with session_factory() as session, session.begin():
        nxt = await add(session, operator, ticket, "two")
        assert nxt.seq == 2
    assert (await client.get(f"{BASE}/unread-count", headers=auth)).json() == {
        "unread_count": 1, "watermark": "2",
    }


async def test_deletion_requires_active_authenticated_operator(session_factory, api):
    client, headers, _, tokens = api
    operator, ticket = await seed(session_factory)
    async with session_factory() as session, session.begin():
        row = await add(session, operator, ticket, "one")
        await session.execute(update(Operator).where(
            Operator.id == operator.id,
        ).values(is_active=False))
    auth = headers(operator)
    assert (await client.delete(f"{BASE}/{row.id}", headers=auth)).status_code == 403
    assert (await client.post(f"{BASE}/clear", headers=auth)).status_code == 403
    tokens.clear()
    assert (await client.delete(f"{BASE}/{row.id}", headers=auth)).status_code == 401
    assert (await client.post(f"{BASE}/clear", headers=auth)).status_code == 401
    assert (await client.delete(f"{BASE}/{row.id}")).status_code == 401
    seq, rows = await snapshot(session_factory, operator.id)
    assert seq == 1 and len(rows) == 1
