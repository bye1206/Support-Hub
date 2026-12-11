import asyncio
import json
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, update

from app.api import ws
from app.models import (
    AuditLog,
    Operator,
    OperatorPresenceLog,
    OperatorRole,
    OutboxEvent,
    PresenceStatus,
)
from app.services.operator_presence_guard import state
from app.services.outbox import OutboxService
from app.worker import tasks
from tests.test_notifications import FakePubsub, FakeSocket
from tests.test_notifications import api as api
from tests.test_notifications import seed as seed_operator
from tests.test_operator_api import api_deps as api_deps
from tests.test_operator_api import client as client
from tests.test_operator_api import headers
from tests.test_operator_api import operator_env as operator_env


def _operator_id(client: TestClient, email: str) -> str:
    response = client.get("/api/v1/operator/me", headers=headers(email=email))
    assert response.status_code == 200
    return str(response.json()["operator_id"])


async def _set_role(session_factory, operator_id: str, role: OperatorRole) -> None:
    async with session_factory() as session, session.begin():
        await session.execute(
            update(Operator).where(Operator.id == uuid.UUID(operator_id)).values(role=role)
        )


async def _events(session_factory, operator_id: str) -> list[OutboxEvent]:
    async with session_factory() as session:
        return list((await session.scalars(
            select(OutboxEvent)
            .where(
                OutboxEvent.event_type == "operator.changed",
                OutboxEvent.aggregate_id == uuid.UUID(operator_id),
            )
            .order_by(OutboxEvent.created_at)
        )).all())


@pytest.mark.anyio
async def test_admin_sets_operator_status_with_audit_and_event(
    client: TestClient, session_factory
) -> None:
    admin_id = _operator_id(client, "op1@corp.test")
    target = _operator_id(client, "op2@corp.test")
    supervisor = _operator_id(client, "op3@corp.test")
    await _set_role(session_factory, admin_id, OperatorRole.ADMIN)
    await _set_role(session_factory, supervisor, OperatorRole.SUPERVISOR)
    path = f"/api/v1/admin/operators/{target}/status"

    for email in ("op2@corp.test", "op3@corp.test"):
        denied = client.put(path, json={"status": "LUNCH"}, headers=headers(email=email))
        assert denied.status_code == 403
    assert client.put(path, json={"status": "AWAY"}, headers=headers()).status_code == 422
    missing = client.put(
        f"/api/v1/admin/operators/{uuid.uuid4()}/status",
        json={"status": "LUNCH"}, headers=headers(),
    )
    assert missing.status_code == 404
    assert await _events(session_factory, target) == []

    response = client.put(path, json={"status": "LUNCH"}, headers=headers())
    assert response.status_code == 200
    body = response.json()
    assert body["operator_id"] == target and body["presence_status"] == "LUNCH"
    assert client.put(path, json={"status": "LUNCH"}, headers=headers()).status_code == 200

    async with session_factory() as session:
        operator = await session.get(Operator, uuid.UUID(target))
        assert operator is not None and operator.presence_status == PresenceStatus.LUNCH
        audit = (await session.scalars(select(AuditLog).where(
            AuditLog.action == "operator.presence_changed",
            AuditLog.entity_id == uuid.UUID(target),
        ))).one()
        assert audit.actor_id == uuid.UUID(admin_id)
        assert audit.details == {"from": "ACTIVE", "to": "LUNCH", "by_admin": True}
        assert await session.scalar(select(OperatorPresenceLog.id).where(
            OperatorPresenceLog.operator_id == uuid.UUID(target),
            OperatorPresenceLog.status == "ACTIVE",
        )) is not None
    events = await _events(session_factory, target)
    assert len(events) == 1
    assert events[0].payload == {"operator_id": target, "reason": "presence"}

    team = client.get("/api/v1/operator/team", headers=headers()).json()["team"]
    assert next(m for m in team if m["operator_id"] == target)["presence_status"] == "LUNCH"


@pytest.mark.anyio
async def test_role_limit_and_deactivation_publish_targeted_events(
    client: TestClient, session_factory
) -> None:
    admin_id = _operator_id(client, "op1@corp.test")
    target = _operator_id(client, "op2@corp.test")
    await _set_role(session_factory, admin_id, OperatorRole.ADMIN)
    base = f"/api/v1/admin/operators/{target}"

    assert client.patch(
        f"{base}/role", json={"role": "SUPERVISOR"}, headers=headers()
    ).status_code == 200
    assert client.patch(
        f"{base}/limit", json={"max_active_tickets": 7}, headers=headers()
    ).status_code == 200
    assert client.post(f"{base}/deactivate", json={}, headers=headers()).status_code == 200
    reasons = [event.payload["reason"] for event in await _events(session_factory, target)]
    assert reasons == ["role", "limit", "deactivated"]
    assert all(
        event.payload["operator_id"] == target
        for event in await _events(session_factory, target)
    )
    assert await _events(session_factory, admin_id) == []

    rejected = client.put(f"{base}/status", json={"status": "ACTIVE"}, headers=headers())
    assert rejected.status_code == 409
    assert client.get(
        "/api/v1/operator/me", headers=headers(email="op2@corp.test")
    ).status_code == 403


@pytest.mark.anyio
async def test_operator_changed_reaches_only_target_and_closes_deactivated(
    session_factory, api
) -> None:
    _, auth_headers, deps, _ = api
    operator, _ = await seed_operator(session_factory)
    await state(deps.redis, operator.id, "start")
    token = auth_headers(operator)["Authorization"][7:]
    pubsub = FakePubsub()
    deps.redis.pubsub = lambda: pubsub
    socket = FakeSocket(deps)
    task = asyncio.create_task(ws.workspace_ws(socket, token))
    try:
        assert await socket.next() == {"type": "ready"}
        await pubsub.publish("operator.changed", uuid.uuid4())
        await pubsub.publish("operator.changed", operator.id)
        frame = await socket.next()
        assert frame == {
            "type": "operator.changed", "payload": {"operator_id": str(operator.id)},
        }
        async with session_factory() as session, session.begin():
            await session.execute(
                update(Operator).where(Operator.id == operator.id).values(is_active=False)
            )
        await pubsub.publish("operator.changed", operator.id)
        assert (await socket.next())["type"] == "operator.changed"
        await asyncio.wait_for(socket.closed.wait(), 3)
        assert socket.code == 1008
    finally:
        socket.closed.set()
        await asyncio.wait_for(task, 3)


@pytest.mark.anyio
async def test_worker_publishes_operator_changed(session_factory) -> None:
    operator, _ = await seed_operator(session_factory)
    async with session_factory() as session, session.begin():
        await OutboxService().register(
            session, event_type="operator.changed", aggregate_type="operator",
            aggregate_id=operator.id, idempotency_key=f"operator.changed:test:{operator.id}",
            payload={"operator_id": str(operator.id), "reason": "role"},
        )
    redis = SimpleNamespace(publish=AsyncMock())
    handler = tasks._outbox_handler({"session_factory": session_factory, "redis": redis})
    try:
        async with session_factory() as session:
            assert await OutboxService(handler=handler).process_batch(session) == 1
        sent = json.loads(redis.publish.call_args.args[1])
        assert sent["type"] == "operator.changed"
        assert sent["payload"] == {"operator_id": str(operator.id), "reason": "role"}
    finally:
        await handler.aclose()
