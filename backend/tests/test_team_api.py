import json
import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.infra.container import Dependencies
from app.models import (
    AuditLog,
    Conversation,
    Message,
    Operator,
    OperatorPresenceLog,
    OperatorRole,
    OutboxEvent,
    PresenceStatus,
    Tag,
    Ticket,
    TicketHistoryKind,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
    TicketTag,
    User,
    UserIdentity,
)
from tests.test_operator_api import api_deps as api_deps
from tests.test_operator_api import client as client
from tests.test_operator_api import headers
from tests.test_operator_api import operator_env as operator_env

BASE = "/api/v1/operator/team"
AT = datetime(2026, 1, 14, 21, tzinfo=UTC)


async def make_ticket(
    session: AsyncSession,
    user: User,
    assignee: Operator | None,
    *,
    status: TicketStatus = TicketStatus.OPEN,
    created: datetime = AT,
    updated: datetime = AT,
    activity: datetime = AT,
) -> Ticket:
    conversation = Conversation(user_id=user.id, updated_at=activity)
    session.add(conversation)
    await session.flush()
    ticket = Ticket(
        conversation_id=conversation.id,
        user_id=user.id,
        assignee_id=assignee.id if assignee else None,
        status=status,
        created_at=created,
        updated_at=updated,
    )
    session.add(ticket)
    await session.flush()
    return ticket


def get(client: TestClient, path: str = "/overview", **params: Any) -> dict[str, Any]:
    response = client.get(BASE + path, params=params, headers=headers())
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.anyio
async def test_auth_roles_presence_self_disabled_and_legacy(
    client: TestClient,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    actor_id = uuid.UUID(client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"])
    async with session_factory() as session:
        others = [
            Operator(email=f"{status}@test.local", role=role, presence_status=status)
            for status, role in zip(
                PresenceStatus, [*OperatorRole, OperatorRole.OPERATOR], strict=True
            )
        ]
        disabled = Operator(email="disabled@test.local", is_active=False)
        session.add_all([*others, disabled])
        await session.commit()
    rows = get(client)
    assert rows["limit"] == 25 and rows["offset"] == 0 and rows["total"] == 4
    assert {r["operator"]["operator_id"] for r in rows["items"]} == {
        str(actor_id),
        *(str(op.id) for op in others[:-1]),
    }
    assert {r["operator"]["role"] for r in rows["items"]} == {r.value for r in OperatorRole}
    order = [
        (
            (r["operator"]["display_name"] or r["operator"]["email"]).lower(),
            r["operator"]["operator_id"],
        )
        for r in rows["items"]
    ]
    assert order == sorted(order)
    assert all(
        r["tickets"] == {"items": [], "total": 0, "limit": 20, "offset": 0, "has_more": False}
        for r in rows["items"]
    )
    assert get(client, include_offline=True)["total"] == 5
    assert get(client, operator_id=str(others[-1].id))["items"] == []
    offline = get(client, operator_id=str(others[-1].id), include_offline=True)["items"][0]
    assert offline["operator"]["presence_status"] == "OFFLINE"
    assert offline["operator"]["display_name"] is None
    assert offline["operator"]["avg_rating"] is None
    assert offline["operator"]["ratings_count"] == 0
    legacy = client.get(BASE, headers=headers()).json()
    assert "team" in legacy and len(legacy["team"]) == 5 and "items" not in legacy
    assert get(client, operator_id=str(disabled.id), include_offline=True)["total"] == 0
    assert get(client, f"/{disabled.id}/stats")["ratings_count"] == 0
    assert get(client, f"/{disabled.id}/reviews")["items"] == []
    paths = ["/overview", f"/{others[0].id}/stats", f"/{others[0].id}/reviews"]
    for path in paths:
        assert client.get(BASE + path).status_code == 401
        assert client.get(BASE + path, headers=headers(token="wrong")).status_code == 401
    assert client.get("/api/v1/admin/operators", headers=headers()).status_code == 403
    assert (
        client.patch(
            f"/api/v1/admin/operators/{actor_id}/role", headers=headers(), json={"role": "ADMIN"}
        ).status_code
        == 403
    )
    for suffix in ("stats", "reviews"):
        assert client.get(BASE + f"/{uuid.uuid4()}/{suffix}", headers=headers()).status_code == 404
    async with session_factory() as session:
        actor = await session.get(Operator, actor_id)
        assert actor is not None and actor.role == OperatorRole.OPERATOR
        actor.is_active = False
        await session.commit()
    for path in paths:
        assert client.get(BASE + path, headers=headers()).status_code == 403


@pytest.mark.anyio
async def test_overview_active_filter_independent_pages_order_search_and_bounded_queries(
    client: TestClient,
    session_factory: async_sessionmaker[AsyncSession],
    api_deps: Dependencies,
) -> None:
    client.get("/api/v1/operator/me", headers=headers())
    expected: dict[str, list[str]] = {}
    async with session_factory() as session:
        user = User(display_name="Tag Name", ad_info={"full_name": "AD Name", "login": "ad.login"})
        operators = [
            Operator(email=f"batch{index}@test.local", display_name="Batch Same")
            for index in range(3)
        ]
        tag = Tag(name="VPN")
        session.add_all([user, *operators, tag])
        await session.flush()
        for op in operators:
            active = []
            for index in range(7):
                ticket = await make_ticket(
                    session,
                    user,
                    op,
                    status=list(TicketStatus)[index % 4],
                    created=AT + timedelta(seconds=index // 2),
                    activity=AT + timedelta(minutes=index // 4),
                )
                active.append((index // 4, index // 2, ticket.id))
                session.add(TicketTag(ticket_id=ticket.id, tag_id=tag.id))
            expected[str(op.id)] = [str(t[2]) for t in sorted(active, reverse=True)]
            for index in range(55):
                await make_ticket(
                    session,
                    user,
                    op,
                    status=TicketStatus.CLOSED if index % 2 else TicketStatus.RESOLVED,
                    activity=AT + timedelta(days=10),
                )
        await make_ticket(session, user, None)
        await session.commit()
    statements: list[str] = []

    def capture(*args: Any) -> None:
        statements.append(args[2])

    event.listen(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    try:
        one = get(client, search="bAtCh", limit=1, tickets_limit=2)
        one_queries = len(statements)
        statements.clear()
        all_ops = get(client, search="BATCH", limit=100, tickets_limit=2)
        assert len(statements) == one_queries
        assert len(statements) <= 8
        assert any("row_number() OVER (PARTITION BY tickets.assignee_id" in s for s in statements)
        assert any("NOT IN" in s and "row_number()" in s for s in statements)
    finally:
        event.remove(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    sorted_ops = sorted(expected)
    assert [r["operator"]["operator_id"] for r in all_ops["items"]] == sorted_ops
    assert one["has_more"] and one["total"] == 3
    assert one["items"] == all_ops["items"][:1]
    last_op = get(client, search="batch", limit=1, offset=2, tickets_limit=2)
    assert not last_op["has_more"] and last_op["items"] == all_ops["items"][2:]
    assert get(client, search="batch", offset=100)["total"] == 3
    assert get(client, search="batch", offset=100)["items"] == []
    assert get(client, search="%_")["total"] == 0
    assert get(client, search="BATCH1@TEST")["total"] == 1
    assert get(client, search="no match")["total"] == 0
    for row in all_ops["items"]:
        op = row["operator"]
        assert op["open_tickets"] == 7
        assert set(op) == {
            "operator_id",
            "display_name",
            "email",
            "role",
            "presence_status",
            "presence_since",
            "open_tickets",
            "max_active_tickets",
            "avg_rating",
            "ratings_count",
        }
        found = []
        for offset in (0, 2, 4, 6, 8):
            page = get(
                client,
                operator_id=op["operator_id"],
                include_offline=True,
                tickets_offset=offset,
                tickets_limit=2,
            )["items"][0]["tickets"]
            assert page["total"] == 7 and page["offset"] == offset
            assert page["has_more"] == (offset < 6)
            found.extend(item["ticket_id"] for item in page["items"])
        assert found == expected[op["operator_id"]]
        ticket = row["tickets"]["items"][0]
        assert ticket["user_name"] == "AD Name" and ticket["user_login"] == "ad.login"
        assert ticket["tags"] == ["VPN"] and ticket["sla_deadline"] is None
        assert ticket["sla_breached_at"] is None
        assert ticket["pending_assignee_id"] is None and ticket["pending_assignee_name"] is None
        assert set(ticket) == {
            "ticket_id",
            "conversation_id",
            "user_id",
            "user_name",
            "user_login",
            "status",
            "priority",
            "pending_assignee_id",
            "pending_assignee_name",
            "tags",
            "created_at",
            "updated_at",
            "last_activity_at",
            "sla_deadline",
            "sla_breached_at",
        }
    assert get(client, search="batch", limit=100, tickets_limit=2) == all_ops
    next_rows = get(client, search="batch", tickets_offset=2, tickets_limit=2)["items"]
    for row in next_rows:
        assert [item["ticket_id"] for item in row["tickets"]["items"]] == (
            expected[row["operator"]["operator_id"]][2:4]
        )
        assert row["tickets"]["total"] == 7 and row["tickets"]["has_more"]


@pytest.mark.anyio
async def test_overview_pending_assignees_are_page_scoped_batched_and_read_only(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession],
    api_deps: Dependencies, monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor_id = uuid.UUID(client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"])
    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(
        return_value=json.dumps({"operator_id": str(actor_id)}),
    ), raising=False)
    async with session_factory() as session:
        senders = [Operator(email=f"sender{index}@test", display_name="Sender",
                            max_active_tickets=10) for index in range(50)]
        recipients = [Operator(email=f"recipient{index}@test", is_active=index % 2 == 0,
                               presence_status=PresenceStatus.OFFLINE,
                               display_name=f"Recipient {index}" if index % 2 else None)
                      for index in range(50)]
        hidden = Operator(email="hidden@test", is_active=False)
        user = User(display_name="Pending")
        session.add_all([*senders, *recipients, hidden, user])
        await session.flush()
        expected = {}
        for sender, recipient in zip(senders, recipients, strict=True):
            latest = await make_ticket(session, user, sender, activity=AT + timedelta(minutes=2))
            latest.pending_assignee_id = recipient.id
            older = await make_ticket(session, user, sender, activity=AT + timedelta(minutes=1))
            older.pending_assignee_id = hidden.id
            await make_ticket(session, user, sender)
            expected[str(sender.id)] = (
                str(recipient.id), recipient.display_name or recipient.email,
            )
        await session.commit()
    statements: list[tuple[str, Any]] = []

    def capture(*args: Any) -> None:
        statements.append((args[2], args[3]))

    def pending_queries() -> list[tuple[str, Any]]:
        return [(sql, params) for sql, params in statements if sql.startswith(
            "SELECT operators.id, operators.display_name, operators.email \n",
        )]

    engine = api_deps.db._engine.sync_engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        query_counts = []
        for limit in (1, 50):
            statements.clear()
            page = get(client, search="sender", limit=limit, tickets_limit=1)
            query_counts.append(len(statements))
            assert len(page["items"]) == limit and page["total"] == 50
            assert all(sql.lstrip().startswith("SELECT") for sql, _ in statements)
            lookups = pending_queries()
            assert len(lookups) == 1
            returned_ids = set()
            for row in page["items"]:
                operator = row["operator"]
                assert operator["open_tickets"] == row["tickets"]["total"] == 3
                assert operator["max_active_tickets"] == 10
                assert operator["ratings_count"] == 0 and operator["avg_rating"] is None
                assert row["tickets"]["has_more"]
                ticket = row["tickets"]["items"][0]
                assert (ticket["pending_assignee_id"], ticket["pending_assignee_name"]) == expected[
                    operator["operator_id"]
                ]
                returned_ids.add(uuid.UUID(ticket["pending_assignee_id"]))
            assert set(lookups[0][1]) == returned_ids
            assert hidden.id not in returned_ids
        assert query_counts[0] == query_counts[1]
        statements.clear()
        second = get(client, search="sender", limit=50, tickets_limit=1, tickets_offset=1)
        assert len(pending_queries()) == 1 and set(pending_queries()[0][1]) == {hidden.id}
        for row in second["items"]:
            ticket = row["tickets"]["items"][0]
            assert ticket["pending_assignee_id"] == str(hidden.id)
            assert ticket["pending_assignee_name"] == hidden.email
            assert row["tickets"]["total"] == 3
        for offset in (2, 3):
            statements.clear()
            page = get(client, search="sender", limit=50, tickets_limit=1, tickets_offset=offset)
            assert pending_queries() == []
            for row in page["items"]:
                assert row["tickets"]["total"] == 3
                for ticket in row["tickets"]["items"]:
                    assert ticket["pending_assignee_id"] is None
                    assert ticket["pending_assignee_name"] is None
    finally:
        event.remove(engine, "before_cursor_execute", capture)


@pytest.mark.parametrize(
    "params",
    [
        {"period": "week"},
        {"period": ""},
        {"period": "day"},
        {"period": "month"},
        {"date": "2026-01-15"},
        {"month": "2026-01"},
        {"date": ""},
        {"period": "day", "date": "2026-01-15", "month": "2026-01"},
        {"period": "day", "date": "2026-01-15", "month": ""},
        {"period": "month", "month": "2026-01", "date": "2026-01-15"},
        {"period": "day", "date": "2026-02-30"},
        {"period": "day", "date": "2026-1-15"},
        {"period": "day", "date": "20260115"},
        {"period": "day", "date": "2026-01-15T00:00:00Z"},
        {"period": "month", "month": "2026-1"},
        {"period": "month", "month": "2026-13"},
        {"period": "day", "date": "9999-12-31"},
        {"period": "month", "month": "9999-12"},
    ],
)
def test_strict_period_validation(client: TestClient, params: dict[str, str]) -> None:
    for suffix in ("stats", "reviews"):
        response = client.get(BASE + f"/{uuid.uuid4()}/{suffix}", params=params, headers=headers())
        assert response.status_code == 422, response.text
        assert "error" in response.json()


@pytest.mark.parametrize(
    "params",
    [
        {"limit": 0},
        {"limit": 101},
        {"offset": -1},
        {"tickets_limit": 0},
        {"tickets_limit": 101},
        {"tickets_offset": -1},
        {"operator_id": "bad"},
    ],
)
def test_overview_validation(client: TestClient, params: dict[str, Any]) -> None:
    assert client.get(BASE + "/overview", params=params, headers=headers()).status_code == 422


@pytest.mark.parametrize(
    "params",
    [
        {"limit": 0},
        {"limit": 101},
        {"offset": -1},
        {"max_score": 0},
        {"max_score": 6},
    ],
)
def test_reviews_validation(client: TestClient, params: dict[str, int]) -> None:
    assert (
        client.get(BASE + f"/{uuid.uuid4()}/reviews", params=params, headers=headers()).status_code
        == 422
    )


@pytest.mark.anyio
async def test_stats_moscow_attribution_sql_aggregates_and_presence(
    client: TestClient,
    session_factory: async_sessionmaker[AsyncSession],
    api_deps: Dependencies,
) -> None:
    async with session_factory() as session:
        op = Operator(
            email="historical@test.local",
            is_active=False,
            presence_status=PresenceStatus.BREAK,
            presence_since=AT + timedelta(hours=12),
        )
        other = Operator(email="other@test.local", presence_since=AT)
        user = User(display_name="User")
        session.add_all([op, other, user])
        await session.flush()
        before = AT - timedelta(microseconds=1)
        after = AT + timedelta(days=1)
        for status, updated in [
            (TicketStatus.CLOSED, AT),
            (TicketStatus.RESOLVED, after),
            (TicketStatus.CLOSED, before),
            (TicketStatus.OPEN, AT),
        ]:
            await make_ticket(session, user, op, status=status, updated=updated)
        for score, at, review in [
            (1, before, "old"),
            (2, AT, "full"),
            (5, after - timedelta(microseconds=1), None),
            (4, after, "next"),
        ]:
            ticket = await make_ticket(session, user, other, status=TicketStatus.CLOSED)
            session.add(
                TicketRating(
                    ticket_id=ticket.id,
                    operator_id=op.id,
                    score=score,
                    created_at=at,
                    review_text=review,
                    reviewed_at=after,
                )
            )
        own_ticket = await make_ticket(
            session,
            user,
            op,
            status=TicketStatus.CLOSED,
            updated=AT.astimezone(timezone(timedelta(hours=3))),
        )
        session.add(
            TicketRating(ticket_id=own_ticket.id, operator_id=other.id, score=1, created_at=AT)
        )
        for at in (before, AT, after - timedelta(microseconds=1), after):
            session.add(
                TicketStatusHistory(
                    ticket_id=own_ticket.id, kind=TicketHistoryKind.SLA_BREACHED, changed_at=at
                )
            )
        session.add(
            TicketStatusHistory(
                ticket_id=ticket.id, kind=TicketHistoryKind.SLA_BREACHED, changed_at=AT
            )
        )
        session.add(
            TicketStatusHistory(
                ticket_id=own_ticket.id, kind=TicketHistoryKind.STATUS, changed_at=AT
            )
        )
        for status, start, end in [
            ("ACTIVE", AT - timedelta(hours=2), AT + timedelta(hours=2)),
            ("LUNCH", AT + timedelta(hours=2), AT + timedelta(hours=3)),
            ("OFFLINE", AT + timedelta(hours=3), AT + timedelta(hours=12)),
            ("ACTIVE", AT - timedelta(days=2), AT - timedelta(days=1)),
        ]:
            session.add(
                OperatorPresenceLog(
                    operator_id=op.id, status=status, started_at=start, ended_at=end
                )
            )
        session.add(
            OperatorPresenceLog(
                operator_id=other.id, status="ACTIVE", started_at=AT, ended_at=after
            )
        )
        await session.commit()
    statements: list[str] = []

    def capture(*args: Any) -> None:
        statements.append(args[2])

    event.listen(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    try:
        day = get(client, f"/{op.id}/stats", period="day", date="2026-01-15")
    finally:
        event.remove(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    assert day == {
        "operator_id": str(op.id),
        "period": {
            "period": "day",
            "from": AT.isoformat(),
            "to": after.isoformat(),
            "timezone": "UTC+3",
        },
        "chats": 2,
        "avg_rating": 3.5,
        "ratings_count": 2,
        "reviews_count": 1,
        "sla_breached": 2,
        "presence_seconds": {"ACTIVE": 7200, "LUNCH": 3600, "OFFLINE": 32400, "BREAK": 43200},
    }
    historical_reviews = get(client, f"/{op.id}/reviews", period="day", date="2026-01-15")
    assert historical_reviews["total"] == 2
    assert [r["score"] for r in historical_reviews["items"]] == [5, 2]
    assert get(client, f"/{other.id}/reviews")["total"] == 1
    rating_queries = [s for s in statements if "FROM ticket_ratings" in s]
    assert (
        len(rating_queries) == 1 and "avg(" in rating_queries[0] and "count(" in rating_queries[0]
    )
    presence_queries = [s for s in statements if "FROM operator_presence_log" in s]
    assert len(presence_queries) == 1 and "sum(" in presence_queries[0]
    month = get(client, f"/{op.id}/stats", period="month", month="2026-01")
    assert month["chats"] == 4 and month["ratings_count"] == 4 and month["reviews_count"] == 3
    assert month["avg_rating"] == 3 and month["sla_breached"] == 4
    all_time = get(client, f"/{op.id}/stats")
    assert all_time["period"] == {"period": "all", "from": None, "to": None, "timezone": "UTC+3"}
    assert all_time["ratings_count"] == 4 and all_time["chats"] == 4
    future = get(client, f"/{op.id}/stats", period="month", month="2099-12")
    assert future["chats"] == 0 and future["avg_rating"] is None
    assert future["presence_seconds"] == {status.value: 0 for status in PresenceStatus}
    assert future["period"]["to"] == "2099-12-31T21:00:00+00:00"
    leap = get(client, f"/{op.id}/stats", period="month", month="2024-02")
    assert leap["period"]["to"] == "2024-02-29T21:00:00+00:00"


@pytest.mark.anyio
async def test_reviews_full_text_all_ratings_stable_pages_nullable_and_no_writes(
    client: TestClient,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    actor_id = uuid.UUID(client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"])
    full_text = "Полный отзыв\n" * 2000
    async with session_factory() as session:
        op = await session.get(Operator, actor_id)
        assert op is not None
        other = Operator(email="new.assignee@test.local")
        user = User(display_name="", ad_info=None)
        identity_user = User(display_name="Profile")
        session.add_all([other, user, identity_user])
        await session.flush()
        session.add(
            UserIdentity(
                user_id=identity_user.id,
                channel_type="tag",
                external_user_id="tag1",
                external_user_name="tag.login",
            )
        )
        ratings = []
        for index in range(23):
            ticket = await make_ticket(session, user if index else identity_user, other)
            rating = TicketRating(
                ticket_id=ticket.id,
                operator_id=op.id,
                score=index % 5 + 1,
                created_at=AT,
                review_text=full_text if index == 0 else None,
                reviewed_at=AT + timedelta(days=2) if index == 0 else None,
            )
            session.add(rating)
            ratings.append(rating)
        await session.flush()
        await session.commit()
        expected = [str(r.id) for r in sorted(ratings, key=lambda r: r.id, reverse=True)]
        counts = [
            await session.scalar(select(func.count()).select_from(model))
            for model in (Message, OutboxEvent, AuditLog, OperatorPresenceLog)
        ]
    path = f"/{actor_id}/reviews"
    first = get(client, path)
    assert first["limit"] == 20 and first["offset"] == 0 and first["total"] == 23
    assert first["has_more"] and len(first["items"]) == 20
    second = get(client, path, offset=20)
    assert not second["has_more"] and len(second["items"]) == 3
    items = first["items"] + second["items"]
    assert [r["rating_id"] for r in items] == expected
    assert get(client, path) == first
    assert get(client, path, offset=100)["items"] == []
    assert get(client, path, offset=100)["total"] == 23
    assert not get(client, path, offset=100)["has_more"]
    reviewed = next(r for r in items if r["review"] is not None)
    assert reviewed["review"] == full_text and reviewed["user_login"] == "tag.login"
    assert reviewed["user_name"] == "Profile"
    assert reviewed["reviewed_at"] == (AT + timedelta(days=2)).isoformat()
    nullable = next(r for r in items if r["review"] is None)
    assert nullable["user_name"] is None and nullable["user_login"] is None
    assert nullable["target"] is None and nullable["reviewed_at"] is None
    for max_score in range(1, 6):
        filtered = get(client, path, max_score=max_score, limit=100)
        expected_ids = [
            str(r.id)
            for r in sorted(ratings, key=lambda r: r.id, reverse=True)
            if r.score <= max_score
        ]
        assert [r["rating_id"] for r in filtered["items"]] == expected_ids
        assert filtered["total"] == len(expected_ids) and not filtered["has_more"]
    assert get(client, path, period="day", date="2026-01-15", limit=100)["total"] == 23
    assert get(client, path, period="day", date="2026-01-17")["total"] == 0
    assert get(client, path, period="month", month="2026-01")["total"] == 23
    overview = get(client, operator_id=str(actor_id))["items"][0]["operator"]
    assert overview["ratings_count"] == 23
    assert overview["avg_rating"] == round(sum(r.score for r in ratings) / 23, 2)
    stats = get(client, f"/{actor_id}/stats")
    assert stats["ratings_count"] == 23 and stats["reviews_count"] == 1
    async with session_factory() as session:
        assert counts == [
            await session.scalar(select(func.count()).select_from(model))
            for model in (Message, OutboxEvent, AuditLog, OperatorPresenceLog)
        ]
        persisted = await session.get(Ticket, ticket.id)
        assert persisted is not None and persisted.updated_at == AT
        assert persisted.assignee_id == other.id and persisted.status == TicketStatus.OPEN


@pytest.mark.anyio
async def test_presence_current_interval_clipped_to_now_and_period(
    client: TestClient,
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = AT + timedelta(hours=12)
    monkeypatch.setattr("app.repositories.team.datetime", SimpleNamespace(now=lambda tz: now))
    async with session_factory() as session:
        op = Operator(
            email="current@test.local",
            presence_status=PresenceStatus.ACTIVE,
            presence_since=AT + timedelta(hours=2),
        )
        spanning = Operator(
            email="spanning@test.local",
            presence_status=PresenceStatus.OFFLINE,
            presence_since=AT - timedelta(hours=3),
        )
        session.add_all([op, spanning])
        await session.flush()
        session.add(
            OperatorPresenceLog(
                operator_id=op.id,
                status="LUNCH",
                started_at=AT - timedelta(hours=1),
                ended_at=AT + timedelta(hours=2),
            )
        )
        await session.commit()
    day = get(client, f"/{op.id}/stats", period="day", date="2026-01-15")
    assert day["presence_seconds"] == {"ACTIVE": 36000, "LUNCH": 7200, "BREAK": 0, "OFFLINE": 0}
    all_time = get(client, f"/{op.id}/stats")
    assert all_time["presence_seconds"]["ACTIVE"] == 36000
    assert all_time["presence_seconds"]["LUNCH"] == 10800
    clipped = get(client, f"/{spanning.id}/stats", period="day", date="2026-01-15")
    assert clipped["presence_seconds"]["OFFLINE"] == 43200
    previous = get(client, f"/{spanning.id}/stats", period="day", date="2026-01-14")
    assert previous["presence_seconds"]["OFFLINE"] == 10800
