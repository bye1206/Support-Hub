"""Integration tests of the Operator API + WebSocket (stage 7, pass 1).

Auth is the DEV mode (P-22 PROPOSED): shared bearer token + email header,
auto-provisioned operator profile. Keycloak (Q-09) arrives in pass 2.

Covered: 401 (no/wrong token, missing identity), 403 (deactivated), queue
list + filters, ticket card with full history, reply -> PENDING_USER,
resolve, close, manual assignment, handoff acceptance, WS event delivery.
"""

import asyncio
import json
import threading
import uuid
from datetime import datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker
from sqlalchemy.orm import Session

from app.auth.operators import require_operator
from app.config import get_settings
from app.infra.container import Dependencies
from app.infra.db import DatabaseClient
from app.infra.redis_client import EVENTS_CHANNEL, RedisClient
from app.integrations.tag.dispatch import RoutingOutboxHandler
from app.main import create_app
from app.models import (
    AiHandoff,
    AuditLog,
    Conversation,
    DialogMode,
    KbFolder,
    Operator,
    OperatorRole,
    OutboxEvent,
    OutboxStatus,
    Ticket,
    TicketCategory,
)
from app.services.outbox import LoggingOutboxHandler, OutboxService
from tests.conftest import TEST_DB_URL
from tests.fakes import FakeProbe
from tests.test_ai_runs import _seed_user_message

TOKEN = "test-operator-token"


@pytest.fixture
def operator_env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("OPERATOR_DEV_TOKEN", TOKEN)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def api_deps():
    db = DatabaseClient(TEST_DB_URL)
    deps = Dependencies(db=db, redis=FakeProbe())  # type: ignore[arg-type]
    yield deps
    asyncio.run(db.close())


@pytest.fixture
def client(operator_env, api_deps) -> TestClient:
    # One portal/loop for all requests: asyncpg connections are loop-bound.
    with TestClient(create_app(deps=api_deps)) as test_client:
        yield test_client


@pytest.fixture
def seed(session_factory):
    """Seed a user message through the real ingress flow."""

    async def _seed(text: str = "Не работает VPN") -> tuple[uuid.UUID, uuid.UUID]:
        return await _seed_user_message(session_factory, text=text)

    return _seed


def headers(token: str = TOKEN, email: str = "op1@corp.test") -> dict[str, str]:
    # HTTP headers are latin-1/ascii: non-ascii names go percent-free latin.
    return {
        "Authorization": f"Bearer {token}",
        "X-Operator-Email": email,
        "X-Operator-Name": "Operator One",
    }


def _first_ticket_id(client: TestClient) -> str:
    listed = client.get("/api/v1/operator/tickets", headers=headers())
    assert listed.status_code == 200
    tickets = listed.json()["tickets"]
    assert len(tickets) >= 1
    return tickets[0]["ticket_id"]


def test_missing_token_is_unauthorized(client: TestClient) -> None:
    response = client.get("/api/v1/operator/tickets")
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "OPERATOR_UNAUTHORIZED"


@pytest.mark.anyio
async def test_admin_routes_enforce_confirmed_roles(
    client: TestClient, session_factory
) -> None:
    denied = client.get("/api/v1/admin/overview", headers=headers())
    assert denied.status_code == 403

    # The test operator was auto-provisioned as OPERATOR. Promote it directly
    # here to isolate the route authorization contract from the UI workflow.
    async with session_factory() as session:
        operator = (
            await session.scalars(
                select(Operator).where(Operator.email == "op1@corp.test")
            )
        ).first()
        assert operator is not None
        operator.role = OperatorRole.SUPERVISOR
        await session.commit()

    overview = client.get("/api/v1/admin/overview", headers=headers())
    assert overview.status_code == 200
    assert "tickets" in overview.json()
    assert client.get("/api/v1/admin/operators", headers=headers()).status_code == 403
    assert client.get("/api/v1/admin/audit", headers=headers()).status_code == 200
    parent = client.post(
        "/api/v1/admin/categories", headers=headers(), json={"name": "Доступы"}
    )
    assert parent.status_code == 201
    child = client.post(
        "/api/v1/admin/categories",
        headers=headers(),
        json={"name": "VPN", "parent_id": parent.json()["category_id"]},
    )
    assert child.status_code == 201
    cycle = client.put(
        f"/api/v1/admin/categories/{parent.json()['category_id']}",
        headers=headers(),
        json={"name": "Доступы", "parent_id": child.json()["category_id"]},
    )
    assert cycle.status_code == 409
    assert client.post(
        f"/api/v1/admin/categories/{child.json()['category_id']}/deactivate",
        headers=headers(),
    ).status_code == 200
    assert all(
        row["category_id"] != child.json()["category_id"]
        for row in client.get("/api/v1/operator/categories", headers=headers()).json()["categories"]
    )


@pytest.mark.anyio
async def test_admin_sets_operator_limit(
    client: TestClient, session_factory
) -> None:
    assert client.get("/api/v1/operator/me", headers=headers()).status_code == 200
    target = client.get(
        "/api/v1/operator/me", headers=headers(email="op2@corp.test")
    ).json()["operator_id"]

    async with session_factory() as session:
        operator = (
            await session.scalars(
                select(Operator).where(Operator.email == "op1@corp.test")
            )
        ).first()
        assert operator is not None
        operator.role = OperatorRole.ADMIN
        await session.commit()

    denied = client.patch(
        f"/api/v1/admin/operators/{target}/limit",
        json={"max_active_tickets": 3},
        headers=headers(email="op2@corp.test"),
    )
    assert denied.status_code == 403

    updated = client.patch(
        f"/api/v1/admin/operators/{target}/limit",
        json={"max_active_tickets": 3},
        headers=headers(),
    )
    assert updated.status_code == 200
    assert updated.json()["max_active_tickets"] == 3

    listing = client.get("/api/v1/admin/operators", headers=headers())
    row = next(
        row
        for row in listing.json()["operators"]
        if row["operator_id"] == target
    )
    assert row["max_active_tickets"] == 3


@pytest.mark.anyio
async def test_admin_deactivation_disables_unassigned_operator(
    client: TestClient, session_factory
) -> None:
    assert client.get("/api/v1/operator/me", headers=headers()).status_code == 200
    target = client.get(
        "/api/v1/operator/me", headers=headers(email="op2@corp.test")
    ).json()["operator_id"]

    async with session_factory() as session:
        operator = (
            await session.scalars(
                select(Operator).where(Operator.email == "op1@corp.test")
            )
        ).first()
        assert operator is not None
        operator.role = OperatorRole.ADMIN
        await session.commit()
        admin_id = str(operator.id)

    response = client.post(
        f"/api/v1/admin/operators/{target}/deactivate",
        headers=headers(),
        json={},
    )
    assert response.status_code == 200
    assert response.json()["is_active"] is False
    assert admin_id != target  # Distinct staff identities were provisioned.
    assert client.get(
        "/api/v1/operator/me", headers=headers(email="op2@corp.test")
    ).status_code == 403


@pytest.mark.anyio
async def test_deactivation_requires_and_records_ticket_reassignment(
    client: TestClient, session_factory, seed
) -> None:
    await seed()
    ticket_id = uuid.UUID(_first_ticket_id(client))
    admin_id = uuid.UUID(
        client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"]
    )
    target_id = uuid.UUID(
        client.get(
            "/api/v1/operator/me", headers=headers(email="op2@corp.test")
        ).json()["operator_id"]
    )
    replacement_id = uuid.UUID(
        client.get(
            "/api/v1/operator/me", headers=headers(email="op3@corp.test")
        ).json()["operator_id"]
    )

    async with session_factory() as session:
        admin = await session.get(Operator, admin_id)
        ticket = await session.get(Ticket, ticket_id)
        assert admin is not None and ticket is not None
        admin.role = OperatorRole.ADMIN
        ticket.assignee_id = target_id
        await session.commit()

    missing_replacement = client.post(
        f"/api/v1/admin/operators/{target_id}/deactivate", headers=headers(), json={}
    )
    assert missing_replacement.status_code == 409

    result = client.post(
        f"/api/v1/admin/operators/{target_id}/deactivate",
        headers=headers(),
        json={"reassign_to": str(replacement_id)},
    )
    assert result.status_code == 200
    async with session_factory() as session:
        ticket = await session.get(Ticket, ticket_id)
        assert ticket is not None and ticket.assignee_id == replacement_id
        assert await session.scalar(
            select(AuditLog.id).where(
                AuditLog.action == "ticket.reassigned",
                AuditLog.entity_id == ticket_id,
            )
        ) is not None


def test_wrong_token_is_unauthorized(client: TestClient) -> None:
    response = client.get("/api/v1/operator/tickets", headers=headers(token="nope"))
    assert response.status_code == 401


def test_missing_email_header_is_unauthorized(client: TestClient) -> None:
    response = client.get(
        "/api/v1/operator/tickets", headers={"Authorization": f"Bearer {TOKEN}"}
    )
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "OPERATOR_IDENTITY_MISSING"


@pytest.mark.anyio
async def test_deactivated_operator_is_forbidden(
    client: TestClient, session_factory
) -> None:
    # First request provisions the profile; deactivate it in DB afterwards.
    ok = client.get("/api/v1/operator/tickets", headers=headers())
    assert ok.status_code == 200

    async with session_factory() as session:
        operator = (
            await session.scalars(
                select(Operator).where(Operator.email == "op1@corp.test")
            )
        ).first()
        assert operator is not None
        operator.is_active = False
        await session.commit()

    blocked = client.get("/api/v1/operator/tickets", headers=headers())
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "OPERATOR_DEACTIVATED"


@pytest.mark.anyio
async def test_queue_lists_tickets_and_filters_by_status(client: TestClient, seed) -> None:
    await seed()
    listed = client.get("/api/v1/operator/tickets", headers=headers())
    assert listed.status_code == 200
    tickets = listed.json()["tickets"]
    assert len(tickets) == 1
    assert tickets[0]["status"] == "AI_PROCESSING"  # D-039 ingress effect

    open_only = client.get(
        "/api/v1/operator/tickets", params={"status": "OPEN"}, headers=headers()
    )
    assert open_only.status_code == 200
    assert open_only.json()["tickets"] == []


@pytest.mark.anyio
async def test_ticket_card_contains_full_history(client: TestClient, seed) -> None:
    _, conversation_id = await seed()
    ticket_id = _first_ticket_id(client)

    replied = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        json={"text": "Передаём специалисту"},
        headers=headers(),
    )
    assert replied.status_code == 200
    assert replied.json()["status"] == "PENDING_USER"

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.status_code == 200
    body = card.json()
    assert body["conversation_id"] == str(conversation_id)
    authors = [m["author_type"] for m in body["messages"]]
    # hello, greeting note, question, operator reply.
    assert authors == ["USER", "SYSTEM", "USER", "OPERATOR"]
    assert body["messages"][-1]["text"] == "Передаём специалисту"


@pytest.mark.anyio
async def test_resolve_then_close_ticket(client: TestClient, seed) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)

    resolved = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/resolve", headers=headers()
    )
    assert resolved.status_code == 200
    assert resolved.json()["status"] == "RESOLVED"

    closed = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/close", headers=headers()
    )
    assert closed.status_code == 200
    assert closed.json()["status"] == "CLOSED"


@pytest.mark.anyio
async def test_assign_and_unassign_ticket(client: TestClient, seed, session_factory) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)

    async with session_factory() as session:
        operator = (await session.scalars(select(Operator))).one()
        operator_id = operator.id

    assigned = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/assign",
        json={"assignee_id": str(operator_id)},
        headers=headers(),
    )
    assert assigned.status_code == 200
    assert assigned.json()["assignee_id"] == str(operator_id)

    mine = client.get(
        "/api/v1/operator/tickets", params={"assignee": "me"}, headers=headers()
    )
    assert [t["ticket_id"] for t in mine.json()["tickets"]] == [ticket_id]

    unassigned = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/assign",
        json={"assignee_id": None},
        headers=headers(),
    )
    assert unassigned.status_code == 200
    assert unassigned.json()["assignee_id"] is None


@pytest.mark.anyio
async def test_accept_handoff_then_second_attempt_conflicts(
    client: TestClient, seed, session_factory
) -> None:
    """AI operator-trigger puts the dialog into HUMAN_PENDING; the operator
    claims it (D-014). Second accept -> 409."""
    from app.services.ai_runs import AiRunService
    from tests.test_ai_runs import FakeGateway

    message_id, conversation_id = await seed()
    operator_code = get_settings().ai_trigger_operator_code
    service = AiRunService(gateway=FakeGateway(operator_code))
    await service.ensure_run_for_message(session_factory, message_id)
    await service.process_pending(session_factory)

    accepted = client.post(
        f"/api/v1/operator/conversations/{conversation_id}/handoff/accept",
        headers=headers(),
    )
    assert accepted.status_code == 200
    assert accepted.json()["mode"] == "HUMAN_ACTIVE"

    async with session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        assert conversation is not None
        assert conversation.mode == DialogMode.HUMAN_ACTIVE
        handoff = (await session.scalars(select(AiHandoff))).one()
        assert handoff.is_accepted is True

    again = client.post(
        f"/api/v1/operator/conversations/{conversation_id}/handoff/accept",
        headers=headers(),
    )
    assert again.status_code == 409


@pytest.mark.anyio
async def test_unknown_ticket_is_404(client: TestClient) -> None:
    response = client.get(f"/api/v1/operator/tickets/{uuid.uuid4()}", headers=headers())
    assert response.status_code == 404


@pytest.mark.anyio
async def test_create_and_list_note(client: TestClient, seed, session_factory) -> None:
    _, conversation_id = await seed()
    _first_ticket_id(client)  # authenticated call auto-provisions the profile

    async with session_factory() as session:
        operator = (await session.scalars(select(Operator))).one()
        operator_id = operator.id

    created = client.post(
        f"/api/v1/operator/conversations/{conversation_id}/notes",
        json={"body": "Проверить у отдела сети"},
        headers=headers(),
    )
    assert created.status_code == 201
    assert created.json()["body"] == "Проверить у отдела сети"
    assert created.json()["author_id"] == str(operator_id)

    listed = client.get(
        f"/api/v1/operator/conversations/{conversation_id}/notes", headers=headers()
    )
    assert listed.status_code == 200
    notes = listed.json()["notes"]
    assert len(notes) == 1
    assert notes[0]["note_id"] == created.json()["note_id"]


@pytest.mark.anyio
async def test_note_is_not_a_message_and_keeps_status(
    client: TestClient, seed, session_factory
) -> None:
    """D-025: a note never reaches the public history and changes no status."""
    _, conversation_id = await seed()
    ticket_id = _first_ticket_id(client)

    created = client.post(
        f"/api/v1/operator/conversations/{conversation_id}/notes",
        json={"body": "Секретная служебная заметка"},
        headers=headers(),
    )
    assert created.status_code == 201

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.status_code == 200
    body = card.json()
    texts = [m["text"] for m in body["messages"]]
    assert "Секретная служебная заметка" not in texts
    # hello, greeting note, question — the note itself is not here (D-025).
    assert [m["author_type"] for m in body["messages"]] == ["USER", "SYSTEM", "USER"]
    assert body["status"] == "AI_PROCESSING"  # a note must not move the status


@pytest.mark.anyio
async def test_note_unknown_conversation_is_404(client: TestClient) -> None:
    response = client.post(
        f"/api/v1/operator/conversations/{uuid.uuid4()}/notes",
        json={"body": "Текст"},
        headers=headers(),
    )
    assert response.status_code == 404


@pytest.mark.anyio
async def test_set_category_and_filter_queue(
    client: TestClient, seed, session_factory
) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)

    async with session_factory() as session:
        category = TicketCategory(name="Техническая поддержка")
        session.add(category)
        await session.commit()
        category_id = category.id

    set_category = client.patch(
        f"/api/v1/operator/tickets/{ticket_id}/category",
        json={"category_id": str(category_id)},
        headers=headers(),
    )
    assert set_category.status_code == 200
    assert set_category.json()["category_id"] == str(category_id)

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.json()["category_id"] == str(category_id)

    filtered = client.get(
        "/api/v1/operator/tickets",
        params={"category": str(category_id)},
        headers=headers(),
    )
    assert [t["ticket_id"] for t in filtered.json()["tickets"]] == [ticket_id]

    cleared = client.patch(
        f"/api/v1/operator/tickets/{ticket_id}/category",
        json={"category_id": None},
        headers=headers(),
    )
    assert cleared.status_code == 200
    assert cleared.json()["category_id"] is None


@pytest.mark.anyio
async def test_set_unknown_category_is_404(client: TestClient, seed) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)
    response = client.patch(
        f"/api/v1/operator/tickets/{ticket_id}/category",
        json={"category_id": str(uuid.uuid4())},
        headers=headers(),
    )
    assert response.status_code == 404


@pytest.mark.anyio
async def test_set_priority_and_validate(client: TestClient, seed) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)

    changed = client.patch(
        f"/api/v1/operator/tickets/{ticket_id}/priority",
        json={"priority": "URGENT"},
        headers=headers(),
    )
    assert changed.status_code == 200
    assert changed.json()["priority"] == "URGENT"

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.json()["priority"] == "URGENT"

    bad = client.patch(
        f"/api/v1/operator/tickets/{ticket_id}/priority",
        json={"priority": "CRITICAL"},
        headers=headers(),
    )
    assert bad.status_code == 422


@pytest.mark.anyio
async def test_add_tag_is_case_insensitive_and_idempotent(
    client: TestClient, seed
) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)

    first = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/tags",
        json={"name": "VPN"},
        headers=headers(),
    )
    assert first.status_code == 200
    assert first.json()["name"] == "VPN"

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.json()["tags"] == ["VPN"]

    # Same tag with another case: the same row, the link is not duplicated.
    second = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/tags",
        json={"name": "vpn"},
        headers=headers(),
    )
    assert second.status_code == 200
    assert second.json()["tag_id"] == first.json()["tag_id"]

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.json()["tags"] == ["VPN"]


@pytest.mark.anyio
async def test_remove_tag(client: TestClient, seed) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)
    tag_id = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/tags",
        json={"name": "Срочный"},
        headers=headers(),
    ).json()["tag_id"]

    removed = client.delete(
        f"/api/v1/operator/tickets/{ticket_id}/tags/{tag_id}", headers=headers()
    )
    assert removed.status_code == 204

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.json()["tags"] == []

    # Removing the same tag twice -> 409 (no link left).
    again = client.delete(
        f"/api/v1/operator/tickets/{ticket_id}/tags/{tag_id}", headers=headers()
    )
    assert again.status_code == 409


@pytest.mark.anyio
async def test_queue_filter_by_tag(client: TestClient, seed) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)
    added = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/tags",
        json={"name": "VPN"},
        headers=headers(),
    )
    assert added.status_code == 200

    by_tag = client.get(
        "/api/v1/operator/tickets", params={"tag": "vpn"}, headers=headers()
    )
    assert [t["ticket_id"] for t in by_tag.json()["tickets"]] == [ticket_id]
    assert by_tag.json()["tickets"][0]["tags"] == ["VPN"]

    other = client.get(
        "/api/v1/operator/tickets", params={"tag": "другое"}, headers=headers()
    )
    assert other.json()["tickets"] == []


@pytest.mark.anyio
async def test_operator_reply_reaches_bot_via_outbox(
    client: TestClient, seed, session_factory
) -> None:
    """Stage-7 criterion: reply -> PENDING_USER -> Outbox -> bot (mock)."""
    _, conversation_id = await seed()
    ticket_id = _first_ticket_id(client)

    replied = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        json={"text": "Передаём специалисту"},
        headers=headers(),
    )
    assert replied.status_code == 200
    assert replied.json()["status"] == "PENDING_USER"
    reply_message_id = replied.json()["message_id"]

    delivered: list[dict] = []

    class OkBot:
        async def send_message(self, payload: dict) -> None:
            delivered.append(payload)

    handler = RoutingOutboxHandler(bot=OkBot(), fallback=LoggingOutboxHandler())
    async with session_factory() as session:
        dispatched = await OutboxService(handler=handler).process_batch(session)

    assert dispatched == 4
    assert len(delivered) == 2  # greeting note + the operator reply
    assert delivered[-1] == {
        "message_id": reply_message_id,
        "conversation_id": str(conversation_id),
        "text": "Передаём специалисту",
    }

    async with session_factory() as check:
        rows = (
            await check.scalars(
                select(OutboxEvent).where(
                    OutboxEvent.event_type == "message.outbound"
                )
            )
        ).all()
        # Greeting note + the operator reply, both delivered.
        assert {row.status for row in rows} == {OutboxStatus.PROCESSED}
        workspace = (await check.scalars(select(OutboxEvent).where(
            OutboxEvent.event_type == "message.created"
        ))).one()
        assert workspace.status == OutboxStatus.PROCESSED
        assert workspace.payload == {
            "ticket_id": ticket_id,
            "conversation_id": str(conversation_id),
            "message_id": reply_message_id,
        }


@pytest.mark.anyio
async def test_queue_pagination(client: TestClient, session_factory) -> None:
    for user in ("user-a", "user-b", "user-c"):
        await _seed_user_message(session_factory, external_user_id=user, text=f"Вопрос {user}")

    all_ids = {
        t["ticket_id"] for t in client.get(
            "/api/v1/operator/tickets", headers=headers()
        ).json()["tickets"]
    }
    assert len(all_ids) == 3

    page1 = client.get(
        "/api/v1/operator/tickets", params={"limit": 2, "offset": 0}, headers=headers()
    )
    page2 = client.get(
        "/api/v1/operator/tickets", params={"limit": 2, "offset": 2}, headers=headers()
    )
    assert page1.status_code == 200
    assert page2.status_code == 200
    ids1 = [t["ticket_id"] for t in page1.json()["tickets"]]
    ids2 = [t["ticket_id"] for t in page2.json()["tickets"]]
    assert len(ids1) == 2
    assert len(ids2) == 1
    assert not set(ids1) & set(ids2)
    assert set(ids1) | set(ids2) == all_ids


@pytest.mark.anyio
async def test_ticket_card_does_not_leak_other_conversation(
    client: TestClient, session_factory
) -> None:
    """Security (09 §3): each card carries only its own conversation's history."""
    await _seed_user_message(session_factory, external_user_id="user-a", text="Проблема А")
    await _seed_user_message(session_factory, external_user_id="user-b", text="Проблема Б")

    listed = client.get("/api/v1/operator/tickets", headers=headers())
    assert listed.status_code == 200
    tickets = listed.json()["tickets"]
    assert len(tickets) == 2

    by_conversation: dict[str, list[str]] = {}
    for ticket in tickets:
        card = client.get(f"/api/v1/operator/tickets/{ticket['ticket_id']}", headers=headers())
        assert card.status_code == 200
        body = card.json()
        by_conversation[body["conversation_id"]] = [m["text"] for m in body["messages"]]

    assert len(by_conversation) == 2
    # Each dialog: hello, greeting note, then the question.
    for texts in sorted(by_conversation.values()):
        assert texts[0] == "здравствуйте"
        assert texts[1].startswith("Добрый день")
        assert texts[1].endswith("Вы обратились в чат технической поддержки пользователей офисов.")
    assert sorted(texts[2] for texts in by_conversation.values()) == [
        "Проблема А",
        "Проблема Б",
    ]


@pytest.mark.anyio
async def test_get_current_operator_profile(client: TestClient) -> None:
    me = client.get("/api/v1/operator/me", headers=headers())
    assert me.status_code == 200
    body = me.json()
    assert body["email"] == "op1@corp.test"
    assert body["display_name"] == "Operator One"
    assert body["role"] == "OPERATOR"

    # Stage-8 UI sends only token + email (non-Latin names break HTTP
    # headers): display_name must fall back to the email.
    anon = client.get(
        "/api/v1/operator/me",
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "X-Operator-Email": "op2@corp.test",
        },
    )
    assert anon.status_code == 200
    assert anon.json()["display_name"] == "op2@corp.test"


@pytest.mark.anyio
async def test_list_categories(client: TestClient, seed, session_factory) -> None:
    await seed()
    async with session_factory() as session:
        session.add(TicketCategory(name="Техническая поддержка"))
        await session.commit()

    listed = client.get("/api/v1/operator/categories", headers=headers())
    assert listed.status_code == 200
    assert [c["name"] for c in listed.json()["categories"]] == [
        "Техническая поддержка"
    ]


@pytest.mark.anyio
async def test_list_user_previous_tickets(
    client: TestClient, session_factory
) -> None:
    """Customer card (docs/06 §5): only this user's recent tickets."""
    await _seed_user_message(
        session_factory, external_user_id="user-a", text="Первый вопрос"
    )
    await _seed_user_message(
        session_factory, external_user_id="user-b", text="Чужой вопрос"
    )

    listed = client.get("/api/v1/operator/tickets", headers=headers())
    assert listed.status_code == 200
    tickets = listed.json()["tickets"]
    assert len(tickets) == 2

    # Map user_id -> the ticket's own text via each card.
    text_by_user: dict[str, list[str]] = {}
    for ticket in tickets:
        card = client.get(
            f"/api/v1/operator/tickets/{ticket['ticket_id']}", headers=headers()
        )
        text_by_user[ticket["user_id"]] = [
            m["text"] for m in card.json()["messages"]
        ]
    user_a = next(u for u, t in text_by_user.items() if "Первый вопрос" in t)
    user_b = next(u for u, t in text_by_user.items() if "Чужой вопрос" in t)

    history = client.get(
        f"/api/v1/operator/users/{user_a}/tickets", headers=headers()
    )
    assert history.status_code == 200
    rows = history.json()["tickets"]
    assert [t["user_id"] for t in rows] == [user_a]
    assert user_b not in [t["user_id"] for t in rows]


@pytest.mark.anyio
async def test_assignment_history_records_assignee(
    client: TestClient, seed, session_factory
) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)
    async with session_factory() as session:
        operator = (await session.scalars(select(Operator))).one()
        operator_id = operator.id

    assigned = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/assign",
        json={"assignee_id": str(operator_id)},
        headers=headers(),
    )
    assert assigned.status_code == 200

    history = client.get(
        f"/api/v1/operator/tickets/{ticket_id}/assignment-history",
        headers=headers(),
    )
    assert history.status_code == 200
    events = history.json()["events"]
    assert len(events) == 1
    assert events[0]["actor_id"] == str(operator_id)
    assert events[0]["assignee_id"] == str(operator_id)

    missing = client.get(
        f"/api/v1/operator/tickets/{uuid.uuid4()}/assignment-history",
        headers=headers(),
    )
    assert missing.status_code == 404


@pytest.mark.anyio
async def test_tag_details_for_card_actions(client: TestClient, seed) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)
    created = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/tags",
        json={"name": "VPN"},
        headers=headers(),
    )
    assert created.status_code == 200

    details = client.get(
        f"/api/v1/operator/tickets/{ticket_id}/tag-details", headers=headers()
    )
    assert details.status_code == 200
    assert details.json()["tags"] == [
        {"tag_id": created.json()["tag_id"], "name": "VPN"}
    ]

    missing = client.get(
        f"/api/v1/operator/tickets/{uuid.uuid4()}/tag-details", headers=headers()
    )
    assert missing.status_code == 404


def test_ws_delivers_published_events(operator_env) -> None:
    """Real Redis pub/sub delivery, verified against a real uvicorn loop.

    TestClient runs the app on a side-thread portal; on this dev stack
    server-initiated pushes to an idle socket do not wake the portal loop,
    so delivery is proven against a production-shaped uvicorn server.
    The publisher is a SYNC redis client (an asyncio client would be bound
    to the wrong loop); the test waits for the server's `ready` frame
    before publishing - pub/sub retains nothing, an earlier publish
    would be lost."""
    import time

    import redis as sync_redis
    import uvicorn
    from websockets.sync.client import connect as ws_connect

    real_redis = RedisClient("redis://127.0.0.1:6379/0")
    deps = Dependencies(db=FakeProbe(), redis=real_redis)  # type: ignore[arg-type]
    server = uvicorn.Server(
        uvicorn.Config(create_app(deps=deps), host="127.0.0.1", port=0, log_level="warning")
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(200):
        if server.started:
            break
        time.sleep(0.05)
    assert server.started
    port = server.servers[0].sockets[0].getsockname()[1]  # type: ignore[attr-defined]
    try:
        published = {
            "type": "message.user_received",
            "payload": {"message_id": str(uuid.uuid4())},
        }
        with ws_connect(f"ws://127.0.0.1:{port}/ws?token={TOKEN}") as ws:
            ready = json.loads(ws.recv(timeout=10))
            assert ready["type"] == "ready"
            publisher = sync_redis.Redis.from_url("redis://127.0.0.1:6379/0")
            try:
                publisher.publish(EVENTS_CHANNEL, json.dumps(published))
                received = json.loads(ws.recv(timeout=10))
            finally:
                publisher.close()
            assert received["type"] == "message.user_received"
            assert (
                received["payload"]["message_id"]
                == published["payload"]["message_id"]
            )
    finally:
        server.should_exit = True
        thread.join(timeout=10)
        asyncio.run(real_redis.close())


def test_ws_rejects_bad_token(operator_env, api_deps) -> None:
    real_redis = RedisClient("redis://127.0.0.1:6379/0")
    deps = Dependencies(db=api_deps.db, redis=real_redis)  # type: ignore[arg-type]
    with TestClient(create_app(deps=deps)) as client:
        with pytest.raises(Exception):  # noqa: B017 - starlette raises on 1008
            with client.websocket_connect("/ws?token=wrong"):
                pass
    asyncio.run(real_redis.close())


@pytest.mark.anyio
async def test_total_stats_endpoint(
    client: TestClient, session_factory, seed
) -> None:
    # Owner (2026-11-23): whole-support totals — supervisor only.
    denied = client.get("/api/v1/admin/stats/total", headers=headers())
    assert denied.status_code == 403
    async with session_factory() as session:
        operator = (
            await session.scalars(
                select(Operator).where(Operator.email == "op1@corp.test")
            )
        ).first()
        assert operator is not None
        operator.role = OperatorRole.SUPERVISOR
        await session.commit()
    await seed()
    payload = client.get("/api/v1/admin/stats/total", headers=headers()).json()
    assert payload["chats_total"] >= 1
    assert payload["chats_total"] == payload["chats_open"] + payload["chats_closed"]


@pytest.mark.anyio
async def test_export_xlsx_roundtrip(client: TestClient, seed) -> None:
    # Owner (2026-11-23, plan item 6): history search downloads as .xlsx.
    import io

    from openpyxl import load_workbook

    await seed()
    response = client.get("/api/v1/operator/tickets/export.xlsx", headers=headers())
    assert response.status_code == 200
    assert (
        response.headers["Content-Type"]
        == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    workbook = load_workbook(io.BytesIO(response.content))
    sheet = workbook.active
    assert sheet.title == "Обращения"
    rows = list(sheet.iter_rows(values_only=True))
    assert rows[0] == (
        "ID", "Статус", "Пользователь", "Оператор", "Создано", "Обновлено", "Закрыто",
        "Категория", "Тема", "История диалога",
    )
    assert len(rows) >= 2
    # The seeded ticket sits in AI_PROCESSING — no closed time yet.
    assert rows[1][1] == "Обработка ИИ"
    assert (rows[1][6] or "") == ""


@pytest.mark.anyio
async def test_export_respects_the_search_filters(client: TestClient, seed) -> None:
    import io

    from openpyxl import load_workbook

    await seed()
    response = client.get(
        "/api/v1/operator/tickets/export.xlsx?q=00000000", headers=headers()
    )
    assert response.status_code == 200
    workbook = load_workbook(io.BytesIO(response.content))
    assert len(list(workbook.active.iter_rows(values_only=True))) == 1


def test_export_requires_operator(client: TestClient) -> None:
    assert client.get("/api/v1/operator/tickets/export.xlsx").status_code == 401


@pytest.mark.anyio
async def test_export_falls_back_to_csv_without_openpyxl(
    client: TestClient, seed, monkeypatch: pytest.MonkeyPatch
) -> None:
    # RAG Orchestrator pattern (ТЕХДОК_ВЫГРУЗКА_EXCEL.md): no openpyxl on
    # the VM must not break the export — CSV with BOM and ';' instead.
    import sys

    await seed()
    monkeypatch.setitem(sys.modules, "openpyxl", None)
    response = client.get("/api/v1/operator/tickets/export.xlsx", headers=headers())
    assert response.status_code == 200
    assert response.headers["Content-Type"].startswith("text/csv")
    assert response.headers["Content-Disposition"].endswith('.csv"')
    body = response.content.decode("utf-8-sig")
    lines = body.splitlines()
    assert lines[0] == (
        "ID;Статус;Пользователь;Оператор;Создано;Обновлено;Закрыто;Категория;Тема;История диалога"
    )
    assert len(lines) >= 2

@pytest.mark.anyio
async def test_kb_crud_archive_and_operator_read(
    client: TestClient, session_factory
) -> None:
    # Owner (2026-11-25): ANY operator maintains the base; deletes are soft
    # (14-day archive) and the article shows who added/edited it.
    created = client.post(
        "/api/v1/admin/kb",
        headers=headers(),
        json={"title": "Как сбросить VPN", "body": "Пошаговая инструкция…"},
    )
    assert created.status_code == 201
    article_id = created.json()["article_id"]
    assert created.json()["created_by"] == "Operator One"
    edited = client.put(
        f"/api/v1/admin/kb/{article_id}",
        headers=headers(),
        json={"is_active": False},
    )
    assert edited.status_code == 200
    assert edited.json()["is_active"] is False
    assert edited.json()["updated_by"] == "Operator One"
    # Inactive articles are hidden from the composer feed.
    listing = client.get("/api/v1/operator/kb", headers=headers())
    assert listing.status_code == 200
    assert listing.json()["articles"] == []
    assert (
        client.put(
            f"/api/v1/admin/kb/{article_id}",
            headers=headers(),
            json={"is_active": True},
        ).status_code
        == 200
    )
    visible = client.get("/api/v1/operator/kb", headers=headers())
    assert len(visible.json()["articles"]) == 1
    # Soft delete: gone from the reference, present in the archive.
    assert (
        client.delete(f"/api/v1/admin/kb/{article_id}", headers=headers()).status_code
        == 204
    )
    reference = client.get("/api/v1/admin/kb", headers=headers()).json()
    assert reference["articles"] == []
    archive = client.get("/api/v1/admin/kb/archive", headers=headers()).json()
    assert [a["article_id"] for a in archive["articles"]] == [article_id]
    assert archive["articles"][0]["deleted_by"] == "Operator One"
    assert (
        client.get("/api/v1/operator/kb", headers=headers()).json()["articles"] == []
    )
    # Restore puts it back into the reference.
    restored = client.post(
        f"/api/v1/admin/kb/{article_id}/restore", headers=headers()
    )
    assert restored.status_code == 200
    assert (
        client.get("/api/v1/admin/kb", headers=headers()).json()["articles"] != []
    )
    assert (
        client.get("/api/v1/admin/kb/archive", headers=headers()).json()["articles"]
        == []
    )


def _kb_folder(client: TestClient, name: str, parent_id: str | None = None) -> str:
    response = client.post(
        "/api/v1/admin/kb/folders", headers=headers(),
        json={"name": name, "parent_id": parent_id},
    )
    assert response.status_code == 201
    assert response.json()["name"] == name.strip()
    return response.json()["folder_id"]


@pytest.mark.anyio
@pytest.mark.parametrize("legacy_timestamps", [False, True])
@pytest.mark.parametrize("expire_on_commit", [False, True])
async def test_kb_folder_timestamp_and_session_compatibility(
    operator_env, api_deps: Dependencies, session_factory: async_sessionmaker,
    legacy_timestamps: bool, expire_on_commit: bool,
) -> None:
    async with session_factory() as session, session.begin():
        actor = Operator(email="folder-author@corp.test", display_name="Folder Author")
        session.add(actor)
    app = create_app(deps=api_deps)
    app.dependency_overrides[require_operator] = lambda: actor
    api_deps.db.session_factory.configure(expire_on_commit=expire_on_commit)
    try:
        if legacy_timestamps:
            async with session_factory() as session, session.begin():
                await session.execute(text(
                    "ALTER TABLE kb_folders ALTER COLUMN created_at DROP DEFAULT, "
                    "ALTER COLUMN updated_at DROP DEFAULT"
                ))
        with TestClient(app, raise_server_exceptions=False) as client:
            root = _kb_folder(client, "  Root  ")
            child = _kb_folder(client, "Child", root)
            renamed = client.put(
                f"/api/v1/admin/kb/folders/{child}", headers=headers(),
                json={"name": "  Renamed  "},
            )
            assert renamed.status_code == 200, renamed.text
            assert renamed.json() == {
                "folder_id": child, "name": "Renamed", "parent_id": root,
            }
            listed = client.get("/api/v1/admin/kb/folders", headers=headers())
            assert listed.status_code == 200
            assert listed.json()["folders"] == [
                {"folder_id": child, "name": "Renamed", "parent_id": root},
                {"folder_id": root, "name": "Root", "parent_id": None},
            ]
            missing = client.post(
                "/api/v1/admin/kb/folders", headers=headers(),
                json={"name": "Rejected", "parent_id": str(uuid.uuid4())},
            )
            assert missing.status_code == 404
            assert missing.json()["error"]["code"] == "KB_NOT_FOUND"
        async with session_factory() as session:
            folders = list((await session.scalars(select(KbFolder))).all())
            assert len(folders) == 2
            for folder in folders:
                assert folder.created_at.utcoffset() is not None
                assert folder.updated_at >= folder.created_at
            audits = list((await session.scalars(
                select(AuditLog).where(AuditLog.action == "kb.folder_created")
            )).all())
            assert {str(a.entity_id) for a in audits} == {root, child}
            assert all(a.actor_id == actor.id for a in audits)
    finally:
        api_deps.db.session_factory.configure(expire_on_commit=False)
        if legacy_timestamps:
            async with session_factory() as session, session.begin():
                await session.execute(text(
                    "ALTER TABLE kb_folders ALTER COLUMN created_at SET DEFAULT now(), "
                    "ALTER COLUMN updated_at SET DEFAULT now()"
                ))


@pytest.mark.anyio
async def test_kb_folder_commit_failure_is_atomic(
    operator_env, api_deps: Dependencies, session_factory: async_sessionmaker,
) -> None:
    def fail_folder_commit(session: Session) -> None:
        if any(
            isinstance(row, AuditLog) and row.action == "kb.folder_created"
            for row in session.new
        ):
            raise RuntimeError("simulated folder commit failure")

    with TestClient(create_app(deps=api_deps), raise_server_exceptions=False) as client:
        event.listen(Session, "before_commit", fail_folder_commit)
        try:
            response = client.post(
                "/api/v1/admin/kb/folders", headers=headers(), json={"name": "Rejected"},
            )
        finally:
            event.remove(Session, "before_commit", fail_folder_commit)
        assert response.status_code == 500
        assert response.json()["error"] == {
            "code": "INTERNAL_ERROR", "message": "Internal server error", "details": None,
        }
        assert "simulated" not in response.text
        async with session_factory() as session:
            assert (await session.scalars(select(KbFolder))).all() == []
            assert (await session.scalars(
                select(AuditLog).where(AuditLog.action == "kb.folder_created")
            )).all() == []
        _kb_folder(client, "Retry")


@pytest.mark.parametrize("name", ["", " \t\n ", "x" * 121])
def test_kb_folder_name_validation(client: TestClient, name: str) -> None:
    folder_id = _kb_folder(client, "  Original  ")
    for method, url in (
        (client.post, "/api/v1/admin/kb/folders"),
        (client.put, f"/api/v1/admin/kb/folders/{folder_id}"),
    ):
        response = method(url, headers=headers(), json={"name": name})
        assert response.status_code == 422
    folders = client.get("/api/v1/admin/kb/folders", headers=headers()).json()["folders"]
    assert folders == [{"folder_id": folder_id, "name": "Original", "parent_id": None}]


def test_kb_folder_parent_validation_and_cycles(client: TestClient) -> None:
    root = _kb_folder(client, "Root")
    child = _kb_folder(client, "Child", root)
    leaf = _kb_folder(client, "Leaf", child)
    missing = str(uuid.uuid4())
    created = client.post(
        "/api/v1/admin/kb/folders", headers=headers(),
        json={"name": "Invalid", "parent_id": missing},
    )
    assert created.status_code == 404
    for parent_id, status, code in (
        (missing, 404, "KB_NOT_FOUND"),
        (root, 409, "KB_FOLDER_CYCLE"),
        (child, 409, "KB_FOLDER_CYCLE"),
        (leaf, 409, "KB_FOLDER_CYCLE"),
    ):
        response = client.put(
            f"/api/v1/admin/kb/folders/{root}", headers=headers(),
            json={"name": "Rejected", "parent_id": parent_id},
        )
        assert response.status_code == status
        assert response.json()["error"]["code"] == code
    folders = client.get("/api/v1/admin/kb/folders", headers=headers()).json()["folders"]
    assert len(folders) == 3
    assert next(f for f in folders if f["folder_id"] == root)["name"] == "Root"
    renamed = client.put(
        f"/api/v1/admin/kb/folders/{child}", headers=headers(), json={"name": " Renamed "},
    )
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "Renamed"
    assert renamed.json()["parent_id"] == root
    moved = client.put(
        f"/api/v1/admin/kb/folders/{leaf}", headers=headers(),
        json={"name": "Leaf", "parent_id": root},
    )
    assert moved.status_code == 200
    assert moved.json()["parent_id"] == root
    detached = client.put(
        f"/api/v1/admin/kb/folders/{child}", headers=headers(),
        json={"name": "Renamed", "parent_id": None},
    )
    assert detached.status_code == 200
    assert detached.json()["parent_id"] is None
    assert client.put(
        f"/api/v1/admin/kb/folders/{missing}", headers=headers(), json={"name": "Missing"},
    ).status_code == 404
    assert client.delete(
        f"/api/v1/admin/kb/folders/{missing}", headers=headers(),
    ).status_code == 404


@pytest.mark.parametrize("nested", [False, True])
def test_kb_folder_delete_reparents_children_and_articles(
    client: TestClient, nested: bool,
) -> None:
    parent_id = _kb_folder(client, "Parent") if nested else None
    removed = _kb_folder(client, "Removed", parent_id)
    child = _kb_folder(client, "Child", removed)
    leaf = _kb_folder(client, "Leaf", child)
    article_ids = []
    for title, folder_id in (("Active", removed), ("Archived", removed), ("Child", child)):
        response = client.post(
            "/api/v1/admin/kb", headers=headers(),
            json={"title": title, "body": "Body", "folder_id": folder_id},
        )
        assert response.status_code == 201
        article_ids.append(response.json()["article_id"])
    assert client.delete(
        f"/api/v1/admin/kb/{article_ids[1]}", headers=headers(),
    ).status_code == 204
    assert client.delete(
        f"/api/v1/admin/kb/folders/{removed}", headers=headers(),
    ).status_code == 204
    folders = {
        f["folder_id"]: f
        for f in client.get("/api/v1/admin/kb/folders", headers=headers()).json()["folders"]
    }
    assert removed not in folders
    assert folders[child]["parent_id"] == parent_id
    assert folders[leaf]["parent_id"] == child
    active = client.get("/api/v1/admin/kb", headers=headers()).json()["articles"]
    archived = client.get("/api/v1/admin/kb/archive", headers=headers()).json()["articles"]
    articles = {a["article_id"]: a for a in active + archived}
    assert set(articles) == set(article_ids)
    assert articles[article_ids[0]]["folder_id"] == parent_id
    assert articles[article_ids[1]]["folder_id"] == parent_id
    assert articles[article_ids[1]]["deleted_at"] is not None
    assert articles[article_ids[2]]["folder_id"] == child


def test_kb_article_folder_validation_and_null_move(client: TestClient) -> None:
    folder_id = _kb_folder(client, "Folder")
    missing = str(uuid.uuid4())
    rejected = client.post(
        "/api/v1/admin/kb", headers=headers(),
        json={"title": "Rejected", "body": "Body", "folder_id": missing},
    )
    assert rejected.status_code == 404
    assert rejected.json()["error"]["code"] == "KB_NOT_FOUND"
    assert client.get("/api/v1/admin/kb", headers=headers()).json()["articles"] == []
    created = client.post(
        "/api/v1/admin/kb", headers=headers(),
        json={"title": "Original", "body": "Body", "folder_id": folder_id},
    )
    assert created.status_code == 201
    article_id = created.json()["article_id"]
    assert created.json()["folder_id"] == folder_id
    assert client.post(
        f"/api/v1/admin/kb/{article_id}/lock", headers=headers(),
    ).status_code == 200
    rejected = client.put(
        f"/api/v1/admin/kb/{article_id}", headers=headers(),
        json={"title": "Rejected", "folder_id": missing},
    )
    assert rejected.status_code == 404
    persisted = client.get("/api/v1/admin/kb", headers=headers()).json()["articles"][0]
    assert persisted["title"] == "Original"
    assert persisted["folder_id"] == folder_id
    edited = client.put(
        f"/api/v1/admin/kb/{article_id}", headers=headers(), json={"title": "Edited"},
    )
    assert edited.status_code == 200
    assert edited.json()["folder_id"] == folder_id
    assert datetime.fromisoformat(edited.json()["updated_at"]) > datetime.fromisoformat(
        created.json()["updated_at"]
    )
    moved = client.put(
        f"/api/v1/admin/kb/{article_id}", headers=headers(), json={"folder_id": None},
    )
    assert moved.status_code == 200
    assert moved.json()["folder_id"] is None
    listed = client.get("/api/v1/operator/kb", headers=headers()).json()["articles"][0]
    assert listed["folder_id"] is None
    assert listed["updated_at"] == moved.json()["updated_at"]
    moved_back = client.put(
        f"/api/v1/admin/kb/{article_id}", headers=headers(), json={"folder_id": folder_id},
    )
    assert moved_back.status_code == 200
    assert moved_back.json()["folder_id"] == folder_id


def test_kb_update_and_restore_retain_attachments(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    monkeypatch.setenv("FILES_DIR", str(tmp_path))
    get_settings.cache_clear()
    created = client.post(
        "/api/v1/admin/kb", headers=headers(), json={"title": "Files", "body": "Body"},
    )
    assert created.status_code == 201
    assert created.json()["attachments"] == []
    article_id = created.json()["article_id"]
    attachments = []
    for name in ("first.txt", "second.txt"):
        response = client.post(
            f"/api/v1/admin/kb/{article_id}/attachments", headers=headers(),
            files={"file": (name, b"content", "text/plain")},
        )
        assert response.status_code == 200
        attachments.append(response.json())
    expected = sorted(attachments, key=lambda a: a["attachment_id"])
    assert client.post(
        f"/api/v1/admin/kb/{article_id}/lock", headers=headers(),
    ).status_code == 200
    edited = client.put(
        f"/api/v1/admin/kb/{article_id}", headers=headers(), json={"body": "Edited"},
    )
    assert edited.status_code == 200
    assert sorted(edited.json()["attachments"], key=lambda a: a["attachment_id"]) == expected
    assert client.delete(
        f"/api/v1/admin/kb/{article_id}", headers=headers(),
    ).status_code == 204
    archived = client.get("/api/v1/admin/kb/archive", headers=headers()).json()["articles"][0]
    assert sorted(archived["attachments"], key=lambda a: a["attachment_id"]) == expected
    restored = client.post(f"/api/v1/admin/kb/{article_id}/restore", headers=headers())
    assert restored.status_code == 200
    assert restored.json()["deleted_at"] is None
    assert sorted(restored.json()["attachments"], key=lambda a: a["attachment_id"]) == expected
    assert datetime.fromisoformat(restored.json()["updated_at"]) > datetime.fromisoformat(
        archived["updated_at"]
    )
    for url in ("/api/v1/admin/kb", "/api/v1/operator/kb"):
        listed = client.get(url, headers=headers()).json()["articles"][0]
        assert sorted(listed["attachments"], key=lambda a: a["attachment_id"]) == expected
        assert listed["updated_at"] == restored.json()["updated_at"]


def _self_operator_id(client: TestClient) -> str:
    me = client.get("/api/v1/operator/me", headers=headers())
    assert me.status_code == 200
    return me.json()["operator_id"]


@pytest.mark.anyio
async def test_specialist_invite_reply_and_leave(
    client: TestClient, session_factory, seed
) -> None:
    # Owner (2026-11-23, plan item 7): specialists write as themselves and
    # can leave; the user is never notified (no outbound message).
    await seed()
    async with session_factory() as session:
        colleague = Operator(
            email="spec@corp.test",
            display_name=uuid.uuid4().hex[:10],
            role=OperatorRole.OPERATOR,
        )
        session.add(colleague)
        await session.commit()
        colleague_id = str(colleague.id)
    ticket_id = _first_ticket_id(client)
    assigned = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/assign",
        headers=headers(),
        json={"assignee_id": _self_operator_id(client)},
    )
    assert assigned.status_code == 200
    invited = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/specialists",
        headers=headers(),
        json={"operator_id": colleague_id},
    )
    assert invited.status_code == 200
    # The specialist sees the dialog marked and writes from their profile.
    spec_headers = headers(email="spec@corp.test")
    card = client.get(
        f"/api/v1/operator/tickets/{ticket_id}", headers=spec_headers
    ).json()
    assert card["is_specialist"] is True
    assert card["assignee_id"] != colleague_id
    reply = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        headers=spec_headers,
        json={"text": "Привет, я специалист"},
    )
    assert reply.status_code == 200
    card = client.get(
        f"/api/v1/operator/tickets/{ticket_id}", headers=spec_headers
    ).json()
    assert any("специалист" in (m.get("text") or "") for m in card["messages"])
    # Re-invite is idempotent.
    again = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/specialists",
        headers=headers(),
        json={"operator_id": colleague_id},
    )
    assert again.status_code == 200
    # Leaving works and is audited; a second leave conflicts.
    left = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/leave", headers=spec_headers
    )
    assert left.status_code == 200
    again_left = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/leave", headers=spec_headers
    )
    assert again_left.status_code == 409
    card = client.get(
        f"/api/v1/operator/tickets/{ticket_id}", headers=headers()
    ).json()
    assert card["specialists"] == []
