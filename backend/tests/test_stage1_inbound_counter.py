import asyncio
import json
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import asyncpg
import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import event, func, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api.operator import router
from app.auth.operators import require_operator
from app.config import get_settings
from app.integrations.tag.direct import (
    TagDirectListener,
    ingest_direct_message,
    parse_posted_event,
)
from app.models import (
    Conversation,
    DialogMode,
    Message,
    MessageAttachment,
    MessageAuthorType,
    Operator,
    Ticket,
    TicketStatus,
    TicketStatusHistory,
    User,
)
from app.models.base import Base
from app.repositories.messages import MessageRepository
from app.repositories.tickets import TicketRepository
from tests.conftest import ADMIN_DSN

SYSTEM_TYPES = (
    "system_generic", "system_join_leave", "system_join_channel", "system_leave_channel",
    "system_add_remove", "system_add_to_channel", "system_remove_from_channel",
    "system_header_change", "system_purpose_change", "system_displayname_change",
    "system_auto_responder", "system_ephemeral", "system_future_event",
)


@pytest.fixture(autouse=True)
def clean_tables_between_tests() -> None:
    pass


@pytest.fixture
def test_db_url() -> Iterator[str]:
    name = f"support_hub_counter_{uuid.uuid4().hex}"
    dsn = ADMIN_DSN.rsplit("/", 1)[0] + "/" + name
    url = dsn.replace("postgresql://", "postgresql+asyncpg://", 1)
    created = False

    async def create() -> None:
        nonlocal created
        connection = await asyncpg.connect(ADMIN_DSN)
        try:
            await connection.execute(f'CREATE DATABASE "{name}"')
            created = True
        finally:
            await connection.close()
        engine = create_async_engine(url)
        try:
            async with engine.begin() as connection:
                await connection.run_sync(Base.metadata.create_all)
        finally:
            await engine.dispose()

    async def drop() -> None:
        connection = await asyncpg.connect(ADMIN_DSN)
        try:
            await connection.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        finally:
            await connection.close()

    try:
        asyncio.run(create())
        yield url
    finally:
        if created:
            asyncio.run(drop())


def posted(**overrides: Any) -> dict[str, Any]:
    return {
        "channel_type": "D",
        "channel_id": "channel-counter",
        "post": {
            "id": "post-counter",
            "user_id": "user-counter",
            "channel_id": "channel-counter",
            "message": "  Need help  ",
            "create_at": 1765492200000,
            **overrides,
        },
    }


@pytest.mark.parametrize("post_type", SYSTEM_TYPES)
@pytest.mark.parametrize("user_id", ["bot-counter", "user-counter", "another-bot"])
@pytest.mark.parametrize("encoded", [False, True])
def test_system_posts_are_ignored(post_type: str, user_id: str, encoded: bool) -> None:
    data = posted(type=post_type, user_id=user_id, file_ids=["file-counter"])
    if encoded:
        data["post"] = json.dumps(data["post"])
    assert parse_posted_event(data, "bot-counter") is None


@pytest.mark.parametrize("post_type", ["", "custom_support", "custom_system_notice", "me",
                                       "slack_attachment"])
@pytest.mark.parametrize("message,file_ids", [("  Need help  ", []), ("", ["file-counter"]),
                                              ("  Details  ", ["file-counter"])])
@pytest.mark.parametrize("encoded", [False, True])
def test_non_system_types_keep_body_and_files(post_type, message, file_ids, encoded) -> None:
    metadata = {"id": "file-counter", "name": "screen.png", "mime_type": "image/png"}
    data = posted(
        type=post_type, message=message, file_ids=file_ids, metadata={"files": [metadata]},
    )
    if encoded:
        data["post"] = json.dumps(data["post"])
    fields = parse_posted_event(data, "bot-counter")
    assert fields is not None
    assert fields["text"] == message.strip()
    assert fields["file_ids"] == file_ids
    assert fields["files_meta"] == {"file-counter": metadata}
    assert fields["post_id"] == "post-counter"
    assert fields["source_created_at"] == datetime.fromtimestamp(1765492200, tz=UTC)


@pytest.mark.parametrize("post_type", [None, False, True, 0, 42, [], ["system_generic"],
                                       {}, {"type": "system_generic"}])
def test_malformed_post_type_is_ignored(post_type: Any) -> None:
    assert parse_posted_event(posted(type=post_type), "bot-counter") is None


@pytest.mark.parametrize("post", [None, True, 1, [], [1], "null", "true", "42", "[]", "{"])
def test_malformed_post_shape_is_ignored(post: Any) -> None:
    assert parse_posted_event({"channel_type": "D", "post": post}, "bot-counter") is None


@pytest.mark.parametrize("data", [None, True, 1, [], "data"])
def test_malformed_data_shape_is_ignored(data: Any) -> None:
    assert parse_posted_event(data, "bot-counter") is None


def test_missing_type_and_attachment_only_are_accepted() -> None:
    assert parse_posted_event(posted(), "bot-counter") is not None
    data = posted(message=None, file_ids=["file-counter"])
    fields = parse_posted_event(data, "bot-counter")
    assert fields is not None and fields["text"] == ""
    assert fields["file_ids"] == ["file-counter"]


@pytest.mark.parametrize("post_type", ["", "custom_support", "me", "slack_attachment"])
def test_own_bot_and_empty_posts_remain_ignored(post_type: str) -> None:
    assert parse_posted_event(posted(type=post_type, user_id="bot-counter"), "bot-counter") is None
    assert parse_posted_event(posted(type=post_type, message=" \n "), "bot-counter") is None


@pytest.mark.anyio
@pytest.mark.parametrize("repository,method", [(MessageRepository, "unread_counts"),
                                               (TicketRepository, "queue_unread_counts")])
async def test_shared_pending_query_is_single_and_page_scoped(repository, method) -> None:
    session = AsyncMock()
    conversation_id = uuid.uuid4()
    session.execute.return_value = [(conversation_id, 2)]
    count = getattr(repository(), method)
    assert await count(session, [conversation_id]) == {conversation_id: 2}
    session.execute.assert_awaited_once()
    sql = str(session.execute.call_args.args[0].compile(
        dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True},
    ))
    assert sql.count(str(conversation_id)) == 2
    assert "author_type = 'USER'" in sql
    assert "author_type IN ('OPERATOR', 'AI')" in sql
    assert "sequence_no > coalesce" in sql
    session.reset_mock()
    assert await count(session, []) == {}
    session.execute.assert_not_awaited()


def operator_client(
    factory: async_sessionmaker[AsyncSession], operator: Operator,
) -> httpx.AsyncClient:
    app = FastAPI()
    app.include_router(router)
    app.state.deps = SimpleNamespace(db=SimpleNamespace(session_factory=factory))
    app.dependency_overrides[require_operator] = lambda: operator
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


@pytest.mark.anyio
async def test_postgres_interleaved_authors_match_history_and_queue(session_factory) -> None:
    now = datetime.now(UTC)
    expected: dict[str, int] = {}
    async with session_factory() as session:
        user = User(display_name="Counter User")
        operator = Operator(email="counter@example.test")
        session.add_all([user, operator])
        await session.flush()
        for authors in [
            [], ["SYSTEM", "SYSTEM"], ["USER", "SYSTEM", "USER", "SYSTEM"],
            ["USER", "SYSTEM", "OPERATOR", "SYSTEM"],
            ["USER", "OPERATOR", "USER", "SYSTEM", "USER", "AI", "SYSTEM"],
            ["USER", "AI", "USER", "SYSTEM", "OPERATOR", "USER", "SYSTEM", "USER", "SYSTEM"],
            ["USER", "OPERATOR", "USER", "SYSTEM", "AI", "USER", "SYSTEM", "USER", "SYSTEM"],
        ]:
            conversation = Conversation(user_id=user.id, mode=DialogMode.HUMAN_ACTIVE)
            session.add(conversation)
            await session.flush()
            ticket = Ticket(conversation_id=conversation.id, user_id=user.id,
                            assignee_id=operator.id, status=TicketStatus.OPEN,
                            sla_deadline=now + timedelta(minutes=15))
            session.add(ticket)
            await session.flush()
            pending = 0
            for sequence, author in enumerate(authors, 1):
                message = await MessageRepository().create(
                    session, conversation_id=conversation.id, sequence_no=sequence,
                    author_type=MessageAuthorType(author),
                    author_user_id=user.id if author == "USER" else None,
                    author_operator_id=operator.id if author == "OPERATOR" else None,
                    text="" if author == "USER" else author,
                    source_created_at=now - timedelta(minutes=sequence),
                )
                if author == "USER":
                    pending += 1
                    session.add(MessageAttachment(
                        conversation_id=conversation.id, message_id=message.id,
                        file_name="screen.png", mime_type="image/png", size_bytes=3,
                        storage_key=uuid.uuid4().hex,
                    ))
                    await session.flush()
                elif author in ("OPERATOR", "AI"):
                    pending = 0
                ids = [conversation.id]
                general = await MessageRepository().unread_counts(session, ids)
                queue = await TicketRepository().queue_unread_counts(session, ids)
                assert general == queue
                assert general.get(conversation.id, 0) == pending
            expected[str(ticket.id)] = pending
        await session.commit()

    engine = session_factory.kw["bind"]
    statements: list[str] = []

    def record(connection, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", record)
    try:
        async with operator_client(session_factory, operator) as client:
            response = await client.get("/api/v1/operator/queue")
            assert response.status_code == 200
            assert len(statements) == 6
            queue = response.json()["tickets"]
            history = await client.get("/api/v1/operator/tickets")
            assert history.status_code == 200
            assert {row["ticket_id"]: row["unread_from_user"] for row in queue} == expected
            assert {row["ticket_id"]: row["unread_from_user"]
                    for row in history.json()["tickets"]} == expected
            for offset in range(len(expected)):
                response = await client.get("/api/v1/operator/queue", params={
                    "limit": 1, "offset": offset,
                })
                assert response.status_code == 200
                row = response.json()["tickets"][0]
                assert row["unread_from_user"] == expected[row["ticket_id"]]
            for ticket_id in expected:
                read = await client.get(f"/api/v1/operator/tickets/{ticket_id}/messages")
                assert read.status_code == 200
            for path in ("/api/v1/operator/tickets", "/api/v1/operator/queue"):
                repeated = await client.get(path)
                assert repeated.status_code == 200
                assert {row["ticket_id"]: row["unread_from_user"]
                        for row in repeated.json()["tickets"]} == expected
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", record)


@pytest.mark.anyio
async def test_postgres_direct_ingress_system_sla_files_and_dedup(
    session_factory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    monkeypatch.setenv("FILES_DIR", str(tmp_path))
    monkeypatch.setenv("TAG_DIRECT_MODE", "false")
    get_settings.cache_clear()
    requests: list[str] = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request.url.path)
        if request.url.path == "/api/v4/users/user-counter":
            return httpx.Response(200, json={"username": "counter-user"})
        assert request.url.path == "/api/v4/files/file-counter"
        return httpx.Response(200, content=b"image")

    async def ingest(fields: dict[str, Any]) -> None:
        await ingest_direct_message(session_factory, fields)

    try:
        async with httpx.AsyncClient(
            base_url="https://tag.example.test", transport=httpx.MockTransport(handle),
        ) as http_client:
            listener = TagDirectListener(
                get_settings(), session_factory, ingest,
                me_user_id="bot-counter", http_client=http_client,
            )

            async def send(**overrides: Any) -> None:
                await listener._handle_frame(json.dumps({
                    "event": "posted", "data": posted(**overrides),
                }))

            await send(type="system_generic")
            async with session_factory() as session:
                assert await session.scalar(select(func.count()).select_from(Message)) == 0
                assert await session.scalar(select(func.count()).select_from(Ticket)) == 0
            assert requests == []
            await send()
            async with session_factory() as session:
                ticket = (await session.scalars(select(Ticket))).one()
                conversation = await session.get(Conversation, ticket.conversation_id)
                assert conversation is not None
                conversation.mode = DialogMode.HUMAN_ACTIVE
                ticket.status = TicketStatus.OPEN
                ticket.sla_deadline = datetime.now(UTC) + timedelta(minutes=5)
                operator = Operator(email="counter-ingress@example.test")
                session.add(operator)
                await session.flush()
                ticket.assignee_id = operator.id
                await session.commit()
                ticket_id = ticket.id
                conversation_id = conversation.id

            async def snapshot() -> tuple:
                async with session_factory() as session:
                    ticket = await session.get(Ticket, ticket_id)
                    conversation = await session.get(Conversation, conversation_id)
                    messages = list((await session.scalars(
                        select(Message).order_by(Message.sequence_no)
                    )).all())
                    general = await MessageRepository().unread_counts(session, [conversation_id])
                    queue = await TicketRepository().queue_unread_counts(session, [conversation_id])
                    assert general == queue
                    return (
                        [(m.id, m.sequence_no, m.author_type, m.text) for m in messages],
                        ticket.status, ticket.sla_deadline, ticket.sla_breached_at,
                        conversation.last_message_sequence, general.get(conversation_id, 0),
                        await session.scalar(select(func.count()).select_from(TicketStatusHistory)),
                    )

            before = await snapshot()
            assert before[5] == 1
            for post_type in SYSTEM_TYPES:
                await send(id=f"ignored-{post_type}", type=post_type, file_ids=["file-counter"])
            await send(id="own-post", user_id="bot-counter", file_ids=["file-counter"])
            assert await snapshot() == before
            assert requests == ["/api/v4/users/user-counter"]
            first = None
            for attempt in range(2):
                await send(
                    id="file-post", type="custom_support", message="", file_ids=["file-counter"],
                    metadata={"files": [{"id": "file-counter", "name": "screen.png"}]},
                )
                after = await snapshot()
                assert after[5] == 2
                assert len(after[0]) == len(before[0]) + 1
                if attempt == 0:
                    first = after
                else:
                    assert after == first
            async with session_factory() as session:
                attachments = list((await session.scalars(select(MessageAttachment))).all())
                assert len(attachments) == 1
                message = await session.get(Message, attachments[0].message_id)
                assert message.text == "" and message.author_type == MessageAuthorType.USER
                assert message.external_post_id == "file-post"
            async with operator_client(session_factory, operator) as client:
                for path in ("/api/v1/operator/queue", "/api/v1/operator/tickets"):
                    response = await client.get(path)
                    assert response.status_code == 200
                    assert response.json()["tickets"][0]["unread_from_user"] == 2
    finally:
        get_settings.cache_clear()
