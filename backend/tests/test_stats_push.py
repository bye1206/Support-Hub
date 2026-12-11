"""Push of dialog status snapshots to the orchestrator dashboard (tech doc
v1.1 §6, 2026-12-11): emission hooks register a full-snapshot outbox event
in the caller's transaction; every emission bumps Ticket.updated_at (DB
clock) so each snapshot is strictly newer than the previous one for the
same dialog — their recency-based upsert never drops a change; the worker
delivers by POST and retries non-2xx/network errors through the outbox
backoff; an unconfigured endpoint keeps events queued instead of dropping.
"""

import asyncio
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import get_settings
from app.models import (
    OutboxEvent,
    Ticket,
    TicketCompletionSnapshot,
    TicketHistoryKind,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
    User,
)
from app.repositories.stats_export import StatsExportRepository
from app.services.stats_push import EVENT_TYPE, emit_dialog_event
from app.worker.tasks import _deliver_stats_push
from tests.conftest import TEST_DB_URL

SF = async_sessionmaker[AsyncSession]
AT = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)


def run_tx(coro_fn, *, commit: bool = True):
    """Run the coroutine on a fresh engine/loop, like the API services do."""

    async def _inner():
        engine = create_async_engine(TEST_DB_URL)
        f = async_sessionmaker(engine, expire_on_commit=False)
        try:
            async with f() as session:
                if commit:
                    async with session.begin():
                        return await coro_fn(session)
                return await coro_fn(session)
        finally:
            await engine.dispose()

    return asyncio.run(_inner())


def run_read(coro_fn):  # type: ignore[no-untyped-def]

    async def _inner():  # type: ignore[no-untyped-def]
        engine = create_async_engine(TEST_DB_URL)
        f = async_sessionmaker(engine, expire_on_commit=False)
        try:
            async with f() as session:
                return await coro_fn(session)
        finally:
            await engine.dispose()

    return asyncio.run(_inner())


def outbox_events() -> list[OutboxEvent]:
    async def read(session: AsyncSession) -> list[OutboxEvent]:
        return list((await session.execute(
            select(OutboxEvent)
            .where(OutboxEvent.event_type == EVENT_TYPE)
            .order_by(OutboxEvent.created_at)
        )).scalars())

    return run_read(read)


async def make_dialog(session: AsyncSession, *, status: TicketStatus) -> Ticket:
    from app.models import Conversation

    user = User(display_name="Anna Smirnova", email="asmirnova@corp.test")
    session.add(user)
    await session.flush()
    conversation = Conversation(user_id=user.id, ai_chat_id=900)
    session.add(conversation)
    await session.flush()
    ticket = Ticket(conversation_id=conversation.id, user_id=user.id, status=status)
    session.add(ticket)
    await session.flush()
    return ticket


async def _seed_closed(session: AsyncSession) -> uuid.UUID:
    """A dialog closed by the explicit AI resolution (snapshot captured)."""
    ticket = await make_dialog(session, status=TicketStatus.RESOLVED)
    event = TicketStatusHistory(
        ticket_id=ticket.id, kind=TicketHistoryKind.STATUS,
        from_status=TicketStatus.AI_PROCESSING, to_status=TicketStatus.RESOLVED,
        changed_at=AT,
    )
    session.add(event)
    await session.flush()
    session.add(TicketCompletionSnapshot(
        event_id=event.id, ticket_id=ticket.id, status=TicketStatus.RESOLVED,
        completed_at=AT, reason="ai_resolved", category_path=[],
    ))
    return ticket.id


def test_emit_open_dialog_registers_snapshot_and_bumps_updated_at() -> None:
    ticket = run_tx(lambda s: make_dialog(s, status=TicketStatus.AI_PROCESSING))
    run_tx(lambda s: emit_dialog_event(s, ticket.id))
    events = outbox_events()
    assert len(events) == 1
    item = events[0].payload["item"]
    assert item["ticket_id"] == str(ticket.id)
    assert item["outcome"] == "unfinished"
    assert item["closed_at"] is None
    assert item["user"]["email"] == "asmirnova@corp.test"
    # The bump is real (DB row) and the snapshot carries it, so their
    # updated_at-recency upsert accepts the snapshot.
    row_updated_at = run_read(lambda s: s.get(Ticket, ticket.id)).updated_at
    assert row_updated_at > AT
    assert item["updated_at"] == row_updated_at.isoformat()


def test_emit_always_bumps_even_terminal_ticket() -> None:
    """A closed dialog re-emitted without changes still gets a strictly
    newer updated_at (the DB row is bumped); this is what keeps their
    recency-based upsert monotonic."""
    ticket_id = run_tx(_seed_closed)
    run_tx(lambda s: emit_dialog_event(s, ticket_id))
    row = run_read(lambda s: s.get(Ticket, ticket_id))
    assert row.updated_at > AT
    item = outbox_events()[0].payload["item"]
    assert item["updated_at"] == row.updated_at.isoformat()
    assert item["closed_at"] == AT.isoformat()


def test_rating_on_closed_dialog_is_strictly_newer() -> None:
    """Regression (tech doc v1.1 §6): the closure snapshot carries
    updated_at = closed_at; a rating added later must produce a snapshot
    with a STRICTLY newer updated_at, otherwise the receiver's
    "apply only if newer" upsert silently drops the rating."""
    ticket_id = run_tx(_seed_closed)
    run_tx(lambda s: emit_dialog_event(s, ticket_id))

    async def add_rating(session: AsyncSession) -> None:
        session.add(TicketRating(ticket_id=ticket_id, score=5))
        await emit_dialog_event(session, ticket_id)

    run_tx(add_rating)
    events = outbox_events()
    assert len(events) == 2
    first = events[0].payload["item"]
    second = events[1].payload["item"]
    assert first["rating"] is None
    assert first["updated_at"] > AT.isoformat()
    rating = second["rating"]
    assert rating["score"] == 5
    assert rating["created_at"] is not None
    assert second["closed_at"] == AT.isoformat()
    assert second["updated_at"] > first["updated_at"]


def test_snapshot_for_ticket_matches_item() -> None:
    ticket = run_tx(lambda s: make_dialog(s, status=TicketStatus.OPEN))

    async def read(session: AsyncSession, tid: uuid.UUID) -> dict | None:
        return await StatsExportRepository().snapshot_for_ticket(session, tid)

    item = run_read(lambda s: read(s, ticket.id))
    assert item is not None
    assert item["ticket_id"] == str(ticket.id)
    assert item["outcome"] == "handoff_requested"
    missing_id = run_read(lambda s: read(s, uuid.uuid4()))
    assert missing_id is None


class _FakeResponse:
    def __init__(self, status_code: int) -> None:
        self.status_code = status_code
        self.text = "boom" if status_code >= 300 else ""

    def raise_for_status(self) -> None:  # pragma: no cover - unused
        pass


class _FakeClient:
    last_request: tuple[str, dict, dict] | None = None
    next_status = 200
    calls = 0

    def __init__(self, **kwargs) -> None:  # type: ignore[no-untyped-def]
        pass

    async def __aenter__(self):  # type: ignore[no-untyped-def]
        return self

    async def __aexit__(self, *args) -> None:  # type: ignore[no-untyped-def]
        pass

    async def post(self, url: str, *, json: dict, headers: dict):  # type: ignore[no-untyped-def]
        _FakeClient.calls += 1
        _FakeClient.last_request = (url, json, headers)
        return _FakeResponse(_FakeClient.next_status)


@pytest.fixture
def push_env(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("STATS_PUSH_URL", "https://rag-dash.corp.tander.ru/api/sh/dialog-event")
    monkeypatch.setenv("STATS_PUSH_TOKEN", "their-secret-token")
    monkeypatch.setattr("httpx.AsyncClient", _FakeClient)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()
    _FakeClient.calls = 0
    _FakeClient.next_status = 200
    _FakeClient.last_request = None


def _stats_event() -> OutboxEvent:
    return OutboxEvent(
        event_type=EVENT_TYPE,
        aggregate_type="ticket",
        aggregate_id=uuid.UUID(int=1),
        idempotency_key="stats:1:abc",
        payload={"item": {"ticket_id": str(uuid.UUID(int=1)), "outcome": "unfinished"}},
    )


def test_push_delivery_posts_bearer_snapshot(push_env) -> None:
    asyncio.run(_deliver_stats_push({}, _stats_event()))
    assert _FakeClient.calls == 1
    url, json, headers = _FakeClient.last_request  # type: ignore[misc]
    assert url == "https://rag-dash.corp.tander.ru/api/sh/dialog-event"
    assert headers["Authorization"] == "Bearer their-secret-token"
    assert json["outcome"] == "unfinished"


def test_push_delivery_retry_on_error(push_env) -> None:
    _FakeClient.next_status = 503
    with pytest.raises(RuntimeError, match="HTTP 503"):
        asyncio.run(_deliver_stats_push({}, _stats_event()))


def test_push_delivery_without_config_keeps_event_queued(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STATS_PUSH_URL", "")
    monkeypatch.setattr("httpx.AsyncClient", _FakeClient)
    get_settings.cache_clear()
    try:
        with pytest.raises(RuntimeError, match="not configured"):
            asyncio.run(_deliver_stats_push({}, _stats_event()))
    finally:
        get_settings.cache_clear()
    assert _FakeClient.calls == 0


def test_push_delivery_network_error_retries(push_env) -> None:
    class _BrokenClient(_FakeClient):
        async def post(self, url, *, json, headers):  # type: ignore[no-untyped-def]
            raise ConnectionError("peer unreachable")

    import httpx as httpx_module

    httpx_module.AsyncClient = _BrokenClient  # type: ignore[misc]
    with pytest.raises(ConnectionError):
        asyncio.run(_deliver_stats_push({}, _stats_event()))
