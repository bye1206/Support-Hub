import asyncio
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import asyncpg
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, select, update
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.operator import _notify_workspace, router
from app.auth.operators import require_operator
from app.errors import install_error_handlers
from app.models import (
    Conversation,
    DialogParticipant,
    Message,
    MessageAuthorType,
    Operator,
    Ticket,
    TicketStatus,
    User,
)
from app.models.base import Base
from app.repositories.tickets import TicketRepository
from tests.conftest import ADMIN_DSN


@pytest.fixture(autouse=True)
def clean_tables_between_tests() -> None:
    pass


@pytest.fixture(scope="session")
def test_db_url() -> Iterator[str]:
    name = f"support_hub_queue_{uuid.uuid4().hex}"
    url = ADMIN_DSN.rsplit("/", 1)[0] + "/" + name
    sqlalchemy_url = url.replace("postgresql://", "postgresql+asyncpg://", 1)

    created = False

    async def create() -> None:
        nonlocal created
        connection = await asyncpg.connect(ADMIN_DSN)
        try:
            await connection.execute(f'CREATE DATABASE "{name}"')
            created = True
        finally:
            await connection.close()
        engine = create_async_engine(sqlalchemy_url)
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
        yield sqlalchemy_url
    finally:
        if created:
            asyncio.run(drop())


@pytest.mark.anyio
async def test_active_queue_before_paging_exact_counts_and_history(test_db_url: str) -> None:
    engine = create_async_engine(test_db_url)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    now = datetime.now(UTC)
    async with factory() as session:
        me = Operator(email="queue-me@example.test")
        other = Operator(email="queue-other@example.test")
        user = User(display_name="Queue User")
        session.add_all([me, other, user])
        await session.flush()
        rows: list[Ticket] = []

        async def add(status: TicketStatus, assignee: uuid.UUID | None, count: int = 1,
                      terminal: bool = False) -> list[Ticket]:
            batch = []
            for _ in range(count):
                conversation = Conversation(
                    user_id=user.id, updated_at=now if terminal else now - timedelta(days=10)
                )
                session.add(conversation)
                await session.flush()
                ticket = Ticket(conversation_id=conversation.id, user_id=user.id,
                                status=status, assignee_id=assignee, created_at=now)
                session.add(ticket)
                batch.append(ticket)
            await session.flush()
            rows.extend(batch)
            return batch

        await add(TicketStatus.CLOSED, None, 220, terminal=True)
        await add(TicketStatus.RESOLVED, me.id, 30, terminal=True)
        working = await add(TicketStatus.OPEN, me.id, 210)
        await add(TicketStatus.NEW, me.id, 1)
        await add(TicketStatus.PENDING_USER, me.id, 2)
        own_ai = await add(TicketStatus.AI_PROCESSING, me.id)
        unassigned = await add(TicketStatus.NEW, None, 205)
        await add(TicketStatus.AI_PROCESSING, None, 2)
        invited = await add(TicketStatus.OPEN, other.id)
        invited_ai = await add(TicketStatus.AI_PROCESSING, other.id)
        left = await add(TicketStatus.OPEN, other.id)
        for ticket in [working[0], own_ai[0], unassigned[0], *invited, *invited_ai, left[0]]:
            session.add(DialogParticipant(
                conversation_id=ticket.conversation_id, operator_id=me.id,
                left_at=now if ticket == left[0] else None,
            ))
        await session.commit()

    app = FastAPI()
    install_error_handlers(app)
    app.include_router(router)
    app.state.deps = SimpleNamespace(db=SimpleNamespace(session_factory=factory))
    app.dependency_overrides[require_operator] = lambda: me
    statements: list[str] = []

    def record(connection, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", record)
    expected = {"working": 211, "waiting": 2, "invited": 3, "mine": 213,
                "mine_all": 216, "unassigned": 205, "ai": 4, "queue": 209}
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            response = await client.get("/api/v1/operator/queue", params={"limit": 50})
            assert response.status_code == 200
            first = response.json()
            assert first["counts"] == expected
            assert len(first["tickets"]) == 50
            assert first["has_more"] and first["next_offset"] == 50
            assert len(statements) == 6
            page_sql = next(sql for sql in statements if "LIMIT" in sql)
            assert page_sql.index("WHERE") < page_sql.index("LIMIT")
            assert "tickets.status NOT IN" in page_sql
            assert "tickets.assignee_id" in page_sql
            assert "tickets.id DESC" in page_sql
            assert "dialog_participants.left_at IS NULL" in statements[0]
            ids = [t["ticket_id"] for t in first["tickets"]]
            for offset in [50, 100, 150, 200]:
                page = (await client.get("/api/v1/operator/queue", params={
                    "limit": 50, "offset": offset,
                })).json()
                assert page["counts"] == expected
                ids.extend(t["ticket_id"] for t in page["tickets"])
            assert len(ids) == len(set(ids)) == 216
            assert not page["has_more"] and page["next_offset"] is None
            for tab, group, total in [("mine", "working", 211), ("mine", "waiting", 2),
                                      ("mine", "invited", 3), ("queue", "all", 209),
                                      ("queue", "unassigned", 205), ("queue", "ai", 4)]:
                page = (await client.get("/api/v1/operator/queue", params={
                    "tab": tab, "group": group, "limit": 100,
                })).json()
                assert page["counts"] == expected
                assert len(page["tickets"]) == min(total, 100)
                assert all(t["status"] not in ("CLOSED", "RESOLVED") for t in page["tickets"])
                if group == "invited":
                    assert {t["ticket_id"] for t in page["tickets"]} == {
                        str(t.id) for t in [unassigned[0], *invited, *invited_ai]
                    }
                    assert all(t["is_specialist"] for t in page["tickets"])
            empty = (await client.get("/api/v1/operator/queue?offset=9999")).json()
            assert empty["tickets"] == [] and empty["counts"] == expected
            for query in ["limit=101", "limit=0", "offset=-1", "tab=bad", "group=bad"]:
                assert (await client.get("/api/v1/operator/queue?" + query)).status_code == 422
            invalid = await client.get("/api/v1/operator/queue?tab=queue&group=invited")
            assert invalid.status_code == 422
            history = (await client.get("/api/v1/operator/tickets?limit=200")).json()
            assert len(history["tickets"]) == 200
            assert all(t["status"] in ("CLOSED", "RESOLVED") for t in history["tickets"])
            assert history["has_more"]
            repeat = (await client.get("/api/v1/operator/queue?limit=50")).json()
            assert [t["ticket_id"] for t in repeat["tickets"]] == ids[:50]
        async with factory() as session:
            with pytest.raises(ValueError):
                await TicketRepository().queue_page(session, operator_id=me.id, limit=1000)
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", record)
        await engine.dispose()


@pytest.mark.anyio
async def test_assignment_order_is_stable_and_queue_order_unchanged(test_db_url: str) -> None:
    engine = create_async_engine(test_db_url)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    repo = TicketRepository()
    base = datetime.now(UTC) - timedelta(days=3)
    try:
        async with factory() as session, session.begin():
            me = Operator(email="order-me@example.test")
            other = Operator(email="order-other@example.test")
            user = User(display_name="Order User")
            session.add_all([me, other, user])
            await session.flush()
            tickets = []
            for index, (status, owner) in enumerate((
                (TicketStatus.OPEN, me.id), (TicketStatus.PENDING_USER, me.id),
                (TicketStatus.OPEN, other.id), (TicketStatus.NEW, None),
                (TicketStatus.NEW, None),
            )):
                conversation = Conversation(
                    user_id=user.id, created_at=base + timedelta(hours=index),
                    updated_at=base + timedelta(hours=index),
                )
                session.add(conversation)
                await session.flush()
                ticket = Ticket(
                    conversation_id=conversation.id, user_id=user.id, status=status,
                    assignee_id=owner, created_at=base + timedelta(hours=index),
                    assigned_at=base + timedelta(hours=index) if owner else None,
                )
                session.add(ticket)
                tickets.append(ticket)
            await session.flush()
            session.add(DialogParticipant(
                conversation_id=tickets[2].conversation_id, operator_id=me.id,
            ))
            ids = [ticket.id for ticket in tickets]
            conversations = [ticket.conversation_id for ticket in tickets]

        async def page(tab: str = "mine", group: str = "all") -> list[uuid.UUID]:
            async with factory() as session:
                rows, _, _ = await repo.queue_page(
                    session, operator_id=me.id, tab=tab, group=group,
                )
                return [ticket.id for ticket in rows]

        assert await page() == [ids[1], ids[0], ids[2]]
        queue_before = await page("queue")
        assert queue_before == [ids[4], ids[3]]
        async with factory() as session, session.begin():
            await repo.set_assignee(session, ids[3], assignee_id=me.id)
        assert await page() == [ids[3], ids[1], ids[0], ids[2]]
        async with factory() as session, session.begin():
            stamp = await session.scalar(select(Ticket.assigned_at).where(Ticket.id == ids[3]))
            await repo.set_assignee(session, ids[3], assignee_id=me.id)
            assert await session.scalar(
                select(Ticket.assigned_at).where(Ticket.id == ids[3])
            ) == stamp
            session.add(Message(
                conversation_id=conversations[0], sequence_no=1,
                author_type=MessageAuthorType.USER, author_user_id=user.id,
                text="A new message on the older assignment",
            ))
            await session.execute(update(Conversation).where(
                Conversation.id == conversations[0]
            ).values(updated_at=datetime.now(UTC) + timedelta(days=1)))
            await session.execute(update(Ticket).where(
                Ticket.id == ids[0]
            ).values(status=TicketStatus.PENDING_USER))
        assert await page() == [ids[3], ids[1], ids[0], ids[2]]
        assert await page(group="waiting") == [ids[1], ids[0]]
        assert await page(group="working") == [ids[3]]
        assert await page(group="invited") == [ids[2]]
        assert await page("queue") == [ids[4]]
        async with factory() as session, session.begin():
            await repo.set_assignee(session, ids[0], assignee_id=other.id)
            assert await session.scalar(
                select(Ticket.assigned_at).where(Ticket.id == ids[0])
            ) is not None
            await repo.set_assignee(session, ids[0], assignee_id=me.id)
        assert await page() == [ids[0], ids[3], ids[1], ids[2]]
        async with factory() as session, session.begin():
            await repo.set_assignee(session, ids[0], assignee_id=None)
            assert await session.scalar(
                select(Ticket.assigned_at).where(Ticket.id == ids[0])
            ) is None
        assert await page() == [ids[3], ids[1], ids[2]]
        assert await page("queue") == [ids[0], ids[4]]
        async with factory() as session:
            assert (await session.scalar(select(Ticket.assigned_at).where(
                Ticket.id == ids[3]
            ))) is not None
    finally:
        await engine.dispose()


@pytest.mark.anyio
@pytest.mark.parametrize("tab,group", [
    ("mine", "all"), ("mine", "working"), ("mine", "waiting"), ("mine", "invited"),
    ("queue", "all"), ("queue", "unassigned"), ("queue", "ai"),
])
async def test_queue_sql_contract_without_database(tab: str, group: str) -> None:
    me = uuid.uuid4()
    session = AsyncMock()
    counts = dict.fromkeys(("working", "waiting", "invited", "unassigned", "ai"), 250)
    result = Mock()
    result.one.return_value = SimpleNamespace(_mapping=counts)
    session.execute.return_value = result
    page = [Ticket(id=uuid.uuid4()) for _ in range(51)]
    result = Mock()
    result.all.return_value = page
    session.scalars.return_value = result
    tickets, totals, more = await TicketRepository().queue_page(
        session, operator_id=me, tab=tab, group=group, limit=50, offset=200
    )
    assert tickets == page[:50] and more
    assert totals == {**counts, "mine": 500, "mine_all": 750, "queue": 500}
    session.execute.assert_awaited_once()
    session.scalars.assert_awaited_once()
    compiled = str(session.scalars.call_args.args[0].compile(
        dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
    ))
    assert compiled.index("WHERE") < compiled.index("LIMIT 51 OFFSET 200")
    assert "tickets.status NOT IN ('RESOLVED', 'CLOSED')" in compiled
    assert "tickets.id DESC" in compiled
    ordering = compiled.split(" ORDER BY ", 1)[1]
    if tab == "mine":
        assert str(me) in compiled
        if group == "invited":
            assert "tickets.assigned_at" not in ordering
        else:
            assert "coalesce(tickets.assigned_at, tickets.created_at)" in ordering
    else:
        assert "tickets.assigned_at" not in ordering
    if group in ("invited", "all") and tab == "mine":
        assert "EXISTS" in compiled and "dialog_participants.left_at IS NULL" in compiled
    if group == "unassigned":
        assert "tickets.assignee_id IS NULL" in compiled
        assert "tickets.status != 'AI_PROCESSING'" in compiled
    aggregate = str(session.execute.call_args.args[0].compile(dialect=postgresql.dialect()))
    assert "LIMIT" not in aggregate and "OFFSET" not in aggregate
    assert aggregate.count("count(*) FILTER") == 5


@pytest.mark.anyio
async def test_queue_auth_and_validation_without_database() -> None:
    app = FastAPI()
    install_error_handlers(app)
    app.include_router(router)
    session = AsyncMock()
    session.__aenter__.return_value = session
    app.state.deps = SimpleNamespace(db=SimpleNamespace(session_factory=lambda: session))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.get("/api/v1/operator/queue")).status_code == 401
        session.connection.assert_not_awaited()
        app.dependency_overrides[require_operator] = lambda: Operator(id=uuid.uuid4())
        for query in ["limit=101", "limit=0", "offset=-1", "tab=bad", "group=bad",
                      "tab=queue&group=invited", "tab=mine&group=ai"]:
            response = await client.get("/api/v1/operator/queue?" + query)
            assert response.status_code == 422
            assert response.json()["error"]["code"] == "VALIDATION_ERROR"
        session.execute.assert_not_awaited()
        session.scalars.assert_not_awaited()


@pytest.mark.anyio
async def test_queue_unread_scopes_both_message_scans_to_page() -> None:
    session = AsyncMock()
    conversation_id = uuid.uuid4()
    session.execute.return_value = [(conversation_id, 3)]
    counts = await TicketRepository().queue_unread_counts(session, [conversation_id])
    assert counts == {conversation_id: 3}
    session.execute.assert_awaited_once()
    compiled = str(session.execute.call_args.args[0].compile(
        dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
    ))
    assert compiled.count(str(conversation_id)) == 2
    assert "'OPERATOR', 'AI'" in compiled
    assert "sequence_no > coalesce" in compiled
    session.reset_mock()
    assert await TicketRepository().queue_unread_counts(session, []) == {}
    session.execute.assert_not_awaited()


@pytest.mark.anyio
async def test_notify_workspace_timeout_and_failure(caplog) -> None:
    async def hang(payload: str) -> None:
        await asyncio.sleep(60)

    redis = SimpleNamespace(publish_event=hang)
    request = SimpleNamespace(app=SimpleNamespace(
        state=SimpleNamespace(deps=SimpleNamespace(redis=redis))
    ))
    await asyncio.wait_for(_notify_workspace(request), timeout=2)
    assert "Workspace notification timed out" in caplog.text
    redis.publish_event = AsyncMock(side_effect=RuntimeError("private backend detail"))
    await _notify_workspace(request)
    assert "Workspace notification failed" in caplog.text
    assert "private backend detail" not in caplog.text
