import csv
import io
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import event, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.admin import _period_range
from app.models import (
    Conversation,
    DialogParticipant,
    DialogParticipationPeriod,
    InternalNote,
    Message,
    MessageAttachment,
    MessageAuthorType,
    Operator,
    OperatorRole,
    Tag,
    Ticket,
    TicketCategory,
    TicketCompletionSnapshot,
    TicketHistoryKind,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
    TicketTag,
    User,
    UserInteractionRating,
)
from app.services.periods import period_bounds
from tests.test_history_api import make_ticket
from tests.test_operator_api import api_deps as api_deps
from tests.test_operator_api import client as client
from tests.test_operator_api import headers
from tests.test_operator_api import operator_env as operator_env

BASE = "/api/v1/operator/history"
AT = datetime(2026, 11, 9, 21, tzinfo=UTC)


@pytest.mark.anyio
async def test_created_keyset_full_dto_and_insert_activity_stability(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession], api_deps: Any,
) -> None:
    actor_id = uuid.UUID(client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"])
    async with session_factory() as session:
        user = User(display_name="Exact User", ad_info={"login": "exact.login"})
        other = User(display_name="Exact User")
        session.add_all([user, other])
        await session.flush()
        origin = await make_ticket(session, user.id, at=AT)
        await make_ticket(session, other.id, at=AT)
        ids = []
        for index in range(127):
            ticket = await make_ticket(session, user.id, list(TicketStatus)[index % 6], at=AT)
            ticket.assignee_id = actor_id
            ids.append(str(ticket.id))
        await session.commit()
    params = {"user_id": str(user.id), "exclude_ticket_id": str(origin.id), "limit": 50}
    statements: list[tuple[str, Any]] = []

    def capture(*args: Any) -> None:
        statements.append((args[2], args[3]))

    event.listen(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    try:
        first = client.get(BASE + "/tickets", params=params, headers=headers())
    finally:
        event.remove(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["has_more"] and body["limit"] == 50
    queries = [(sql, args) for sql, args in statements if "FROM tickets" in sql]
    assert len(queries) == 1
    assert "LIMIT" in queries[0][0] and "OFFSET" not in queries[0][0]
    assert 51 in queries[0][1]
    dto = body["tickets"][0]
    assert dto["assignee_name"] == "Operator One" and dto["user_login"] == "exact.login"
    assert set(dto) == {
        "ticket_id", "conversation_id", "user_id", "user_name", "user_login", "unread_from_user",
        "status", "priority", "assignee_id", "assignee_name", "pending_assignee_id", "category_id",
        "tags", "created_at", "updated_at", "sla", "specialists", "is_specialist", "user_rating",
    }
    expected = sorted(ids, reverse=True)
    assert [row["ticket_id"] for row in body["tickets"]] == expected[:50]
    async with session_factory() as session:
        await make_ticket(session, user.id, at=AT + timedelta(days=1))
        await session.execute(update(Ticket).values(updated_at=AT + timedelta(days=10)))
        await session.execute(update(Conversation).values(updated_at=AT + timedelta(days=20)))
        await session.commit()
    rows = body["tickets"]
    cursor = body["next_cursor"]
    while cursor:
        response = client.get(
            BASE + "/tickets", params={**params, "cursor": cursor}, headers=headers(),
        )
        assert response.status_code == 200, response.text
        page = response.json()
        rows.extend(page["tickets"])
        cursor = page["next_cursor"]
    assert [row["ticket_id"] for row in rows] == expected
    assert {row["status"] for row in rows} == {status.value for status in TicketStatus}
    for changed in (
        {"user_id": str(other.id)}, {"status": "OPEN"}, {"exclude_ticket_id": str(ticket.id)},
    ):
        assert client.get(BASE + "/tickets", params={
            **params, **changed, "cursor": body["next_cursor"],
        }, headers=headers()).status_code == 422
    assert client.get(BASE + "/tickets", params={
        **params, "cursor": body["next_cursor"],
    }, headers=headers(email="second@corp.test")).status_code == 422
    corrupted = "A" + body["next_cursor"][1:]
    assert client.get(BASE + "/tickets", params={
        **params, "cursor": corrupted,
    }, headers=headers()).status_code == 422
    assert client.get(BASE + "/tickets", headers=headers()).json()["limit"] == 50


@pytest.mark.anyio
async def test_search_export_parity_moscow_bounds_and_inactive_directory(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession],
) -> None:
    actor_id = client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"]
    async with session_factory() as session:
        user = User(display_name="Name", email="exact@example.test", ad_info={"login": "find.me"})
        former = Operator(email="former@corp.test", display_name="Former Person", is_active=False)
        category = TicketCategory(name="VPN")
        tag = Tag(name="Important")
        session.add_all([user, former, category, tag])
        await session.flush()
        expected = []
        for at in (AT - timedelta(microseconds=1), AT, AT + timedelta(days=1, microseconds=-1),
                   AT + timedelta(days=1)):
            ticket = await make_ticket(session, user.id, at=at)
            ticket.assignee_id, ticket.category_id = former.id, category.id
            session.add(TicketTag(ticket_id=ticket.id, tag_id=tag.id))
            session.add(Message(
                conversation_id=ticket.conversation_id, sequence_no=1,
                author_type=MessageAuthorType.USER, author_user_id=user.id, text="Need 100% VPN",
            ))
            if AT <= at < AT + timedelta(days=1):
                expected.insert(0, str(ticket.id))
        await make_ticket(session, user.id, at=AT)
        await session.commit()
    params = {
        "user_id": str(user.id), "user": " FIND.ME ", "status": "OPEN", "assignee": str(former.id),
        "category": str(category.id), "tag": "IMPORTANT", "text": "100% VPN",
        "created_from": "2026-11-10T00:00:00+03:00", "created_to": "2026-11-11T00:00:00+03:00",
    }
    response = client.get(BASE + "/tickets", params=params, headers=headers())
    assert response.status_code == 200, response.text
    assert [row["ticket_id"] for row in response.json()["tickets"]] == expected
    for user_query in ("Name", "EXACT@EXAMPLE.TEST", "find.me", str(user.id)):
        assert len(client.get(BASE + "/tickets", params={
            **params, "user": user_query,
        }, headers=headers()).json()["tickets"]) == 2
    first = client.get(BASE + "/tickets", params={**params, "limit": 1}, headers=headers()).json()
    normalized = {**params, "user": "find.me", "tag": "important", "text": "100% vpn",
                  "created_from": AT.isoformat(), "cursor": first["next_cursor"]}
    assert client.get(BASE + "/tickets", params=normalized, headers=headers()).status_code == 200
    for query in (expected[0], expected[0][:18], expected[0].replace("-", "")[:18]):
        assert [row["ticket_id"] for row in client.get(
            BASE + "/tickets", params={**params, "q": query}, headers=headers(),
        ).json()["tickets"]] == expected[:1]
    export = client.get(BASE + "/tickets/export.xlsx", params=params, headers=headers())
    assert export.status_code == 200, export.text
    assert export.headers["X-Export-Count"] == "2"
    assert export.headers["X-Export-Truncated"] == "false"
    assert "attachment; filename=" in export.headers["Content-Disposition"]
    workbook = load_workbook(io.BytesIO(export.content))
    values = list(workbook.active.values)[1:]
    assert [row[0] for row in values] == expected
    assert [row[4] for row in values] == ["10.11.2026 23:59", "10.11.2026 00:00"]
    oversized = client.get(BASE + "/tickets/export.xlsx", params={
        **params, "limit": 1,
    }, headers=headers())
    assert oversized.status_code == 422
    assert oversized.json()["error"]["code"] == "EXPORT_LIMIT_EXCEEDED"
    exported_json = client.get(BASE + "/tickets/export.json", params=params, headers=headers())
    assert exported_json.status_code == 200, exported_json.text
    report = exported_json.json()
    assert report["columns"] == list(list(workbook.active.values)[0])
    assert report["rows"] == [["" if cell is None else cell for cell in row] for row in values]
    assert report["count"] == 2 and report["truncated"] is False
    oversized_json = client.get(BASE + "/tickets/export.json", params={
        **params, "limit": 1,
    }, headers=headers())
    assert oversized_json.status_code == 422
    assert oversized_json.json()["error"]["code"] == "EXPORT_LIMIT_EXCEEDED"
    for bad in ({"limit": 5001}, {"limit": 0}, {"status": "bad"}, {"assignee": "bad"}):
        assert client.get(
            BASE + "/tickets/export.json", params=bad, headers=headers(),
        ).status_code == 422
    directory = client.get(BASE + "/operators", headers=headers()).json()
    assert {row["operator_id"] for row in directory["operators"]} == {actor_id, str(former.id)}
    assert any(row["is_self"] for row in directory["operators"])
    former_rows = client.get(
        BASE + "/operators", params={"q": " FORMER "}, headers=headers(),
    ).json()
    assert former_rows["operators"][0] == {
        "operator_id": str(former.id), "display_name": "Former Person", "email": "former@corp.test",
        "is_active": False, "is_self": False,
    }
    page = client.get(BASE + "/operators", params={"limit": 1}, headers=headers()).json()
    more = client.get(
        BASE + "/operators", params={"cursor": page["next_cursor"]}, headers=headers(),
    )
    assert more.status_code == 200 and not more.json()["has_more"]
    assert len(page["operators"] + more.json()["operators"]) == 2
    assert client.get(BASE + "/operators", params={
        "q": "former", "cursor": page["next_cursor"],
    }, headers=headers()).status_code == 422
    assert client.get(BASE + "/tickets", params={
        "cursor": page["next_cursor"],
    }, headers=headers()).status_code == 422
    assert client.get(BASE + "/tickets", params={"assignee": "me"}, headers=headers()).json()[
        "tickets"
    ] == []
    assert len(client.get(BASE + "/tickets", params={
        "assignee": "unassigned",
    }, headers=headers()).json()["tickets"]) == 1


@pytest.mark.parametrize("params", [
    {"cursor": ""}, {"cursor": "broken"}, {"cursor": "x" * 2049}, {"limit": 101}, {"limit": 0},
    {"created_from": "2026-11-10T00:00:00"}, {"created_to": "2026-11-10"},
    {"created_from": "2026-11-11T00:00:00Z", "created_to": "2026-11-10T00:00:00Z"},
    {"q": "%"}, {"q": "xyz"}, {"q": "123-456"}, {"q": "f" * 33},
    {"user_id": "bad"}, {"exclude_ticket_id": "bad"}, {"category": "bad"},
    {"assignee": "bad"}, {"status": "bad"},
])
def test_history_validation(client: TestClient, params: dict[str, Any]) -> None:
    response = client.get(BASE + "/tickets", params=params, headers=headers())
    assert response.status_code == 422, response.text
    assert "test-operator-token" not in response.text


@pytest.mark.anyio
async def test_detail_frozen_legacy_selected_ratings_sla_and_no_writes(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession], api_deps: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor_id = uuid.UUID(client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"])
    async with session_factory() as session:
        user = User(display_name="Detail User")
        former = Operator(email="new@corp.test", display_name="Renamed", is_active=False)
        category = TicketCategory(name="Renamed Category")
        session.add_all([user, former, category])
        await session.flush()
        ticket = await make_ticket(session, user.id, TicketStatus.RESOLVED)
        legacy = await make_ticket(session, user.id, TicketStatus.CLOSED)
        empty = await make_ticket(session, user.id, TicketStatus.CLOSED)
        ticket.category_id = legacy.category_id = category.id
        ticket.assignee_id = legacy.assignee_id = actor_id
        terminal = TicketStatusHistory(
            ticket_id=ticket.id, kind=TicketHistoryKind.STATUS, to_status="RESOLVED", changed_at=AT,
        )
        departed = DialogParticipant(
            conversation_id=ticket.conversation_id, operator_id=former.id,
            invited_by_operator_id=actor_id, joined_at=AT, left_at=AT + timedelta(hours=1),
        )
        current = DialogParticipant(
            conversation_id=ticket.conversation_id, operator_id=actor_id, joined_at=AT,
        )
        session.add_all([terminal, departed, current])
        await session.flush()
        period = DialogParticipationPeriod(
            conversation_id=ticket.conversation_id, participant_id=departed.id,
            operator_id=former.id, invited_by_operator_id=actor_id,
            operator_snapshot={"id": str(former.id), "name": "Original", "email": "old@corp.test"},
            joined_at=departed.joined_at, left_at=departed.left_at, source="captured",
        )
        session.add_all([
            period,
            TicketCompletionSnapshot(
                event_id=terminal.id, ticket_id=ticket.id, status="RESOLVED", completed_at=AT,
                reason="operator_resolved", category_path=[{
                    "category_id": str(category.id), "name": "Original Category",
                }], assignee_snapshot={
                    "id": str(former.id), "name": "Original", "email": "old@corp.test",
                },
            ),
            TicketStatusHistory(ticket_id=legacy.id, kind=TicketHistoryKind.STATUS,
                                to_status="CLOSED", changed_at=AT),
            TicketRating(ticket_id=ticket.id, score=2, review_text="Customer review",
                         target="OPERATOR", operator_id=former.id),
            UserInteractionRating(
                ticket_id=ticket.id, author_id=actor_id, score=4, comment="Private",
            ),
            UserInteractionRating(
                ticket_id=legacy.id, author_id=former.id, score=1, comment="Other",
            ),
        ])
        for index, (kind, outcome, deadline) in enumerate([
            (TicketHistoryKind.SLA_ARMED, "armed", AT),
            (TicketHistoryKind.SLA_MET, "on_time", AT),
            (TicketHistoryKind.SLA_BREACHED, "breached", AT),
            (TicketHistoryKind.SLA_REPLY, "late", AT),
            (TicketHistoryKind.SLA_STOPPED, "stopped", AT),
            (TicketHistoryKind.SLA_MET, None, None),
        ]):
            session.add(TicketStatusHistory(
                ticket_id=ticket.id, kind=kind, sla_outcome=outcome, sla_deadline=deadline,
                changed_at=AT + timedelta(minutes=index),
            ))
        await session.commit()
    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(
        return_value=json.dumps({"operator_id": str(actor_id)}),
    ), raising=False)
    statements = []

    def capture(*args: Any) -> None:
        statements.append(args[2])

    event.listen(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    try:
        body = client.get(
            f"/api/v1/operator/tickets/{ticket.id}?include_messages=false", headers=headers(),
        ).json()
        again = client.get(
            f"/api/v1/operator/tickets/{ticket.id}?include_messages=false", headers=headers(),
        ).json()
    finally:
        event.remove(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    assert body == again
    assert not any(sql.lstrip().split()[0].upper() in {"INSERT", "UPDATE", "DELETE"}
                   for sql in statements)
    assert "messages" not in body and body["sla"]["deadline"] is None
    assert body["completion"] == {
        "event_id": str(terminal.id), "status": "RESOLVED", "completed_at": AT.isoformat(),
        "reason": "operator_resolved", "snapshot_source": "recorded",
        "category_path": [{"category_id": str(category.id), "name": "Original Category"}],
        "assignee": {
            "operator_id": str(former.id), "display_name": "Original", "email": "old@corp.test",
        },
    }
    people = {row["operator_id"]: row for row in body["historical_participants"]}
    assert len(body["historical_participants"]) == 2
    assert people[str(former.id)]["display_name"] == "Original"
    assert people[str(former.id)]["left_at"] is not None
    assert people[str(former.id)]["snapshot_source"] == "recorded"
    assert people[str(actor_id)]["snapshot_source"] == "legacy_unknown"
    assert body["interaction_rating"]["score"] == 4
    assert body["interaction_rating"]["author_id"] == str(actor_id)
    assert body["rating"]["review"] == "Customer review" and body["user_rating"] == 2
    assert body["rating"]["attributed_operator_id"] == str(former.id)
    assert body["sla_summary"] == {
        "last_deadline": AT.isoformat(), "deadline_source": "recorded", "recorded_met_events": 1,
        "recorded_breach_events": 1, "legacy_events": 1,
    }
    sla = client.get(f"/api/v1/operator/tickets/{ticket.id}/sla-history", headers=headers()).json()
    assert any(e["sla_deadline"] == AT.isoformat() and e["sla_outcome"] == "on_time"
               for e in sla["events"])
    old = client.get(f"/api/v1/operator/tickets/{legacy.id}", headers=headers()).json()
    assert old["completion"]["snapshot_source"] == "legacy_unknown"
    assert old["completion"]["category_path"] is None and old["completion"]["assignee"] is None
    assert old["completion"]["reason"] is None
    assert old["interaction_rating"]["score"] == 1
    assert old["sla_summary"]["recorded_met_events"] == 0
    assert client.get(f"/api/v1/operator/tickets/{empty.id}", headers=headers()).json()[
        "completion"
    ] is None
    async with session_factory() as session:
        session.add(TicketStatusHistory(
            ticket_id=ticket.id, kind=TicketHistoryKind.STATUS, to_status="CLOSED",
            changed_at=AT + timedelta(days=1), sla_deadline=AT + timedelta(minutes=30),
            sla_outcome="stopped",
        ))
        await session.commit()
    latest = client.get(f"/api/v1/operator/tickets/{ticket.id}", headers=headers()).json()
    assert latest["completion"]["snapshot_source"] == "legacy_unknown"
    assert latest["completion"]["status"] == "CLOSED"
    assert latest["sla_summary"]["last_deadline"] == (AT + timedelta(minutes=30)).isoformat()
    assert latest["sla_summary"]["recorded_met_events"] == 1


@pytest.mark.anyio
async def test_auth_admin_scope_and_moscow_periods(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession],
) -> None:
    for suffix in ("/tickets", "/operators", "/tickets/export.xlsx", "/tickets/export.json"):
        assert client.get(BASE + suffix).status_code == 401
    actor_id = uuid.UUID(client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"])
    stats_url = f"/api/v1/admin/stats/operator/{actor_id}"
    assert client.get(stats_url, headers=headers()).status_code == 403
    async with session_factory() as session:
        actor = await session.get(Operator, actor_id)
        actor.role = OperatorRole.SUPERVISOR
        user = User(display_name="Period User")
        session.add(user)
        await session.flush()
        for at in (AT - timedelta(microseconds=1), AT, AT + timedelta(days=1, microseconds=-1),
                   AT + timedelta(days=1)):
            ticket = await make_ticket(session, user.id, TicketStatus.CLOSED, at=at)
            ticket.assignee_id, ticket.updated_at = actor_id, at
            session.add(TicketRating(
                ticket_id=ticket.id, operator_id=actor_id, score=3, created_at=at,
            ))
        await session.commit()
    params = {"period": "day", "date": "2026-11-10"}
    admin = client.get(stats_url, params=params, headers=headers()).json()
    assert admin["chats"] == admin["ratings_count"] == 2
    for suffix in ("stats", "reviews"):
        team = client.get(f"/api/v1/operator/team/{actor_id}/{suffix}", params=params,
                          headers=headers()).json()
        assert team["period"] == {
            "period": "day", "from": AT.isoformat(),
            "to": (AT + timedelta(days=1)).isoformat(), "timezone": "UTC+3",
        }
    for invalid in ({"period": "day"}, {"period": "month", "month": ""}, {"period": "bad"},
                    {"period": "day", "date": "2026-02-30"},
                    {"period": "all", "date": "2026-11-10"}):
        for suffix in ("", "/presence"):
            response = client.get(stats_url + suffix, params=invalid, headers=headers())
            assert response.status_code == 422, response.text
    assert period_bounds("month", month="2026-12") == (
        datetime(2026, 11, 30, 21, tzinfo=UTC), datetime(2026, 12, 31, 21, tzinfo=UTC),
    )
    assert _period_range("all", "", "") is None
    async with session_factory() as session:
        actor = await session.get(Operator, actor_id)
        actor.is_active = False
        await session.commit()
    for suffix in ("/tickets", "/operators", "/tickets/export.xlsx", "/tickets/export.json"):
        assert client.get(BASE + suffix, headers=headers()).status_code == 403


@pytest.mark.anyio
async def test_resolve_category_presence_atomic_snapshot(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        user = User(display_name="Resolve")
        category = TicketCategory(name="Captured")
        session.add_all([user, category])
        await session.flush()
        ticket = await make_ticket(session, user.id)
        second = await make_ticket(session, user.id)
        third = await make_ticket(session, user.id)
        second.category_id = third.category_id = category.id
        await session.commit()
    url = f"/api/v1/operator/tickets/{ticket.id}/resolve"
    payload = {"category_id": str(category.id), "interaction_rating": {"score": 5}}
    assert client.post(url, json=payload, headers=headers()).status_code == 200
    assert client.post(url, json=payload, headers=headers()).json()["already_resolved"] is True
    assert client.post(
        url, json={**payload, "category_id": None}, headers=headers(),
    ).status_code == 409
    detail = client.get(f"/api/v1/operator/tickets/{ticket.id}", headers=headers()).json()
    assert detail["completion"]["category_path"] == [
        {"category_id": str(category.id), "name": "Captured"},
    ]
    assert detail["interaction_rating"]["score"] == 5
    for item, body, expected in (
        (second, {}, str(category.id)), (third, {"category_id": None}, None),
    ):
        assert client.post(f"/api/v1/operator/tickets/{item.id}/resolve", json=body,
                           headers=headers()).status_code == 200
        async with session_factory() as session:
            stored = await session.get(Ticket, item.id)
            assert (str(stored.category_id) if stored.category_id else None) == expected
            snapshot = await session.scalar(select(TicketCompletionSnapshot).where(
                TicketCompletionSnapshot.ticket_id == item.id,
            ))
            assert bool(snapshot.category_path) == (expected is not None)


@pytest.mark.anyio
async def test_admin_dialogs_moscow_day_bounds_in_utc_session(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession], api_deps: Any,
) -> None:
    actor_id = uuid.UUID(client.get("/api/v1/operator/me", headers=headers()).json()["operator_id"])
    async with session_factory() as session:
        actor = await session.get(Operator, actor_id)
        actor.role = OperatorRole.SUPERVISOR
        user = User(display_name="Day boundaries", ad_info={"login": "day.login"})
        session.add(user)
        await session.flush()
        tickets = []
        for index, at in enumerate((
            AT - timedelta(microseconds=1), AT,
            AT + timedelta(days=1, microseconds=-1), AT + timedelta(days=1),
        )):
            ticket = await make_ticket(
                session, user.id,
                TicketStatus.CLOSED if index % 2 else TicketStatus.RESOLVED, at=at,
            )
            ticket.assignee_id, ticket.updated_at = actor_id, at
            session.add(TicketRating(
                ticket_id=ticket.id, operator_id=actor_id, score=index + 1,
                review_text=f"Review {index}", created_at=at,
            ))
            tickets.append(ticket)
        open_ticket = await make_ticket(session, user.id, at=AT)
        open_ticket.assignee_id, open_ticket.updated_at = actor_id, AT
        await make_ticket(session, user.id, TicketStatus.CLOSED, at=AT)
        await session.commit()
    checked_timezones = []

    def set_utc(connection: Any) -> None:
        connection.exec_driver_sql("SET LOCAL TIME ZONE 'UTC'")
        checked_timezones.append(connection.exec_driver_sql("SHOW TIME ZONE").scalar_one())

    engine = api_deps.db._engine.sync_engine
    event.listen(engine, "begin", set_utc)
    try:
        path = f"/api/v1/admin/stats/operator/{actor_id}"
        params = {"date": "2026-11-10"}
        response = client.get(path + "/dialogs", params=params, headers=headers())
        assert response.status_code == 200, response.text
        dialogs = response.json()["dialogs"]
        assert [row["ticket_id"] for row in dialogs] == [str(t.id) for t in tickets[2:0:-1]]
        assert [row["score"] for row in dialogs] == [3, 2]
        assert [row["review"] for row in dialogs] == ["Review 2", "Review 1"]
        assert all(row["user_login"] == "day.login" for row in dialogs)
        card = client.get(path, params={**params, "period": "day"}, headers=headers()).json()
        assert card["chats"] == card["ratings_count"] == len(dialogs) == 2
        for filters, expected in (
            ({"min_score": 3}, [tickets[2]]), ({"max_score": 2}, [tickets[1]]),
            ({"min_score": 2, "max_score": 3}, tickets[2:0:-1]),
            ({"limit": 1}, [tickets[2]]),
        ):
            filtered = client.get(
                path + "/dialogs", params={**params, **filters}, headers=headers(),
            )
            assert filtered.status_code == 200, filtered.text
            assert [row["ticket_id"] for row in filtered.json()["dialogs"]] == [
                str(t.id) for t in expected
            ]
        for invalid in ("bad", "2026-02-30", "2026-1-10", "20261110", "2026-11-10T00:00:00Z",
                        "9999-12-31", "0001-01-01", " "):
            response = client.get(path + "/dialogs", params={"date": invalid}, headers=headers())
            assert response.status_code == 422, response.text
        for unfiltered in ({}, {"date": ""}):
            response = client.get(path + "/dialogs", params=unfiltered, headers=headers())
            assert len(response.json()["dialogs"]) == 4
    finally:
        event.remove(engine, "begin", set_utc)
    assert checked_timezones and set(checked_timezones) == {"UTC"}


@pytest.mark.anyio
async def test_legacy_export_moscow_timestamps_preserves_activity_order_and_limit(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        user = User(display_name="Legacy export")
        session.add(user)
        await session.flush()
        older = await make_ticket(session, user.id, TicketStatus.CLOSED, at=AT)
        newer = await make_ticket(session, user.id, TicketStatus.CLOSED, at=AT + timedelta(hours=1))
        older.updated_at = AT + timedelta(minutes=1)
        older_conversation = await session.get(Conversation, older.conversation_id)
        newer_conversation = await session.get(Conversation, newer.conversation_id)
        older_conversation.updated_at = AT + timedelta(days=3)
        newer_conversation.updated_at = AT
        session.add(TicketStatusHistory(
            ticket_id=older.id, kind=TicketHistoryKind.STATUS, to_status="CLOSED",
            changed_at=AT + timedelta(minutes=2),
        ))
        await session.commit()
    path = "/api/v1/operator/tickets/export.xlsx"
    params = {"user_id": str(user.id), "limit": 1}
    response = client.get(path, params=params, headers=headers())
    assert response.status_code == 200, response.text
    assert response.headers["Content-Type"] == (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    assert response.headers["Content-Disposition"].endswith('.xlsx"')
    assert "X-Export-Count" not in response.headers
    assert "X-Export-Truncated" not in response.headers
    rows = list(load_workbook(io.BytesIO(response.content)).active.values)
    assert len(rows) == 2
    assert rows[1][0] == str(older.id)
    assert rows[1][4:7] == ("10.11.2026 00:00", "10.11.2026 00:01", "10.11.2026 00:02")
    full = client.get(path, params={**params, "limit": 2}, headers=headers())
    full_rows = list(load_workbook(io.BytesIO(full.content)).active.values)[1:]
    assert [row[0] for row in full_rows] == [str(older.id), str(newer.id)]
    assert client.get(path, params={**params, "limit": 5001}, headers=headers()).status_code == 422
    history = client.get(BASE + "/tickets/export.xlsx", params=params, headers=headers())
    assert history.status_code == 422
    assert history.json()["error"]["code"] == "EXPORT_LIMIT_EXCEEDED"


@pytest.mark.anyio
@pytest.mark.parametrize("csv_fallback", [False, True])
async def test_export_category_and_theme_from_completion_snapshots(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession], api_deps: Any,
    monkeypatch: pytest.MonkeyPatch, csv_fallback: bool,
) -> None:
    async with session_factory() as session:
        user = User(display_name="Category export")
        root = TicketCategory(name="=Сеть")
        session.add_all([user, root])
        await session.flush()
        theme = TicketCategory(name="VPN", parent_id=root.id)
        current = TicketCategory(name="Текущая")
        session.add_all([theme, current])
        await session.flush()
        cases = {}
        for index, (path, events) in enumerate([
            ([{"category_id": str(root.id), "name": "=Сеть"},
              {"category_id": str(theme.id), "name": "VPN"}], 1),
            ([{"category_id": str(root.id), "name": "Только категория"}], 1),
            ([], 1),
            (None, 1),
            ([{"category_id": str(root.id), "name": "Новая"},
              {"category_id": str(theme.id), "name": "Тема новая"}], 2),
        ]):
            ticket = await make_ticket(
                session, user.id, TicketStatus.RESOLVED, at=AT + timedelta(minutes=index),
            )
            ticket.category_id = current.id
            for step in range(events):
                at = AT + timedelta(hours=1 + step)
                history = TicketStatusHistory(
                    ticket_id=ticket.id, kind=TicketHistoryKind.STATUS, to_status="RESOLVED",
                    changed_at=at,
                )
                session.add(history)
                await session.flush()
                if path is not None:
                    session.add(TicketCompletionSnapshot(
                        event_id=history.id, ticket_id=ticket.id, status="RESOLVED",
                        completed_at=at, reason="operator_resolved",
                        category_path=path if step == events - 1 else [
                            {"category_id": str(root.id), "name": "Старая"},
                        ],
                    ))
            cases[str(ticket.id)] = index
        await session.commit()
    if csv_fallback:
        import sys

        monkeypatch.setitem(sys.modules, "openpyxl", None)
    statements: list[str] = []

    def capture(*args: Any) -> None:
        statements.append(args[2])

    event.listen(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    try:
        response = client.get(
            BASE + "/tickets/export.xlsx", params={"user_id": str(user.id)}, headers=headers(),
        )
    finally:
        event.remove(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    assert response.status_code == 200, response.text
    assert sum("ticket_completion_snapshots" in sql for sql in statements) == 1
    if csv_fallback:
        lines = response.content.decode("utf-8-sig").splitlines()
        header, rows = lines[0].split(";"), [line.split(";") for line in lines[1:]]
    else:
        values = list(load_workbook(io.BytesIO(response.content)).active.values)
        header = list(values[0])
        rows = [["" if cell is None else cell for cell in row] for row in values[1:]]
    assert header[-3:-1] == ["Категория", "Тема"]
    assert header[-1] == "История диалога"
    by_case = {cases[row[0]]: (row[7], row[8]) for row in rows}
    assert by_case == {
        0: ("'=Сеть" if csv_fallback else "=Сеть", "VPN"),
        1: ("Только категория", ""),
        2: ("", ""),
        3: ("", ""),
        4: ("Новая", "Тема новая"),
    }
    report = client.get(
        BASE + "/tickets/export.json", params={"user_id": str(user.id)}, headers=headers(),
    ).json()
    assert report["columns"][-3:-1] == ["Категория", "Тема"]
    assert report["columns"][-1] == "История диалога"
    assert {cases[row[0]]: (row[7], row[8]) for row in report["rows"]} == {
        0: ("=Сеть", "VPN"),
        1: ("Только категория", ""),
        2: ("", ""),
        3: ("", ""),
        4: ("Новая", "Тема новая"),
    }


def test_export_dialog_column_formula_guard(monkeypatch: pytest.MonkeyPatch) -> None:
    import sys

    from app.services.export import _guard_cell, _render_tickets

    assert _guard_cell("=1+1") == "'=1+1"
    assert _guard_cell("\t=1") == "'\t=1"
    assert _guard_cell(" normal") == " normal"
    row = ["id", "Открыт", "user", "", "01.01.2026 00:00", "", "", "=Сеть", "VPN", "=1+1"]
    content, filename, _media = _render_tickets([row], "2026-12-07_1200")
    assert filename.endswith(".xlsx")
    sheet = load_workbook(io.BytesIO(content)).active
    assert sheet.cell(1, 10).value == "История диалога"
    cell = sheet.cell(2, 10)
    assert cell.data_type == "s" and cell.value == "=1+1"
    assert sheet.cell(2, 8).value == "=Сеть"
    monkeypatch.setitem(sys.modules, "openpyxl", None)
    content, filename, media = _render_tickets([row], "2026-12-07_1200")
    assert filename.endswith(".csv") and media == "text/csv"
    parsed = list(csv.reader(io.StringIO(content.decode("utf-8-sig")), delimiter=";"))
    assert parsed[0][-1] == "История диалога"
    assert parsed[1][-1] == "'=1+1"
    assert parsed[1][7] == "'=Сеть"


@pytest.mark.anyio
@pytest.mark.parametrize("csv_fallback", [False, True])
async def test_export_dialog_column_matches_history_conversation(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession], api_deps: Any,
    monkeypatch: pytest.MonkeyPatch, csv_fallback: bool,
) -> None:
    suffix = uuid.uuid4().hex[:8]
    async with session_factory() as session:
        user = User(display_name="Тег", ad_info={"full_name": "Иванов Иван"})
        blank = User(display_name="")
        named = Operator(email=f"maria-{suffix}@corp.test", display_name="Мария")
        nameless = Operator(email=f"noname-{suffix}@corp.test", display_name=None)
        session.add_all([user, blank, named, nameless])
        await session.flush()
        ticket = await make_ticket(session, user.id, at=AT)
        other = await make_ticket(session, user.id, at=AT + timedelta(hours=1))
        empty = await make_ticket(session, user.id, at=AT + timedelta(hours=2))
        huge = await make_ticket(session, user.id, at=AT + timedelta(hours=3))
        session.add_all([
            Message(
                conversation_id=ticket.conversation_id, sequence_no=99,
                author_type=MessageAuthorType.USER, author_user_id=user.id,
                text="Раньше по времени", created_at=AT - timedelta(minutes=1),
            ),
            Message(
                conversation_id=ticket.conversation_id, sequence_no=1,
                author_type=MessageAuthorType.USER, author_user_id=blank.id,
                text="Первая\r\nстрока", created_at=AT,
            ),
            Message(
                conversation_id=ticket.conversation_id, sequence_no=2,
                author_type=MessageAuthorType.SYSTEM, text="Сессия закрыта",
                created_at=AT + timedelta(minutes=1),
            ),
            Message(
                conversation_id=ticket.conversation_id, sequence_no=3,
                author_type=MessageAuthorType.AI, text="=2+2",
                created_at=AT + timedelta(minutes=2),
            ),
            reply := Message(
                conversation_id=ticket.conversation_id, sequence_no=4,
                author_type=MessageAuthorType.OPERATOR, author_operator_id=named.id,
                text="Ответ", created_at=AT + timedelta(minutes=3),
            ),
            Message(
                conversation_id=ticket.conversation_id, sequence_no=5,
                author_type=MessageAuthorType.OPERATOR, text="Без имени",
                created_at=AT + timedelta(minutes=4),
            ),
            InternalNote(
                conversation_id=ticket.conversation_id, author_id=nameless.id,
                body="секрет\nзаметки", created_at=AT + timedelta(seconds=90),
            ),
            Message(
                conversation_id=other.conversation_id, sequence_no=1,
                author_type=MessageAuthorType.USER, author_user_id=user.id, text="ЧУЖОЙ ДИАЛОГ",
            ),
            Message(
                conversation_id=huge.conversation_id, sequence_no=1,
                author_type=MessageAuthorType.USER, author_user_id=user.id, text="KEEP",
                created_at=AT,
            ),
            Message(
                conversation_id=huge.conversation_id, sequence_no=2,
                author_type=MessageAuthorType.AI, text="X" * 40000,
                created_at=AT + timedelta(minutes=1),
            ),
            Message(
                conversation_id=huge.conversation_id, sequence_no=3,
                author_type=MessageAuthorType.SYSTEM, text="TAIL",
                created_at=AT + timedelta(minutes=2),
            ),
        ])
        await session.flush()
        session.add(MessageAttachment(
            conversation_id=ticket.conversation_id, message_id=reply.id,
            file_name="screen.png", mime_type="image/png", size_bytes=4,
            storage_key=uuid.uuid4().hex,
        ))
        await session.commit()
        ticket_id, other_id, empty_id, huge_id = (
            str(ticket.id), str(other.id), str(empty.id), str(huge.id),
        )
    if csv_fallback:
        import sys

        monkeypatch.setitem(sys.modules, "openpyxl", None)
    statements: list[str] = []

    def capture(*args: Any) -> None:
        statements.append(args[2])

    event.listen(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    try:
        response = client.get(
            BASE + "/tickets/export.xlsx", params={"user_id": str(user.id)}, headers=headers(),
        )
    finally:
        event.remove(api_deps.db._engine.sync_engine, "before_cursor_execute", capture)
    assert response.status_code == 200, response.text
    assert sum("FROM messages" in sql for sql in statements) == 1
    assert sum("FROM internal_notes" in sql for sql in statements) == 1
    expected = "\n".join([
        "09.11.2026 23:59 · Иванов Иван · Раньше по времени",
        "10.11.2026 00:00 · Пользователь · Первая строка",
        "10.11.2026 00:01 · Система · Сессия закрыта",
        "10.11.2026 00:01 · Внутренняя заметка · noname-" + suffix + " · секрет заметки",
        "10.11.2026 00:02 · ИИ · =2+2",
        "10.11.2026 00:03 · Мария · Ответ · Вложения: screen.png",
        "10.11.2026 00:04 · Оператор · Без имени",
    ])
    if csv_fallback:
        parsed = list(csv.reader(io.StringIO(response.content.decode("utf-8-sig")), delimiter=";"))
        header, data = parsed[0], parsed[1:]
        dialogs = {row[0]: row[-1] for row in data}
    else:
        sheet = load_workbook(io.BytesIO(response.content)).active
        header = [cell.value for cell in sheet[1]]
        dialogs = {}
        for row in sheet.iter_rows(min_row=2):
            dialogs[row[0].value] = row[-1].value or ""
            if row[-1].value:
                assert row[-1].data_type == "s"
    assert "\n" in dialogs[ticket_id]
    assert header[:9] == [
        "ID", "Статус", "Пользователь", "Оператор", "Создано", "Обновлено", "Закрыто",
        "Категория", "Тема",
    ]
    assert header[-1] == "История диалога"
    assert dialogs[ticket_id] == expected
    assert "UTC" not in dialogs[ticket_id]
    assert "ЧУЖОЙ ДИАЛОГ" not in dialogs[ticket_id]
    assert dialogs[other_id] != dialogs[ticket_id]
    assert "ЧУЖОЙ ДИАЛОГ" in dialogs[other_id]
    assert dialogs[empty_id] == ""
    assert dialogs[huge_id].endswith(" … обрезано")
    assert "KEEP" in dialogs[huge_id] and "TAIL" not in dialogs[huge_id]
    assert "X" * 50 not in dialogs[huge_id]
    assert len(dialogs[huge_id]) <= 32767
    assert "\n" not in dialogs[huge_id]
    report = client.get(
        BASE + "/tickets/export.json", params={"user_id": str(user.id)}, headers=headers(),
    ).json()
    assert report["columns"][-1] == "История диалога"
    json_dialogs = {row[0]: row[-1] for row in report["rows"]}
    assert json_dialogs[ticket_id] == expected
    assert json_dialogs[huge_id] == dialogs[huge_id]
    assert json_dialogs[empty_id] == ""
    assert "=2+2" in json_dialogs[ticket_id]
    assert not json_dialogs[ticket_id].lstrip().startswith("=")
