import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api import admin
from app.models import (
    AuditActorType,
    AuditLog,
    Operator,
    OperatorPresenceLog,
    OperatorRole,
    TicketHistoryKind,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
    User,
    UserInteractionRating,
)
from tests.test_history_api import make_ticket
from tests.test_operator_api import api_deps as api_deps
from tests.test_operator_api import client as client
from tests.test_operator_api import headers
from tests.test_operator_api import operator_env as operator_env

BASE = "/api/v1/admin"
AT = datetime(2026, 11, 9, 21, tzinfo=UTC)
SF = async_sessionmaker[AsyncSession]


async def promote(client: TestClient, factory: SF) -> uuid.UUID:
    actor_id = uuid.UUID(client.get(
        "/api/v1/operator/me", headers=headers(),
    ).json()["operator_id"])
    async with factory() as session:
        await session.execute(update(Operator).where(Operator.id == actor_id).values(
            role=OperatorRole.SUPERVISOR,
        ))
        await session.commit()
    return actor_id


@contextmanager
def captured_queries(deps: Any) -> Iterator[list[tuple[str, Any]]]:
    statements: list[tuple[str, Any]] = []

    def capture(*args: Any) -> None:
        statements.append((args[2], args[3]))

    engine = deps.db._engine.sync_engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", capture)


def get(client: TestClient, suffix: str, **params: Any) -> dict[str, Any]:
    response = client.get(BASE + suffix, params=params, headers=headers())
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.anyio
async def test_operator_queries_constant_and_no_operator_cap(
    client: TestClient, session_factory: SF, api_deps: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor_id = await promote(client, session_factory)
    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(
        return_value=json.dumps({"operator_id": str(actor_id)}),
    ), raising=False)
    counts = []
    for size in (1, 50, 101):
        async with session_factory() as session:
            if size == 1:
                operators = [await session.get(Operator, actor_id)]
            else:
                operators = [Operator(email=f"op{index}@test", display_name=f"{index:03}",
                                      is_active=index % 2 == 0)
                             for index in range(1 if size == 50 else 50, size)]
                session.add_all(operators)
            user = User(display_name="Scale")
            session.add(user)
            await session.flush()
            for operator in operators:
                assert operator is not None
                ticket = await make_ticket(session, user.id, TicketStatus.CLOSED)
                ticket.assignee_id, ticket.updated_at = operator.id, AT
                session.add(TicketRating(ticket_id=ticket.id, operator_id=operator.id,
                                         score=3, created_at=AT))
                session.add_all([TicketStatusHistory(
                    ticket_id=ticket.id, kind=TicketHistoryKind.SLA_BREACHED, changed_at=AT,
                ) for _ in range(2)])
            await session.commit()
        with captured_queries(api_deps) as statements:
            body = get(client, "/stats/operators", date="2026-11-10")
        counts.append(len(statements))
        assert len(body["operators"]) == size
        for row in body["operators"]:
            assert set(row) == {"operator_id", "name", "email", "dialogs_total", "dialogs_day",
                                "avg_rating", "ratings_count", "sla_breached", "ratings"}
            assert row["dialogs_total"] == row["dialogs_day"] == row["ratings_count"] == 1
            assert row["sla_breached"] == 2
            assert row["avg_rating"] == 3.0
            assert row["ratings"] == [{"score": 3, "review": None, "created_at": AT.isoformat()}]
        assert all(sql.lstrip().startswith("SELECT") for sql, _ in statements)
        assert "GROUP BY" in statements[1][0] and "avg(ticket_ratings.score)" in statements[1][0]
        assert "LIMIT" not in statements[1][0]
        assert "ticket_ratings.updated_at" not in statements[2][0]
        with captured_queries(api_deps) as summary_statements:
            summary = get(client, "/stats/operators", date="2026-11-10", summary_only=True)
        assert len(summary_statements) == 2
        assert all("ticket_ratings.review_text" not in sql for sql, _ in summary_statements)
        assert summary == {"operators": [{**row, "ratings": []} for row in body["operators"]]}
    assert counts == [3, 3, 3]
    assert all(row["dialogs_day"] == 0 for row in get(client, "/stats/operators")["operators"])


@pytest.mark.anyio
async def test_formulas_attribution_independent_sources_and_no_join_multiplication(
    client: TestClient, session_factory: SF, api_deps: Any,
) -> None:
    actor_id = await promote(client, session_factory)
    async with session_factory() as session:
        recipient = Operator(email="inactive@test", display_name="", is_active=False)
        empty = Operator(email="empty@test")
        user = User(display_name="Metrics")
        session.add_all([recipient, empty, user])
        await session.flush()
        tickets = []
        scores = [1, 5, 2, 4]
        for index, status in enumerate((TicketStatus.CLOSED, TicketStatus.RESOLVED,
                                        TicketStatus.OPEN, TicketStatus.CLOSED)):
            ticket = await make_ticket(session, user.id, status)
            ticket.assignee_id, ticket.updated_at = actor_id, AT
            tickets.append(ticket)
            session.add(TicketRating(
                ticket_id=ticket.id, operator_id=recipient.id if index < 3 else None,
                target=("OPERATOR", None, "AI", "AI")[index], score=scores[index],
                review_text=None if index % 2 else "review", created_at=AT + timedelta(hours=index),
            ))
            session.add(UserInteractionRating(
                ticket_id=ticket.id, author_id=actor_id, score=5, created_at=AT,
            ))
            session.add_all([TicketStatusHistory(
                ticket_id=ticket.id, kind=TicketHistoryKind.SLA_BREACHED,
                changed_at=AT + timedelta(hours=offset),
            ) for offset in range(index + 1)])
            session.add(TicketStatusHistory(ticket_id=ticket.id, kind=TicketHistoryKind.SLA_MET,
                                           changed_at=AT))
        unrated = await make_ticket(session, user.id, TicketStatus.CLOSED)
        unrated.assignee_id, unrated.updated_at = actor_id, AT
        session.add(UserInteractionRating(ticket_id=unrated.id, author_id=actor_id, score=1))
        for entity_id in (tickets[0].conversation_id, tickets[0].conversation_id,
                          tickets[1].conversation_id):
            session.add(AuditLog(actor_type=AuditActorType.SYSTEM, action="handoff.accepted",
                                 entity_type="conversation", entity_id=entity_id, details={}))
        session.add(AuditLog(actor_type=AuditActorType.SYSTEM, action="handoff.accepted",
                             entity_type="ticket", entity_id=tickets[2].id, details={}))
        session.add(AuditLog(actor_type=AuditActorType.SYSTEM, action="handoff.requested",
                             entity_type="conversation", entity_id=tickets[3].conversation_id,
                             details={}))
        await session.commit()
    rows = {row["operator_id"]: row for row in get(client, "/stats/operators")["operators"]}
    assert rows[str(actor_id)]["dialogs_total"] == 4
    assert rows[str(actor_id)]["sla_breached"] == 10
    assert rows[str(actor_id)]["avg_rating"] is None
    assert rows[str(actor_id)]["ratings_count"] == 0
    assert rows[str(recipient.id)]["dialogs_total"] == 0
    assert rows[str(recipient.id)]["sla_breached"] == 0
    assert rows[str(recipient.id)]["avg_rating"] == round(sum(scores[:3]) / 3, 2)
    assert rows[str(recipient.id)]["ratings_count"] == 3
    assert rows[str(recipient.id)]["name"] == recipient.email
    assert [r["score"] for r in rows[str(recipient.id)]["ratings"]] == [2, 5, 1]
    assert rows[str(empty.id)]["ratings"] == []
    detail = get(client, f"/stats/operator/{recipient.id}")
    assert detail == {"chats": 0, "avg_rating": 2.67, "ratings_count": 3,
                      "ratings": rows[str(recipient.id)]["ratings"],
                      "sla_breached": 0, "breach_events": []}
    actor = get(client, f"/stats/operator/{actor_id}")
    assert actor["chats"] == 4 and actor["sla_breached"] == len(actor["breach_events"]) == 10
    with captured_queries(api_deps) as statements:
        total = get(client, "/stats/total")
    assert total == {"chats_total": 5, "chats_open": 1, "chats_closed": 4,
                     "avg_rating": 3.0, "ratings_count": 4}
    rating_queries = [sql for sql, _ in statements if "FROM ticket_ratings" in sql]
    assert len(rating_queries) == 1 and "avg(ticket_ratings.score)" in rating_queries[0]
    ai = get(client, "/stats/ai")
    assert set(ai) == {"avg_rating", "ratings_count", "ratings", "chats_closed",
                       "chats_no_handoff", "handoffs"}
    assert ai["avg_rating"] == 3.0 and ai["ratings_count"] == 2
    assert [r["score"] for r in ai["ratings"]] == [4, 2]
    assert (ai["chats_closed"], ai["handoffs"], ai["chats_no_handoff"]) == (4, 2, 2)
    assert get(client, "/overview") == {"tickets": 5, "active_operators": 2}
    async with session_factory() as session:
        session.add_all([AuditLog(actor_type=AuditActorType.SYSTEM, action="handoff.accepted",
                                  entity_type="conversation", entity_id=uuid.uuid4(), details={})
                         for _ in range(5)])
        await session.commit()
    assert get(client, "/stats/ai")["chats_no_handoff"] == 2
    assert get(client, "/stats/ai")["handoffs"] == 2


@pytest.mark.anyio
@pytest.mark.parametrize(("period", "params", "start", "end"), [
    ("day", {"date": "2026-11-10"}, AT, AT + timedelta(days=1)),
    ("month", {"month": "2026-12"}, datetime(2026, 11, 30, 21, tzinfo=UTC),
     datetime(2026, 12, 31, 21, tzinfo=UTC)),
])
async def test_moscow_half_open_periods_use_independent_timestamps(
    client: TestClient, session_factory: SF, period: str, params: dict[str, str],
    start: datetime, end: datetime,
) -> None:
    actor_id = await promote(client, session_factory)
    async with session_factory() as session:
        user = User(display_name="Periods")
        session.add(user)
        await session.flush()
        times = (start - timedelta(microseconds=1), start, end - timedelta(microseconds=1), end)
        for index, at in enumerate(times):
            ticket = await make_ticket(session, user.id, TicketStatus.CLOSED, at=start)
            ticket.assignee_id, ticket.updated_at = actor_id, at
            session.add(TicketRating(
                ticket_id=ticket.id, operator_id=actor_id, score=index + 1,
                created_at=times[3 - index], reviewed_at=end + timedelta(days=2),
            ))
            session.add(TicketStatusHistory(ticket_id=ticket.id,
                                           kind=TicketHistoryKind.SLA_BREACHED, changed_at=at))
        open_ticket = await make_ticket(session, user.id)
        open_ticket.assignee_id, open_ticket.updated_at = actor_id, end
        session.add(TicketRating(ticket_id=open_ticket.id, operator_id=actor_id, score=5,
                                 created_at=start))
        session.add(TicketStatusHistory(ticket_id=open_ticket.id,
                                       kind=TicketHistoryKind.SLA_BREACHED, changed_at=start))
        await session.commit()
    detail = get(client, f"/stats/operator/{actor_id}", period=period, **params)
    assert detail["chats"] == 2
    assert detail["ratings_count"] == 3
    assert detail["avg_rating"] == round((2 + 3 + 5) / 3, 2)
    assert detail["sla_breached"] == len(detail["breach_events"]) == 3
    assert sorted(row["score"] for row in detail["ratings"]) == [2, 3, 5]
    assert get(client, f"/stats/operator/{actor_id}", summary_only=True,
               period=period, **params) == {**detail, "ratings": [], "breach_events": []}
    if period == "day":
        row = get(client, "/stats/operators", **params)["operators"][0]
        assert row["dialogs_total"] == 4 and row["dialogs_day"] == 2
        assert row["ratings_count"] == 5 and row["sla_breached"] == 5
    all_time = get(client, f"/stats/operator/{actor_id}")
    assert all_time["chats"] == 4 and all_time["ratings_count"] == 5


@pytest.mark.anyio
async def test_legacy_reviews_remain_complete_and_dialog_login_lookup_is_page_scoped(
    client: TestClient, session_factory: SF, monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor_id = await promote(client, session_factory)
    async with session_factory() as session:
        users = [User(display_name=f"User {index}", ad_info={"login": f"login{index}"})
                 for index in range(105)]
        session.add_all(users)
        await session.flush()
        for index, user in enumerate(users):
            ticket = await make_ticket(session, user.id, TicketStatus.CLOSED)
            ticket.assignee_id, ticket.updated_at = actor_id, AT + timedelta(minutes=index)
            session.add(TicketRating(ticket_id=ticket.id, operator_id=actor_id,
                                     target="AI", score=1 if index == 104 else 5,
                                     review_text=None, created_at=ticket.updated_at))
        await session.commit()
    for suffix in (f"/stats/operator/{actor_id}", "/stats/ai"):
        result = get(client, suffix)
        assert result["ratings_count"] == len(result["ratings"]) == 105
        assert result["avg_rating"] == round((104 * 5 + 1) / 105, 2)
        assert result["ratings"][0]["score"] == 1
    assert len(get(client, "/stats/operators")["operators"][0]["ratings"]) == 105
    lookup = AsyncMock(wraps=admin._user_login_map)
    monkeypatch.setattr(admin, "_user_login_map", lookup)
    page = get(client, f"/stats/operator/{actor_id}/dialogs", limit=2)["dialogs"]
    assert [row["user_login"] for row in page] == ["login104", "login103"]
    assert set(lookup.call_args.args[1]) == {users[-1].id, users[-2].id}
    exact = get(client, f"/stats/operator/{actor_id}/dialogs", min_score=1, max_score=1)["dialogs"]
    assert len(exact) == 1 and exact[0]["score"] == 1
    assert len(get(client, f"/stats/operator/{actor_id}/dialogs", min_score=1)["dialogs"]) == 10
    assert len(get(client, f"/stats/operator/{actor_id}/dialogs", limit=999)["dialogs"]) == 100


@pytest.mark.anyio
async def test_empty_missing_roles_validation_and_presence_compatibility(
    client: TestClient, session_factory: SF,
) -> None:
    unknown = uuid.uuid4()
    suffixes = ("/overview", "/stats/operators", "/stats/total", "/stats/ai",
                f"/stats/operator/{unknown}", f"/stats/operator/{unknown}/presence",
                f"/stats/operator/{unknown}/dialogs")
    for suffix in suffixes:
        assert client.get(BASE + suffix).status_code == 401
        assert client.get(BASE + suffix, headers=headers()).status_code == 403
    actor_id = await promote(client, session_factory)
    assert get(client, "/stats/total") == {"chats_total": 0, "chats_open": 0, "chats_closed": 0,
                                          "avg_rating": None, "ratings_count": 0}
    assert get(client, "/stats/ai") == {"avg_rating": None, "ratings_count": 0, "ratings": [],
                                       "chats_closed": 0, "chats_no_handoff": 0, "handoffs": 0}
    assert get(client, f"/stats/operator/{actor_id}") == {
        "chats": 0, "avg_rating": None, "ratings_count": 0, "ratings": [],
        "sla_breached": 0, "breach_events": [],
    }
    for suffix in ("", "/presence"):
        assert client.get(BASE + f"/stats/operator/{unknown}" + suffix,
                          headers=headers()).status_code == 404
    assert get(client, f"/stats/operator/{unknown}/dialogs") == {"dialogs": []}
    for date in ("20261110", "2026-1-10", "bad", "2026-02-30", "9999-12-31"):
        assert client.get(BASE + "/stats/operators", params={"date": date},
                          headers=headers()).status_code == 422
    for suffix in ("", "/presence"):
        for params in ({"period": "bad"}, {"period": "day"}, {"period": "month"},
                       {"period": "all", "date": "2026-11-10"},
                       {"period": "month", "month": "2026-12", "date": "2026-12-01"}):
            assert client.get(BASE + f"/stats/operator/{actor_id}" + suffix, params=params,
                              headers=headers()).status_code == 422
    async with session_factory() as session:
        inactive = Operator(email="presence@test", is_active=False, presence_since=None)
        session.add(inactive)
        await session.flush()
        session.add_all([
            OperatorPresenceLog(operator_id=inactive.id, status="ACTIVE",
                                started_at=AT - timedelta(hours=2),
                                ended_at=AT + timedelta(hours=1)),
            OperatorPresenceLog(operator_id=inactive.id, status="BREAK",
                                started_at=AT + timedelta(days=1, hours=-1),
                                ended_at=AT + timedelta(days=1, hours=1)),
        ])
        await session.commit()
    presence = get(client, f"/stats/operator/{inactive.id}/presence",
                   period="day", date="2026-11-10")
    assert presence == {"ACTIVE": 3600, "LUNCH": 0, "BREAK": 3600, "OFFLINE": 0, "days": 0}
    for role in (OperatorRole.ADMIN, OperatorRole.SUPERVISOR):
        async with session_factory() as session:
            await session.execute(update(Operator).where(Operator.id == actor_id).values(role=role))
            await session.commit()
        for suffix in ("/overview", "/stats/operators", "/stats/total", "/stats/ai",
                       f"/stats/operator/{inactive.id}", f"/stats/operator/{inactive.id}/presence",
                       f"/stats/operator/{inactive.id}/dialogs"):
            get(client, suffix)
    async with session_factory() as session:
        await session.execute(
            update(Operator).where(Operator.id == actor_id).values(is_active=False),
        )
        await session.commit()
    for suffix in suffixes:
        assert client.get(BASE + suffix, headers=headers()).status_code == 403


@pytest.mark.anyio
@pytest.mark.parametrize("size", [1, 1000])
async def test_summary_only_skips_lists_preserves_scalars_and_uses_constant_queries(
    client: TestClient, session_factory: SF, api_deps: Any, monkeypatch: pytest.MonkeyPatch,
    size: int,
) -> None:
    actor_id = await promote(client, session_factory)
    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(
        return_value=json.dumps({"operator_id": str(actor_id)}),
    ), raising=False)
    async with session_factory() as session:
        user = User(display_name="Summary")
        session.add(user)
        await session.flush()
        for index in range(size):
            ticket = await make_ticket(session, user.id, TicketStatus.CLOSED)
            ticket.assignee_id, ticket.updated_at = actor_id, AT
            session.add(TicketRating(
                ticket_id=ticket.id, operator_id=actor_id, target="AI", score=index % 5 + 1,
                review_text=f"Review {index}", created_at=AT + timedelta(seconds=index),
            ))
            session.add_all([TicketStatusHistory(
                ticket_id=ticket.id, kind=TicketHistoryKind.SLA_BREACHED,
                changed_at=AT + timedelta(seconds=index, microseconds=offset),
            ) for offset in range(2)])
        session.add(AuditLog(actor_type=AuditActorType.SYSTEM, action="handoff.accepted",
                             entity_type="conversation", entity_id=ticket.conversation_id,
                             details={}))
        await session.commit()
    for suffix, queries, arrays in (
        (f"/stats/operator/{actor_id}", 4, ("ratings", "breach_events")),
        ("/stats/ai", 3, ("ratings",)),
    ):
        with captured_queries(api_deps) as statements:
            summary = get(client, suffix, summary_only=True)
        assert len(statements) == queries
        assert all(sql.lstrip().startswith("SELECT") for sql, _ in statements)
        rating_queries = [sql for sql, _ in statements if "FROM ticket_ratings" in sql]
        assert len(rating_queries) == 1
        assert "avg(ticket_ratings.score)" in rating_queries[0]
        assert "count(*)" in rating_queries[0]
        assert all("ticket_ratings.review_text" not in sql for sql, _ in statements)
        assert all("SELECT ticket_ratings.score" not in sql for sql, _ in statements)
        assert all("SELECT ticket_status_history.changed_at" not in sql for sql, _ in statements)
        if "breach_events" in arrays:
            sla_queries = [sql for sql, _ in statements if "FROM ticket_status_history" in sql]
            assert len(sla_queries) == 1 and "count(*)" in sla_queries[0]
            assert summary["chats"] == size and summary["sla_breached"] == size * 2
        else:
            assert summary["chats_closed"] == size and summary["handoffs"] == 1
            assert summary["chats_no_handoff"] == size - 1
        assert summary["ratings_count"] == size
        assert summary["avg_rating"] == round(sum(index % 5 + 1 for index in range(size)) / size, 2)
        assert all(summary[key] == [] for key in arrays)
        with captured_queries(api_deps) as statements:
            full = get(client, suffix)
        assert len(statements) == queries + 1
        assert summary == {**full, **dict.fromkeys(arrays, [])}
        assert full == get(client, suffix, summary_only=False)
        assert len(full["ratings"]) == size
        assert full["ratings"][0]["review"] == f"Review {size - 1}"
        if "breach_events" in arrays:
            assert len(full["breach_events"]) == size * 2


@pytest.mark.anyio
async def test_summary_only_empty_auth_missing_and_validation(
    client: TestClient, session_factory: SF,
) -> None:
    missing = f"/stats/operator/{uuid.uuid4()}"
    for suffix in (missing, "/stats/ai", "/stats/operators"):
        assert client.get(BASE + suffix, params={"summary_only": "true"}).status_code == 401
        assert client.get(BASE + suffix, params={"summary_only": "true"},
                          headers=headers()).status_code == 403
    actor_id = await promote(client, session_factory)
    for suffix in (f"/stats/operator/{actor_id}", "/stats/ai"):
        summary = get(client, suffix, summary_only=True)
        assert summary == get(client, suffix)
        assert summary["ratings_count"] == 0 and summary["avg_rating"] is None
        assert client.get(BASE + suffix, params={"summary_only": "bad"},
                          headers=headers()).status_code == 422
    assert client.get(BASE + missing, params={"summary_only": "true"},
                      headers=headers()).status_code == 404
    for params in ({"period": "day"}, {"period": "all", "date": "2026-11-10"},
                   {"period": "month", "month": "2026-1"}):
        assert client.get(BASE + f"/stats/operator/{actor_id}",
                          params={**params, "summary_only": "true"},
                          headers=headers()).status_code == 422
    assert get(client, "/stats/operators", summary_only=True) == get(client, "/stats/operators")
    for params in ({"summary_only": "bad"}, {"summary_only": "true", "date": "bad"}):
        assert client.get(BASE + "/stats/operators", params=params,
                          headers=headers()).status_code == 422


@pytest.mark.anyio
async def test_operator_picker_summary_with_thousand_ratings_across_many_operators(
    client: TestClient, session_factory: SF, api_deps: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor_id = await promote(client, session_factory)
    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(
        return_value=json.dumps({"operator_id": str(actor_id)}),
    ), raising=False)
    async with session_factory() as session:
        operators = [Operator(email=f"summary{index}@test", is_active=index % 2 == 0)
                     for index in range(50)]
        user = User(display_name="Picker")
        session.add_all([*operators, user])
        await session.flush()
        for index in range(1000):
            ticket = await make_ticket(session, user.id, TicketStatus.CLOSED)
            operator = operators[index % 50]
            ticket.assignee_id, ticket.updated_at = operator.id, AT
            session.add(TicketRating(
                ticket_id=ticket.id, operator_id=operator.id, score=index // 50 % 5 + 1,
                review_text=f"Full review {index}", created_at=AT + timedelta(seconds=index),
            ))
        await session.commit()
    for params in ({}, {"date": "2026-11-10"}, {"date": "2026-11-11"}):
        with captured_queries(api_deps) as statements:
            summary = get(client, "/stats/operators", summary_only=True, **params)
        assert len(statements) == 2
        assert "avg(ticket_ratings.score)" in statements[1][0]
        assert all("ticket_ratings.review_text" not in sql for sql, _ in statements)
        assert all("SELECT ticket_ratings.score" not in sql for sql, _ in statements)
        with captured_queries(api_deps) as statements:
            full = get(client, "/stats/operators", **params)
        assert len(statements) == 3
        assert full == get(client, "/stats/operators", summary_only=False, **params)
        assert summary == {"operators": [{**row, "ratings": []} for row in full["operators"]]}
        assert len(summary["operators"]) == 51
        assert sum(len(row["ratings"]) for row in full["operators"]) == 1000
        assert sum(row["ratings_count"] for row in summary["operators"]) == 1000
        for row in summary["operators"]:
            if row["operator_id"] == str(actor_id):
                assert row["avg_rating"] is None and row["ratings_count"] == 0
            else:
                assert row["avg_rating"] == 3.0 and row["ratings_count"] == 20
                assert row["dialogs_total"] == 20
                assert row["dialogs_day"] == (20 if params.get("date") == "2026-11-10" else 0)
