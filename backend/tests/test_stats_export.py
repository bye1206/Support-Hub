"""Contract tests of the orchestrator stats export (tech doc v1.0, 2026-12-11):
outcome classification, window, keyset pagination, summary, bearer auth.
"""

import asyncio
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import get_settings
from app.main import create_app
from app.models import (
    Conversation,
    Operator,
    Ticket,
    TicketCompletionSnapshot,
    TicketHistoryKind,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
    User,
)
from tests.conftest import TEST_DB_URL
from tests.test_tag_ingress import api_deps as api_deps  # noqa: F401

TOKEN = "stats-test-token-123"
BASE = "/api/v1/integrations/stats"
AT = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
SF = async_sessionmaker[AsyncSession]


@pytest.fixture
def stats_env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("ORCHESTRATOR_STATS_TOKEN", TOKEN)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def client(stats_env, api_deps) -> Iterator[TestClient]:
    with TestClient(create_app(deps=api_deps)) as test_client:
        yield test_client


def auth(token: str = TOKEN) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def make_dialog(
    factory: SF, *, ai_chat_id: int, status: TicketStatus,
    reason: str | None = None, closed_at: datetime | None = None,
    assignee: bool = False, score: int | None = None,
    ad_login: str | None = None, at: datetime | None = None,
) -> uuid.UUID:
    async with factory() as session:
        operator = None
        if assignee:
            from sqlalchemy import select as sa_select

            operator = await session.scalar(
                sa_select(Operator).where(Operator.email == "ivanov@corp.test")
            )
            if operator is None:
                operator = Operator(
                    email="ivanov@corp.test",
                    display_name="Иванов Иван Иванович",
                )
                session.add(operator)
                await session.flush()
        user = User(
            display_name="Смирнова Анна Петровна",
            email="asmirnova@corp.test",
            ad_info={"login": ad_login} if ad_login else None,
        )
        session.add(user)
        await session.flush()
        conversation = Conversation(user_id=user.id, ai_chat_id=ai_chat_id)
        session.add(conversation)
        await session.flush()
        ticket = Ticket(
            conversation_id=conversation.id, user_id=user.id, status=status,
            assignee_id=operator.id if operator is not None else None,
        )
        if at is not None:
            ticket.created_at = at
            ticket.updated_at = at
        session.add(ticket)
        await session.flush()
        if reason is not None:
            event = TicketStatusHistory(
                ticket_id=ticket.id, kind=TicketHistoryKind.STATUS,
                from_status=TicketStatus.AI_PROCESSING, to_status=status,
                changed_at=closed_at,
            )
            session.add(event)
            await session.flush()
            session.add(TicketCompletionSnapshot(
                event_id=event.id, ticket_id=ticket.id, status=status,
                completed_at=closed_at, reason=reason, category_path=[],
            ))
        if score is not None:
            session.add(TicketRating(
                ticket_id=ticket.id, score=score, created_at=closed_at,
            ))
        await session.commit()
        return ticket.id


async def seed(factory: SF) -> None:
    base = AT
    await make_dialog(
        factory, ai_chat_id=101, status=TicketStatus.RESOLVED,
        reason="ai_resolved", closed_at=base, score=5, ad_login="asmirnova", at=base,
    )
    await make_dialog(
        factory, ai_chat_id=102, status=TicketStatus.RESOLVED,
        reason="ai_auto_resolved", closed_at=base + timedelta(minutes=10),
        score=4, ad_login="asmirnova", at=base + timedelta(minutes=10),
    )
    await make_dialog(
        factory, ai_chat_id=103, status=TicketStatus.RESOLVED,
        reason="operator_resolved", closed_at=base + timedelta(minutes=20),
        assignee=True, at=base + timedelta(minutes=20),
    )
    await make_dialog(
        factory, ai_chat_id=104, status=TicketStatus.RESOLVED,
        reason="session_timeout", closed_at=base + timedelta(minutes=30),
        at=base + timedelta(minutes=30),
    )
    await make_dialog(
        factory, ai_chat_id=777, status=TicketStatus.OPEN,
        assignee=True, at=base + timedelta(minutes=40),
    )
    await make_dialog(
        factory, ai_chat_id=105, status=TicketStatus.OPEN,
        at=base + timedelta(minutes=50),
    )
    await make_dialog(
        factory, ai_chat_id=106, status=TicketStatus.AI_PROCESSING,
        at=base + timedelta(minutes=60),
    )


def seeded() -> SF:
    engine = create_async_engine(TEST_DB_URL)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        asyncio.run(seed(factory))
    finally:
        asyncio.run(engine.dispose())
    return factory


def test_requires_bearer_token(client: TestClient) -> None:
    window = "from=2026-12-10T00:00:00%2B03:00&to=2026-12-11T00:00:00%2B03:00"
    assert client.get(f"{BASE}/dialog-statuses?{window}").status_code == 401
    assert client.get(
        f"{BASE}/dialog-statuses?{window}", headers=auth("nope")
    ).status_code == 401
    assert client.get(f"{BASE}/summary?{window}").status_code == 401


def test_rejects_bad_window_limit_and_cursor(client: TestClient) -> None:
    headers = auth()
    assert client.get(
        f"{BASE}/dialog-statuses?from=2026-12-11T00:00:00%2B03:00"
        f"&to=2026-12-10T00:00:00%2B03:00", headers=headers,
    ).status_code == 400
    assert client.get(
        f"{BASE}/dialog-statuses?from=2026-12-01T00:00:00Z"
        f"&to=2026-12-11T00:00:00Z&limit=0", headers=headers,
    ).status_code == 400
    assert client.get(
        f"{BASE}/dialog-statuses?from=2026-12-01T00:00:00Z"
        f"&to=2026-12-11T00:00:00Z&cursor=garbage", headers=headers,
    ).status_code == 400
    assert client.get(
        f"{BASE}/dialog-statuses?from=x&to=2026-12-11T00:00:00Z", headers=headers,
    ).status_code == 400


def test_dialog_statuses_classification_paging_and_summary(client: TestClient) -> None:
    seeded()
    query = "from=2026-12-10T00:00:00%2B03:00&to=2026-12-11T00:00:00%2B03:00"
    page1 = client.get(f"{BASE}/dialog-statuses?{query}&limit=4", headers=auth())
    assert page1.status_code == 200
    body = page1.json()
    assert [item["outcome"] for item in body["items"]] == [
        "resolved_bot_explicit", "resolved_bot_auto", "handoff_accepted", "other",
    ]
    assert body["next_cursor"] is not None
    by_conversation = {item["conversation_id"]: item for item in body["items"]}
    explicit = by_conversation[101]
    assert explicit["closed_at"] == "2026-12-10T12:00:00+00:00"
    assert explicit["user"] == {
        "login": "asmirnova", "email": "asmirnova@corp.test",
        "full_name": "Смирнова Анна Петровна",
    }
    assert explicit["operator"] is None
    assert explicit["rating"] == {"score": 5, "created_at": "2026-12-10T12:00:00+00:00"}
    assert by_conversation[102]["rating"]["score"] == 4
    closed_handoff = by_conversation[103]
    assert closed_handoff["closed_at"] == "2026-12-10T12:20:00+00:00"
    assert closed_handoff["operator"]["email"] == "ivanov@corp.test"
    assert closed_handoff["operator"]["full_name"] == "Иванов Иван Иванович"
    assert by_conversation[104]["outcome"] == "other"

    page2 = client.get(
        f"{BASE}/dialog-statuses?{query}&limit=4&cursor={body['next_cursor']}",
        headers=auth(),
    )
    assert page2.status_code == 200
    rest = page2.json()
    assert rest["next_cursor"] is None
    assert [item["outcome"] for item in rest["items"]] == [
        "handoff_accepted", "handoff_requested", "unfinished",
    ]
    open_accepted = rest["items"][0]
    assert open_accepted["conversation_id"] == 777
    assert open_accepted["closed_at"] is None  # open ticket with an assignee
    assert open_accepted["operator"]["full_name"] == "Иванов Иван Иванович"
    assert rest["items"][1]["conversation_id"] == 105
    assert rest["items"][2]["conversation_id"] == 106

    summary = client.get(f"{BASE}/summary?{query}", headers=auth())
    assert summary.status_code == 200
    data = summary.json()
    assert data["dialogs_total"] == 7
    assert data["by_outcome"] == {
        "resolved_bot_explicit": 1, "resolved_bot_auto": 1,
        "handoff_requested": 1, "handoff_accepted": 2,
        "unfinished": 1, "other": 1,
    }
    assert data["ratings"]["total"] == 2
    assert data["ratings"]["distribution"] == {"1": 0, "2": 0, "3": 0, "4": 1, "5": 1}


def test_window_filters_by_closure_time(client: TestClient) -> None:
    seeded()
    # Only the 12:00 UTC closure falls into [11:30, 12:05) UTC.
    query = "from=2026-12-10T11:30:00Z&to=2026-12-10T12:05:00Z"
    page = client.get(f"{BASE}/dialog-statuses?{query}", headers=auth())
    assert page.status_code == 200
    items = page.json()["items"]
    assert [item["outcome"] for item in items] == ["resolved_bot_explicit"]
