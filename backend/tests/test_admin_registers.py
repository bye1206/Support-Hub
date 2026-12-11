import asyncio
import csv
import io
import json
import sys
import threading
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from openpyxl.worksheet import _writer as worksheet_writer
from sqlalchemy import event, insert, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.admin import router as admin_router
from app.api.admin_registers import router as registers_router
from app.errors import ApiError
from app.models import (
    AuditActorType,
    AuditLog,
    Operator,
    OperatorRole,
    Ticket,
    TicketRating,
    User,
    UserIdentity,
    UserInteractionRating,
)
from app.services import admin_export
from tests.test_history_api import make_ticket
from tests.test_operator_api import api_deps as api_deps
from tests.test_operator_api import client as client
from tests.test_operator_api import headers
from tests.test_operator_api import operator_env as operator_env

BASE = "/api/v1/admin"
AT = datetime(2026, 11, 9, 21, tzinfo=UTC)
SF = async_sessionmaker[AsyncSession]
AUDIT_KEYS = {"audit_id", "actor_type", "action", "entity_type", "entity_id", "created_at"}
REVIEW_KEYS = {
    "record_key", "direction", "source_id", "ticket_id", "conversation_id", "user_id", "user_name",
    "user_login", "score", "comment", "created_at", "reviewed_at", "operator_id", "operator_name",
    "target",
}


async def promote(client: TestClient, factory: SF, email: str = "op1@corp.test") -> uuid.UUID:
    actor_id = uuid.UUID(client.get(
        "/api/v1/operator/me", headers=headers(email=email),
    ).json()["operator_id"])
    async with factory() as session:
        await session.execute(update(Operator).where(Operator.id == actor_id).values(
            role=OperatorRole.SUPERVISOR,
        ))
        await session.commit()
    return actor_id


@pytest.mark.anyio
async def test_roles_and_single_route(client: TestClient, session_factory: SF) -> None:
    paths = [BASE + suffix for suffix in ("/reviews", "/audit", "/audit/export.xlsx")]
    for path in paths:
        assert client.get(path).status_code == 401
        assert client.get(path, headers=headers()).status_code == 403
        assert sum(getattr(route, "path", None) == path
                   for route in [*admin_router.routes, *registers_router.routes]) == 1
    actor_id = await promote(client, session_factory)
    for role in (OperatorRole.SUPERVISOR, OperatorRole.ADMIN):
        async with session_factory() as session:
            await session.execute(update(Operator).where(Operator.id == actor_id).values(role=role))
            await session.commit()
        for path in paths:
            response = client.get(path, headers=headers())
            assert response.status_code == 200, response.text
    async with session_factory() as session:
        await session.execute(update(Operator).where(Operator.id == actor_id).values(
            is_active=False,
        ))
        await session.commit()
    for path in paths:
        assert client.get(path, headers=headers()).status_code == 403


@pytest.mark.anyio
async def test_review_keyset_summary_attribution_and_no_writes(
    client: TestClient, session_factory: SF, api_deps: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor_id = await promote(client, session_factory)
    second_id = await promote(client, session_factory, "second@corp.test")
    async with session_factory() as session:
        user = User(display_name="Review User", ad_info={"login": "user.login"})
        recipient = Operator(email="recipient@corp.test", display_name="Recipient", is_active=False)
        session.add_all([user, recipient])
        await session.flush()
        expected = []
        for _ in range(62):
            ticket = await make_ticket(session, user.id, at=AT - timedelta(days=90))
            ticket.assignee_id = second_id
            rating = TicketRating(
                ticket_id=ticket.id, score=2, review_text="Full support " + "x" * 2000,
                created_at=AT, reviewed_at=AT + timedelta(days=2),
                operator_id=recipient.id, target="OPERATOR",
            )
            session.add(rating)
            session.add(UserInteractionRating(
                ticket_id=ticket.id, author_id=actor_id, score=5, comment="Full interaction\ntext",
                created_at=AT,
            ))
            await session.flush()
            expected.extend([(AT.isoformat(), "support", str(rating.id)),
                             (AT.isoformat(), "interaction", str(ticket.id))])
        await session.commit()
    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(
        return_value=json.dumps({"operator_id": str(actor_id)}),
    ), raising=False)
    statements: list[tuple[str, Any]] = []

    def capture(*args: Any) -> None:
        statements.append((args[2], args[3]))

    engine = api_deps.db._engine.sync_engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        response = client.get(BASE + "/reviews", headers=headers())
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    assert response.status_code == 200, response.text
    body = response.json()
    assert len(body["items"]) == 50 and body["has_more"]
    assert body["summary"] == {
        "support": {"count": 62, "average": 2.0, "with_text": 62},
        "interaction": {"count": 62, "average": 5.0, "with_text": 62},
    }
    assert all(set(row) == REVIEW_KEYS for row in body["items"])
    assert len(statements) == 3
    assert all(sql.lstrip().startswith("SELECT") for sql, _ in statements)
    assert "UNION ALL" in statements[1][0] and "LIMIT" in statements[1][0]
    assert "OFFSET" not in statements[1][0] and 51 in statements[1][1]
    assert "ad_photo" not in statements[1][0]
    async with session_factory() as session:
        await session.execute(update(Ticket).values(assignee_id=second_id, updated_at=AT))
        await session.execute(update(TicketRating).values(reviewed_at=AT + timedelta(days=5)))
        await session.commit()
    rows = body["items"]
    cursor = body["next_cursor"]
    while cursor:
        page = client.get(BASE + "/reviews", params={"cursor": cursor}, headers=headers()).json()
        assert page["summary"] == body["summary"]
        rows.extend(page["items"])
        cursor = page["next_cursor"]
    assert [(row["created_at"], row["direction"], row["source_id"]) for row in rows] == sorted(
        expected, reverse=True,
    )
    assert len({row["record_key"] for row in rows}) == 124
    assert len({row["ticket_id"] for row in rows}) == 62
    for row in rows:
        assert row["user_name"] == "Review User" and row["user_login"] == "user.login"
        if row["direction"] == "support":
            assert row["operator_id"] == str(recipient.id) and row["operator_name"] == "Recipient"
            assert row["comment"] == "Full support " + "x" * 2000
        else:
            assert row["operator_id"] == str(actor_id) and row["reviewed_at"] is None
            assert row["target"] is None and row["comment"] == "Full interaction\ntext"
    for operator_id, direction in ((recipient.id, "support"), (actor_id, "interaction")):
        filtered = client.get(BASE + "/reviews", params={
            "operator_id": str(operator_id), "limit": 100,
        }, headers=headers()).json()
        assert len(filtered["items"]) == 62
        assert {row["direction"] for row in filtered["items"]} == {direction}
    assert client.get(BASE + "/reviews", params={
        "operator_id": str(second_id),
    }, headers=headers()).json()["items"] == []
    for changed in ({"direction": "support"}, {"min_score": 1}, {"has_text": "true"},
                    {"ticket_id": str(ticket.id)}, {"user": "Review"},
                    {"created_from": AT.isoformat()}, {"operator_id": str(recipient.id)}):
        assert client.get(BASE + "/reviews", params={
            **changed, "cursor": body["next_cursor"],
        }, headers=headers()).status_code == 422
    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(return_value=None), raising=False)
    assert client.get(BASE + "/reviews", params={
        "cursor": body["next_cursor"],
    }, headers=headers(email="second@corp.test")).status_code == 422
    assert client.get(BASE + "/reviews", params={
        "cursor": body["next_cursor"][:-1] + "!",
    }, headers=headers()).status_code == 422


@pytest.mark.anyio
async def test_review_filters_dates_targets_and_empty_summary(
    client: TestClient, session_factory: SF,
) -> None:
    actor_id = await promote(client, session_factory)
    async with session_factory() as session:
        user = User(display_name="Name 100%", email="find@example.test")
        session.add(user)
        await session.flush()
        session.add_all([UserIdentity(user_id=user.id, channel_type="tag", external_user_id="one",
                                      external_user_name="tag.login"),
                         UserIdentity(user_id=user.id, channel_type="other", external_user_id="two",
                                      external_user_name="tag.login")])
        ids = []
        for index, at in enumerate((AT - timedelta(microseconds=1), AT,
                                    AT + timedelta(days=1, microseconds=-1),
                                    AT + timedelta(days=1))):
            ticket = await make_ticket(session, user.id, at=AT - timedelta(days=30))
            ids.append(str(ticket.id))
            session.add(TicketRating(
                ticket_id=ticket.id, score=index + 1, created_at=at,
                reviewed_at=AT + timedelta(days=20), review_text=" \t\n" if index == 1 else "text",
                target=("AI", None, "legacy", "OPERATOR")[index],
            ))
            session.add(UserInteractionRating(
                ticket_id=ticket.id, author_id=actor_id, score=5, comment=None, created_at=at,
            ))
        await session.commit()
    params = {"created_from": "2026-11-10T00:00:00+03:00",
              "created_to": "2026-11-11T00:00:00+03:00"}
    response = client.get(BASE + "/reviews", params=params, headers=headers())
    assert response.status_code == 200, response.text
    body = response.json()
    assert len(body["items"]) == 4
    assert {row["ticket_id"] for row in body["items"]} == set(ids[1:3])
    assert body["summary"] == {
        "support": {"count": 2, "average": 2.5, "with_text": 1},
        "interaction": {"count": 2, "average": 5.0, "with_text": 0},
    }
    for search in (str(user.id), "name", "100%", "TAG.LOGIN", "FIND@example.test"):
        found = client.get(BASE + "/reviews", params={**params, "user": search}, headers=headers())
        assert len(found.json()["items"]) == 4
        assert all(row["user_login"] == "tag.login" for row in found.json()["items"])
    for extra, expected in (
        ({"min_score": 3, "max_score": 3}, 1), ({"min_score": 3}, 3), ({"max_score": 2}, 1),
        ({"has_text": "true"}, 1), ({"has_text": "false"}, 3),
        ({"direction": "support", "target": "unknown"}, 2),
        ({"direction": "support", "target": "AI"}, 0), ({"ticket_id": ids[1]}, 2),
    ):
        page = client.get(BASE + "/reviews", params={**params, **extra}, headers=headers()).json()
        assert len(page["items"]) == expected
        assert sum(value["count"] for value in page["summary"].values()) == expected
    for target in ("AI", "OPERATOR"):
        page = client.get(BASE + "/reviews", params={
            "direction": "support", "target": target,
        }, headers=headers()).json()
        assert len(page["items"]) == 1 and page["items"][0]["target"] == target
    empty = client.get(BASE + "/reviews", params={"user": "absent"}, headers=headers()).json()
    assert empty == {"items": [], "next_cursor": None, "has_more": False, "summary": {
        "support": {"count": 0, "average": None, "with_text": 0},
        "interaction": {"count": 0, "average": None, "with_text": 0},
    }}


@pytest.mark.anyio
async def test_validation(client: TestClient, session_factory: SF) -> None:
    await promote(client, session_factory)
    common = [{"limit": 0}, {"limit": 101}, {"cursor": ""}, {"cursor": "broken"},
              {"cursor": "a" * 2049}, {"created_from": "2026-11-10T00:00:00"},
              {"created_to": "2026-11-10"}, {"created_from": "1794355200"},
              {"created_from": "2026-02-30T00:00:00Z"},
              {"created_from": "2026-11-11T00:00:00Z", "created_to": "2026-11-10T00:00:00Z"},
              {"created_from": AT.isoformat(), "created_to": AT.isoformat()}]
    for path in ("/reviews", "/audit"):
        for params in common:
            response = client.get(BASE + path, params=params, headers=headers())
            assert response.status_code == 422, response.text
    for params in ({"direction": "bad"}, {"min_score": 0}, {"max_score": 6},
                   {"min_score": 4, "max_score": 3}, {"has_text": "bad"}, {"ticket_id": "abcd"},
                   {"operator_id": "bad"}, {"target": "AI"},
                   {"direction": "interaction", "target": "OPERATOR"},
                   {"direction": "support", "target": "bad"}):
        assert client.get(BASE + "/reviews", params=params, headers=headers()).status_code == 422
    for params in ({"actor_type": "bad"}, {"entity_id": "abcd"}, {"action": "a" * 101},
                   {"entity_type": "e" * 51}):
        for path in ("/audit", "/audit/export.xlsx"):
            assert client.get(BASE + path, params=params, headers=headers()).status_code == 422
    assert client.get(BASE + "/audit/export.xlsx", params={"limit": 5001},
                      headers=headers()).status_code == 422


@pytest.mark.anyio
async def test_audit_keyset_metadata_export_filters_and_sql(
    client: TestClient, session_factory: SF, api_deps: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    actor_id = await promote(client, session_factory)
    await promote(client, session_factory, "second@corp.test")
    entity_id = uuid.uuid4()

    def deny_tempfile(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("Export must not create temporary files")

    monkeypatch.setattr(worksheet_writer, "create_temporary_file", deny_tempfile)
    async with session_factory() as session:
        entries = [AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor_id, action="=danger()",
            entity_type="ticket", entity_id=entity_id, created_at=AT,
            details={"password": "DO_NOT_EXPOSE", "email": "PRIVATE@example.test"},
        ) for _ in range(103)]
        entries[-1].created_at = AT + timedelta(days=1, microseconds=-1)
        session.add_all(entries)
        session.add_all([AuditLog(actor_type=AuditActorType.SYSTEM, action="other",
                                 entity_type="user", created_at=AT),
                         AuditLog(actor_type=AuditActorType.OPERATOR, action="=danger()",
                                  entity_type="ticket", entity_id=entity_id,
                                  created_at=AT + timedelta(days=1))])
        await session.commit()
    params = {"action": "=danger()", "actor_type": "OPERATOR", "entity_type": "ticket",
              "entity_id": str(entity_id), "created_from": AT.isoformat(),
              "created_to": (AT + timedelta(days=1)).isoformat()}
    statements: list[tuple[str, Any]] = []

    def capture(*args: Any) -> None:
        statements.append((args[2], args[3]))

    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(
        return_value=json.dumps({"operator_id": str(actor_id)}),
    ), raising=False)
    engine = api_deps.db._engine.sync_engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        first = client.get(BASE + "/audit", params=params, headers=headers())
        export = client.get(BASE + "/audit/export.xlsx", params={
            **params, "cursor": "ignored-page-cursor",
        }, headers=headers())
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    assert first.status_code == export.status_code == 200
    assert all(sql.lstrip().startswith("SELECT") for sql, _ in statements)
    audit_sql = [(sql, args) for sql, args in statements if "FROM audit_logs" in sql]
    assert len(audit_sql) == 2
    assert 51 in audit_sql[0][1] and 5001 in audit_sql[1][1]
    for sql, _ in audit_sql:
        assert "details" not in sql and "actor_id" not in sql
        assert "LIMIT" in sql and "OFFSET" not in sql
        assert "created_at >=" in sql and "created_at <" in sql
    body = first.json()
    assert len(body["entries"]) == 50
    rows = body["entries"]
    cursor = body["next_cursor"]
    while cursor:
        response = client.get(BASE + "/audit", params={**params, "cursor": cursor},
                              headers=headers())
        assert response.status_code == 200, response.text
        page = response.json()
        rows.extend(page["entries"])
        cursor = page["next_cursor"]
    expected_ids = [str(row.id) for row in sorted(
        entries, key=lambda row: (row.created_at, row.id), reverse=True,
    )]
    assert [row["audit_id"] for row in rows] == expected_ids
    assert all(set(row) == AUDIT_KEYS for row in rows)
    assert "DO_NOT_EXPOSE" not in first.text and "PRIVATE@example.test" not in first.text
    assert export.headers["X-Export-Count"] == "103"
    assert export.headers["X-Export-Truncated"] == "false"
    assert export.headers["Content-Disposition"].endswith('.xlsx"')
    workbook = load_workbook(io.BytesIO(export.content))
    values = list(workbook.active.values)
    assert [row[0] for row in values[1:]] == expected_ids
    assert len(values[0]) == 6
    assert values[1][2] == "'=danger()" and workbook.active["C2"].data_type == "s"
    assert values[1][5] == "2026-11-10T23:59:59.999999+03:00"
    assert values[2][5] == "2026-11-10T00:00:00+03:00"
    assert "DO_NOT_EXPOSE" not in str(values) and "PRIVATE@example.test" not in str(values)
    for changed in ({"action": "other"}, {"actor_type": "SYSTEM"}, {"entity_type": "user"},
                    {"entity_id": str(uuid.uuid4())},
                    {"created_to": (AT + timedelta(days=2)).isoformat()}):
        assert client.get(BASE + "/audit", params={
            **params, **changed, "cursor": body["next_cursor"],
        }, headers=headers()).status_code == 422
    monkeypatch.setattr(api_deps.redis, "get_string", AsyncMock(return_value=None), raising=False)
    assert client.get(BASE + "/audit", params={**params, "cursor": body["next_cursor"]},
                      headers=headers(email="second@corp.test")).status_code == 422
    assert client.get(BASE + "/reviews", params={"cursor": body["next_cursor"]},
                      headers=headers()).status_code == 422
    small = client.get(BASE + "/audit/export.xlsx", params={**params, "limit": 100},
                       headers=headers())
    assert small.status_code == 422 and small.json()["error"]["code"] == "EXPORT_LIMIT_EXCEEDED"
    monkeypatch.setitem(sys.modules, "openpyxl", None)
    fallback = client.get(BASE + "/audit/export.xlsx", params=params, headers=headers())
    assert fallback.status_code == 200
    assert fallback.headers["Content-Type"] == "text/csv; charset=utf-8"
    assert fallback.headers["Content-Disposition"].endswith('.csv"')
    assert fallback.content.startswith(b"\xef\xbb\xbf")
    csv_rows = list(csv.reader(io.StringIO(fallback.content.decode("utf-8-sig")), delimiter=";"))
    assert csv_rows == [list(row) for row in values]


@pytest.mark.anyio
async def test_export_5000_cap(client: TestClient, session_factory: SF) -> None:
    await promote(client, session_factory)
    async with session_factory() as session:
        await session.execute(insert(AuditLog), [{
            "actor_type": AuditActorType.SYSTEM, "action": "bulk", "entity_type": "test",
            "created_at": AT,
        } for _ in range(5000)])
        session.add(AuditLog(
            actor_type=AuditActorType.SYSTEM, action="overflow", entity_type="test",
        ))
        await session.commit()
    response = client.get(BASE + "/audit/export.xlsx", headers=headers())
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "EXPORT_LIMIT_EXCEEDED"
    full = client.get(BASE + "/audit/export.xlsx", params={"action": "bulk"}, headers=headers())
    assert full.status_code == 200 and full.headers["X-Export-Count"] == "5000"
    assert len(list(load_workbook(io.BytesIO(full.content)).active.values)) == 5001
    empty = client.get(BASE + "/audit/export.xlsx", params={"action": "absent"}, headers=headers())
    assert empty.status_code == 200 and empty.headers["X-Export-Count"] == "0"


@pytest.mark.anyio
async def test_export_off_loop_concurrency_cancellation_and_formula_cells(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for value in ("=1+1", " +cmd", "-1", "@SUM(A1)", "\ttext", "\rtext", "\ntext"):
        assert admin_export.safe_cell(value) == "'" + value
    assert admin_export.safe_cell("normal") == "normal"
    loop_thread = threading.get_ident()
    workers: list[int] = []
    release = threading.Event()

    def render(rows: list[dict[str, Any]]) -> tuple[bytes, str, str]:
        workers.append(threading.get_ident())
        assert release.wait(5)
        return b"done", "audit.xlsx", "test"

    monkeypatch.setattr(admin_export, "render_audit", render)

    async def export() -> tuple[bytes, str, str]:
        async with admin_export.export_slot():
            return await admin_export.build_audit_export([])

    first, second = asyncio.create_task(export()), asyncio.create_task(export())
    try:
        async with asyncio.timeout(4):
            while len(workers) < 2:
                await asyncio.sleep(0.01)
        assert loop_thread not in workers
        with pytest.raises(ApiError) as busy:
            await export()
        assert busy.value.code == "EXPORT_BUSY" and busy.value.status_code == 429
        first.cancel()
        await asyncio.sleep(0.01)
        with pytest.raises(ApiError):
            await export()
    finally:
        release.set()
        results = await asyncio.gather(first, second, return_exceptions=True)
    assert isinstance(results[0], asyncio.CancelledError)
    assert results[1] == (b"done", "audit.xlsx", "test")
    assert await export() == (b"done", "audit.xlsx", "test")
