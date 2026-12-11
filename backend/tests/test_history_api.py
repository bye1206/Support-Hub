import io
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import event, func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import (
    AuditLog,
    Conversation,
    InternalNote,
    Message,
    MessageAttachment,
    MessageAuthorType,
    Operator,
    OutboxEvent,
    Ticket,
    TicketHistoryKind,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
    User,
)
from app.repositories.messages import MessageRepository
from tests.test_operator_api import api_deps as api_deps
from tests.test_operator_api import client as client
from tests.test_operator_api import headers
from tests.test_operator_api import operator_env as operator_env


async def make_ticket(
    session: AsyncSession, user_id: uuid.UUID, status: TicketStatus = TicketStatus.OPEN,
    at: datetime | None = None,
) -> Ticket:
    conversation = Conversation(user_id=user_id)
    session.add(conversation)
    await session.flush()
    ticket = Ticket(conversation_id=conversation.id, user_id=user_id, status=status)
    if at:
        ticket.created_at = at
    session.add(ticket)
    await session.flush()
    return ticket


@pytest.mark.anyio
async def test_latest_messages_backward_paging_and_scoped_attachments(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession], api_deps,
) -> None:
    async with session_factory() as session:
        user = User(display_name="History User")
        session.add(user)
        await session.flush()
        ticket = await make_ticket(session, user.id)
        other = await make_ticket(session, user.id)
        messages = [Message(
            conversation_id=ticket.conversation_id, sequence_no=index,
            author_type=MessageAuthorType.USER, author_user_id=user.id, text=f"Message {index}",
        ) for index in range(1, 206)]
        session.add_all(messages)
        session.add(Message(
            conversation_id=other.conversation_id, sequence_no=1,
            author_type=MessageAuthorType.AI, text="Other conversation",
        ))
        await session.flush()
        for index in (0, 104, 204):
            session.add(MessageAttachment(
                conversation_id=ticket.conversation_id, message_id=messages[index].id,
                file_name=f"{index + 1}.png", mime_type="image/png", size_bytes=3,
                storage_key=uuid.uuid4().hex,
            ))
        await session.commit()
        ticket_id = ticket.id
        forward = await MessageRepository().list_for_conversation(session, ticket.conversation_id)
        assert [m.sequence_no for m in forward] == list(range(1, 101))
    statements: list[str] = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    try:
        card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
        assert card.status_code == 200
        body = card.json()
        assert [m["sequence_no"] for m in body["messages"]] == list(range(106, 206))
        assert body["messages"][-1]["attachments"][0]["file_name"] == "205.png"
        attachment_queries = [sql for sql in statements if "FROM message_attachments" in sql]
        assert len(attachment_queries) == 1
        assert "message_attachments.message_id IN" in attachment_queries[0]
        assert body["message_page"]["before_sequence"] == 106
        found = body["messages"]
        cursor = body["message_page"]["before_sequence"]
        while cursor:
            page = client.get(
                f"/api/v1/operator/tickets/{ticket_id}/messages",
                params={"before_sequence": cursor}, headers=headers(),
            ).json()
            found = page["messages"] + found
            cursor = page["message_page"]["before_sequence"]
        assert [m["sequence_no"] for m in found] == list(range(1, 206))
        assert found[0]["attachments"][0]["file_name"] == "1.png"
        assert found[104]["attachments"][0]["file_name"] == "105.png"
        statements.clear()
        metadata = client.get(
            f"/api/v1/operator/tickets/{ticket_id}?include_messages=false", headers=headers(),
        ).json()
        assert "messages" not in metadata
        assert not any(
            "FROM messages" in sql or "FROM message_attachments" in sql for sql in statements
        )
    finally:
        event.remove(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    for params in ({"limit": 201}, {"before_sequence": 0}):
        assert client.get(
            f"/api/v1/operator/tickets/{ticket_id}/messages", params=params, headers=headers(),
        ).status_code == 422
    assert client.get(
        f"/api/v1/operator/tickets/{uuid.uuid4()}/messages", headers=headers(),
    ).status_code == 404


@pytest.mark.anyio
async def test_exact_user_all_statuses_paging_and_export_filters(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession],
) -> None:
    at = datetime(2026, 11, 10, 12, tzinfo=UTC)
    async with session_factory() as session:
        user = User(display_name="Same Name", ad_info={"login": "exact.login"})
        other = User(display_name="Same Name")
        session.add_all([user, other])
        await session.flush()
        origin = await make_ticket(session, user.id, at=at)
        ids = set()
        for index in range(125):
            ticket = await make_ticket(session, user.id, list(TicketStatus)[index % 6], at=at)
            ids.add(str(ticket.id))
        await make_ticket(session, other.id, at=at)
        boundary = await make_ticket(session, user.id, at=at + timedelta(days=1))
        await session.commit()
    params = {"user_id": str(user.id), "exclude_ticket_id": str(origin.id), "limit": 100}
    first = client.get("/api/v1/operator/tickets", params=params, headers=headers()).json()
    second = client.get(
        "/api/v1/operator/tickets", params={**params, "offset": 100}, headers=headers(),
    ).json()
    assert first["has_more"] is True and second["has_more"] is False
    rows = first["tickets"] + second["tickets"]
    assert len(rows) == 126
    assert {row["ticket_id"] for row in rows} == ids | {str(boundary.id)}
    assert {row["status"] for row in rows} == {status.value for status in TicketStatus}
    past = client.get(
        f"/api/v1/operator/users/{user.id}/tickets",
        params={"limit": 100, "offset": 100, "exclude_ticket_id": str(origin.id)},
        headers=headers(),
    ).json()
    assert len(past["tickets"]) == 26 and not past["has_more"]
    filtered = {
        **params, "status": "OPEN", "user": "EXACT.LOGIN",
        "created_from": "2026-11-10T00:00:00Z", "created_to": "2026-11-11T00:00:00Z",
    }
    rows = client.get(
        "/api/v1/operator/tickets", params=filtered, headers=headers(),
    ).json()["tickets"]
    assert rows and all(row["status"] == "OPEN" for row in rows)
    assert all(row["user_id"] == str(user.id) for row in rows)
    assert str(boundary.id) not in {row["ticket_id"] for row in rows}
    export = client.get("/api/v1/operator/tickets/export.xlsx", params=filtered, headers=headers())
    assert export.status_code == 200
    workbook = load_workbook(io.BytesIO(export.content))
    exported_ids = {row[0] for row in list(workbook.active.values)[1:]}
    assert exported_ids == {row["ticket_id"] for row in rows}
    wrong_scope = client.get(
        "/api/v1/operator/tickets", params={**filtered, "user": str(other.id)}, headers=headers(),
    )
    assert wrong_scope.json()["tickets"] == []


@pytest.mark.anyio
async def test_feedback_completion_notes_auth_and_read_only(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession],
) -> None:
    operator_id = uuid.UUID(
        client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"]
    )
    resolved_at = datetime(2026, 11, 10, 12, tzinfo=UTC)
    closed_at = resolved_at + timedelta(hours=2)
    async with session_factory() as session:
        user = User(display_name="Full Name", ad_info={"login": "login"})
        session.add(user)
        await session.flush()
        ticket = await make_ticket(session, user.id, TicketStatus.CLOSED)
        no_history = await make_ticket(session, user.id, TicketStatus.CLOSED)
        session.add_all([
            TicketRating(
                ticket_id=ticket.id, score=2, review_text="Full feedback", target="OPERATOR",
            ),
            TicketStatusHistory(ticket_id=ticket.id, kind=TicketHistoryKind.STATUS,
                                to_status="RESOLVED", changed_at=resolved_at),
            TicketStatusHistory(ticket_id=ticket.id, kind=TicketHistoryKind.STATUS,
                                to_status="CLOSED", changed_at=closed_at),
            InternalNote(
                conversation_id=ticket.conversation_id, author_id=operator_id, body="Private",
            ),
        ])
        await session.commit()
        original_updated = ticket.updated_at
        counts = [await session.scalar(select(func.count()).select_from(model))
                  for model in (Message, OutboxEvent, AuditLog)]
    routes = [f"/tickets/{ticket.id}", f"/tickets/{ticket.id}/messages",
              f"/conversations/{ticket.conversation_id}/notes"]
    for path in routes:
        assert client.get(f"/api/v1/operator{path}").status_code == 401
        assert client.get(f"/api/v1/operator{path}", headers=headers()).status_code == 200
    body = client.get(f"/api/v1/operator/tickets/{ticket.id}", headers=headers()).json()
    assert body["rating"]["review"] == "Full feedback"
    assert body["user_rating"] == 2
    assert body["resolved_at"] == resolved_at.isoformat()
    assert body["closed_at"] == closed_at.isoformat()
    assert body["closed_at"] != body["updated_at"]
    assert "notes" not in body and body["messages"] == []
    missing = client.get(f"/api/v1/operator/tickets/{no_history.id}", headers=headers()).json()
    assert missing["closed_at"] is None and missing["resolved_at"] is None
    async with session_factory() as session:
        persisted = await session.get(Ticket, ticket.id)
        assert persisted.status == TicketStatus.CLOSED and persisted.assignee_id is None
        assert persisted.updated_at == original_updated
        assert counts == [await session.scalar(select(func.count()).select_from(model))
                          for model in (Message, OutboxEvent, AuditLog)]
        operator = await session.get(Operator, operator_id)
        operator.is_active = False
        await session.commit()
    for path in routes:
        assert client.get(f"/api/v1/operator{path}", headers=headers()).status_code == 403
