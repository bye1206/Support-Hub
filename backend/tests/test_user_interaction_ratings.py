import asyncio
import json
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from fastapi import FastAPI
from sqlalchemy import (
    CheckConstraint,
    SmallInteger,
    Table,
    event,
    func,
    inspect,
    select,
    text,
    update,
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api import admin, operator
from app.auth.sessions import SESSION_PREFIX
from app.domain.exceptions import StateConflict, TransitionNotAllowed
from app.errors import install_error_handlers
from app.infra.redis_client import EVENTS_CHANNEL
from app.models import (
    AuditLog,
    Conversation,
    DialogMode,
    Message,
    Operator,
    OperatorRole,
    OutboxEvent,
    OutboxStatus,
    PresenceStatus,
    Ticket,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
    User,
    UserInteractionRating,
)
from app.repositories.routing import RoutingRepository
from app.services.outbox import OutboxService
from app.services.tickets import TicketService
from app.worker import tasks
from tests.conftest import BACKEND_DIR

pytestmark = pytest.mark.anyio


async def seed(session_factory, *, user_id=None, actor_id=None, status=TicketStatus.OPEN):
    async with session_factory() as session, session.begin():
        if user_id is None:
            user = User(display_name="Rated user")
            session.add(user)
            await session.flush()
            user_id = user.id
        if actor_id is None:
            actor = Operator(
                email=f"{uuid.uuid4()}@corp.test", display_name="Resolving operator",
                presence_status=PresenceStatus.OFFLINE,
            )
            session.add(actor)
            await session.flush()
            actor_id = actor.id
        conversation = Conversation(user_id=user_id, mode=DialogMode.HUMAN_ACTIVE)
        session.add(conversation)
        await session.flush()
        ticket = Ticket(
            user_id=user_id, conversation_id=conversation.id, status=status,
            sla_deadline=datetime.now(UTC) + timedelta(minutes=15),
        )
        session.add(ticket)
        await session.flush()
        return ticket, actor_id


@pytest.fixture
async def api(session_factory):
    from tests.test_operator_presence_guard import FakeRedis

    tokens: dict[str, str] = {}
    store = FakeRedis()
    store.values = tokens
    redis = SimpleNamespace(
        get_string=AsyncMock(side_effect=lambda key: tokens.get(key)),
        publish_event=AsyncMock(),
        eval=store.eval,
        lock=store.lock,
    )
    app = FastAPI()
    app.state.deps = SimpleNamespace(
        db=SimpleNamespace(session_factory=session_factory), redis=redis
    )
    install_error_handlers(app)
    app.include_router(operator.router)
    app.include_router(admin.router)

    def headers(actor_id):
        token = f"interaction-test-{actor_id}"
        tokens[SESSION_PREFIX + token] = json.dumps({"operator_id": str(actor_id)})
        return {"Authorization": f"Bearer {token}"}

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        yield client, headers, redis


def resolve_url(ticket):
    return f"/api/v1/operator/tickets/{ticket.id}/resolve"


def history_url(ticket):
    return f"/api/v1/operator/users/{ticket.user_id}/interaction-ratings"


async def counts(session_factory):
    async with session_factory() as session:
        return {
            model.__tablename__: await session.scalar(select(func.count()).select_from(model))
            for model in (
                Message, AuditLog, TicketStatusHistory, OutboxEvent,
                UserInteractionRating, TicketRating,
            )
        }


@pytest.mark.parametrize("score", range(1, 6))
async def test_all_scores_optional_comment_and_exact_replay(session_factory, api, score):
    ticket, actor_id = await seed(session_factory)
    client, headers, redis = api
    payload = {"interaction_rating": {"score": score}}
    response = await client.post(resolve_url(ticket), headers=headers(actor_id), json=payload)
    assert response.status_code == 200
    assert response.json() == {
        "ticket_id": str(ticket.id), "status": "RESOLVED",
        "interaction_rating": {"score": score, "comment": None}, "already_resolved": False,
    }
    before = await counts(session_factory)
    for comment in (None, "", " \n\t "):
        response = await client.post(
            resolve_url(ticket), headers=headers(actor_id),
            json={"interaction_rating": {"score": score, "comment": comment}},
        )
        assert response.status_code == 200
        assert response.json()["already_resolved"] is True
    assert await counts(session_factory) == before == {
        "messages": 1, "audit_logs": 1, "ticket_status_history": 1,
        # 2 = rating request outbound + the workspace fan-out; the third is
        # the orchestrator stats push snapshot (tech doc v1.1).
        "outbox_events": 3, "user_interaction_ratings": 1, "ticket_ratings": 0,
    }
    assert redis.publish_event.await_count == 1
    async with session_factory() as session:
        rating = await session.get(UserInteractionRating, ticket.id)
        assert rating.author_id == actor_id
        assert rating.created_at.utcoffset() is not None
        outbound = await session.scalar(
            select(OutboxEvent).where(OutboxEvent.event_type == "message.outbound")
        )
        assert set(outbound.payload) == {
            "message_id", "conversation_id", "ticket_id", "rating_request"
        }
        assert outbound.payload["rating_request"] is True
        stored = await session.get(Ticket, ticket.id)
        assert stored.rating_target == "OPERATOR"
        assert stored.rating_operator_id == actor_id
        workspace = await session.scalar(
            select(OutboxEvent).where(OutboxEvent.event_type == "tickets.changed")
        )
        assert workspace.payload == {
            "reason": "interaction_rating.created",
            "ticket_id": str(ticket.id), "user_id": str(ticket.user_id),
        }
        assert workspace.idempotency_key == f"interaction_rating.created:{ticket.id}"


@pytest.mark.parametrize("body", [None, {}, {"interaction_rating": None}])
async def test_skip_compatible_verified_by_audit(session_factory, api, body):
    ticket, actor_id = await seed(session_factory)
    client, headers, _ = api
    kwargs = {} if body is None else {"json": body}
    first = await client.post(resolve_url(ticket), headers=headers(actor_id), **kwargs)
    assert first.status_code == 200
    assert first.json()["interaction_rating"] is None
    assert first.json()["already_resolved"] is False
    before = await counts(session_factory)
    replay = await client.post(resolve_url(ticket), headers=headers(actor_id), json={})
    assert replay.status_code == 200
    assert replay.json()["already_resolved"] is True
    changed = await client.post(
        resolve_url(ticket), headers=headers(actor_id), json={"interaction_rating": {"score": 5}}
    )
    assert changed.status_code == 409
    _, other_actor = await seed(session_factory)
    assert (await client.post(resolve_url(ticket), headers=headers(other_actor))).status_code == 409
    assert await counts(session_factory) == before
    assert before["user_interaction_ratings"] == 0
    # 1 = rating-request outbound, 2 = the orchestrator stats push snapshot
    # of the closure (tech doc v1.1).
    assert before["outbox_events"] == 2


@pytest.mark.parametrize("comment,expected", [
    ("  Helpful\ninteraction  ", "Helpful\ninteraction"),
    ("я" * 10000, "я" * 10000),
])
async def test_comment_normalization_and_limit(session_factory, api, comment, expected):
    ticket, actor_id = await seed(session_factory)
    client, headers, _ = api
    payload = {"interaction_rating": {"score": 1, "comment": comment}}
    result = await client.post(resolve_url(ticket), headers=headers(actor_id), json=payload)
    assert result.status_code == 200
    assert result.json()["interaction_rating"]["comment"] == expected
    payload["interaction_rating"]["comment"] = expected
    replay = await client.post(resolve_url(ticket), headers=headers(actor_id), json=payload)
    assert replay.status_code == 200
    assert replay.json()["already_resolved"] is True
    history = (await client.get(history_url(ticket), headers=headers(actor_id))).json()
    assert history["items"][0]["comment"] == expected


@pytest.mark.parametrize("rating", [
    {}, {"score": 0}, {"score": 6}, {"score": 1.0}, {"score": 1.5},
    {"score": True}, {"score": False}, {"score": "5"}, {"score": None},
    {"score": 5, "comment": 4}, {"score": 5, "comment": True},
    {"score": 5, "comment": "x" * 10001}, {"score": 5, "comment": " " * 10001},
    {"score": 5, "author_id": str(uuid.uuid4())},
    {"score": 5, "user_id": str(uuid.uuid4())},
    {"score": 5, "ticket_id": str(uuid.uuid4())},
    {"score": 5, "created_at": "2026-01-01"}, [], "5", 5, True,
])
async def test_invalid_rating_no_side_effects(session_factory, api, rating):
    ticket, actor_id = await seed(session_factory)
    client, headers, _ = api
    response = await client.post(
        resolve_url(ticket), headers=headers(actor_id), json={"interaction_rating": rating}
    )
    assert response.status_code == 422
    assert not any((await counts(session_factory)).values())
    async with session_factory() as session:
        assert (await session.get(Ticket, ticket.id)).status == TicketStatus.OPEN


@pytest.mark.parametrize("body", ['null', '[]', 'true', '5', '"text"', '{',
                                   '{"author_id":"spoof"}', '{"score":5}'])
async def test_malformed_and_extra_top_level_fields(session_factory, api, body):
    ticket, actor_id = await seed(session_factory)
    client, headers, _ = api
    response = await client.post(
        resolve_url(ticket), headers={**headers(actor_id), "Content-Type": "application/json"},
        content=body,
    )
    assert response.status_code == 422
    assert not any((await counts(session_factory)).values())


@pytest.mark.parametrize("change", [
    None, {"score": 3}, {"score": 4, "comment": "changed"},
])
async def test_changed_rating_conflicts(session_factory, api, change):
    ticket, actor_id = await seed(session_factory)
    client, headers, _ = api
    payload = {"interaction_rating": {"score": 4, "comment": "original"}}
    assert (await client.post(resolve_url(ticket), headers=headers(actor_id), json=payload)
            ).status_code == 200
    before = await counts(session_factory)
    response = await client.post(
        resolve_url(ticket), headers=headers(actor_id), json={"interaction_rating": change}
    )
    assert response.status_code == 409
    _, other_actor = await seed(session_factory)
    assert (await client.post(resolve_url(ticket), headers=headers(other_actor), json=payload)
            ).status_code == 409
    assert await counts(session_factory) == before


@pytest.mark.parametrize("status", [TicketStatus.RESOLVED, TicketStatus.CLOSED])
@pytest.mark.parametrize("score", [None, 5])
async def test_non_manual_terminal_is_not_replay(session_factory, api, status, score):
    ticket, actor_id = await seed(session_factory, status=status)
    client, headers, _ = api
    async with session_factory() as session, session.begin():
        stored = await session.get(Ticket, ticket.id)
        stored.rating_target = "AI" if status == TicketStatus.RESOLVED else None
    response = await client.post(
        resolve_url(ticket), headers=headers(actor_id),
        json={"interaction_rating": {"score": score} if score else None},
    )
    assert response.status_code == 409
    assert not any((await counts(session_factory)).values())


@pytest.mark.parametrize("role", list(OperatorRole))
async def test_all_roles_enabled_auth_and_disabled_author_lifetime(session_factory, api, role):
    ticket, actor_id = await seed(session_factory)
    _, reader_id = await seed(session_factory)
    client, headers, _ = api
    async with session_factory() as session, session.begin():
        actor = await session.get(Operator, actor_id)
        actor.role = role
        reader = await session.get(Operator, reader_id)
        reader.role = role
    payload = {"interaction_rating": {"score": 5}}
    assert (await client.post(resolve_url(ticket), headers=headers(actor_id), json=payload)
            ).status_code == 200
    async with session_factory() as session, session.begin():
        (await session.get(Operator, actor_id)).is_active = False
    response = await client.get(history_url(ticket), headers=headers(reader_id))
    assert response.status_code == 200
    assert response.json()["items"][0]["author_id"] == str(actor_id)
    assert response.json()["items"][0]["author_name"] == "Resolving operator"
    assert (await client.get(history_url(ticket), headers=headers(actor_id))).status_code == 403
    assert (await client.post(resolve_url(ticket), headers=headers(actor_id), json=payload)
            ).status_code == 403
    if role != OperatorRole.ADMIN:
        assert (await client.get("/api/v1/admin/operators", headers=headers(reader_id))
                ).status_code == 403


@pytest.mark.parametrize("authorization", [None, "Bearer invalid"])
async def test_unauthenticated(session_factory, api, authorization):
    ticket, _ = await seed(session_factory)
    client, _, _ = api
    headers = {"Authorization": authorization} if authorization else {}
    assert (await client.get(history_url(ticket), headers=headers)).status_code == 401
    assert (await client.post(resolve_url(ticket), headers=headers)).status_code == 401
    assert not any((await counts(session_factory)).values())


async def test_user_derived_summary_pagination_and_author_fallback(session_factory, api):
    ticket, actor_id = await seed(session_factory)
    other, other_actor = await seed(session_factory)
    client, headers, _ = api
    seeded = []
    at = datetime(2026, 1, 1, tzinfo=UTC)
    async with session_factory() as session, session.begin():
        actor = await session.get(Operator, actor_id)
        actor.display_name = None
        actor_email = actor.email
    for i, score in enumerate((1, 2, 5, 4)):
        current, _ = await seed(session_factory, user_id=ticket.user_id, actor_id=actor_id)
        async with session_factory() as session, session.begin():
            created = at + timedelta(seconds=i // 2)
            session.add(UserInteractionRating(
                ticket_id=current.id, author_id=actor_id, score=score,
                created_at=created, comment=None,
            ))
        seeded.append((created, current.id))
    async with session_factory() as session, session.begin():
        session.add(UserInteractionRating(ticket_id=other.id, author_id=other_actor, score=5))
    ids = [str(ticket_id) for _, ticket_id in sorted(seeded, reverse=True)]
    for offset, expected in ((0, ids[:2]), (2, ids[2:]), (20, [])):
        response = await client.get(
            history_url(ticket), headers=headers(other_actor), params={"limit": 2, "offset": offset}
        )
        assert response.status_code == 200
        body = response.json()
        assert body["user_id"] == str(ticket.user_id)
        assert body["average_score"] == 3.0
        assert body["ratings_count"] == 4
        assert body["limit"] == 2 and body["offset"] == offset
        assert body["has_more"] is (offset == 0)
        assert [row["ticket_id"] for row in body["items"]] == expected
        for row in body["items"]:
            assert row["author_id"] == str(actor_id)
            assert row["author_name"] == actor_email
            assert row["comment"] is None
            assert datetime.fromisoformat(row["created_at"]).utcoffset() is not None
    async with session_factory() as session:
        assert "user_id" not in UserInteractionRating.__table__.columns
        assert await session.scalar(select(func.count()).select_from(TicketRating)) == 0


async def test_unknown_empty_and_query_limits(session_factory, api):
    ticket, actor_id = await seed(session_factory)
    client, headers, _ = api
    response = await client.get(history_url(ticket), headers=headers(actor_id))
    assert response.status_code == 200
    assert response.json() == {
        "user_id": str(ticket.user_id), "average_score": None, "ratings_count": 0,
        "items": [], "limit": 20, "offset": 0, "has_more": False,
    }
    for query in ("limit=0", "limit=101", "offset=-1", "limit=1.5", "offset=x"):
        assert (await client.get(f"{history_url(ticket)}?{query}", headers=headers(actor_id))
                ).status_code == 422
    assert (await client.get(f"{history_url(ticket)}?limit=100", headers=headers(actor_id))
            ).status_code == 200
    assert (await client.get(
        f"/api/v1/operator/users/{uuid.uuid4()}/interaction-ratings", headers=headers(actor_id)
    )).status_code == 404
    assert (await client.post(
        f"/api/v1/operator/tickets/{uuid.uuid4()}/resolve", headers=headers(actor_id)
    )).status_code == 404


@pytest.mark.parametrize("failure", ["insert", "outbox", "commit"])
async def test_failure_rolls_back_entire_resolution(session_factory, api, monkeypatch, failure):
    ticket, actor_id = await seed(session_factory)
    client, headers, redis = api
    original = OutboxService.register

    async def register(self, session, **kwargs):
        if failure == "outbox" and kwargs["event_type"] == "tickets.changed":
            raise RuntimeError("injected outbox failure")
        return await original(self, session, **kwargs)

    def before_flush(session, flush_context, instances):
        if failure == "insert" and any(
            isinstance(row, UserInteractionRating) for row in session.new
        ):
            raise RuntimeError("injected insert failure")

    def before_commit(session):
        if failure == "commit" and session.get_nested_transaction() is None:
            raise RuntimeError("injected commit failure")

    monkeypatch.setattr(OutboxService, "register", register)
    event.listen(Session, "before_flush", before_flush)
    event.listen(Session, "before_commit", before_commit)
    try:
        with pytest.raises(RuntimeError, match="injected"):
            await client.post(
                resolve_url(ticket), headers=headers(actor_id),
                json={"interaction_rating": {"score": 3, "comment": "private"}},
            )
    finally:
        event.remove(Session, "before_flush", before_flush)
        event.remove(Session, "before_commit", before_commit)
    assert not any((await counts(session_factory)).values())
    assert redis.publish_event.await_count == 0
    async with session_factory() as session:
        stored = await session.get(Ticket, ticket.id)
        assert stored.status == TicketStatus.OPEN
        assert stored.state_version == ticket.state_version
        assert stored.sla_deadline == ticket.sla_deadline
        assert stored.rating_target is None and stored.rating_operator_id is None
        conversation = await session.get(Conversation, ticket.conversation_id)
        assert conversation.last_message_sequence == 0


@pytest.mark.parametrize("score", [None, 4])
async def test_concurrent_resolution_loser_and_verified_replay(
    session_factory, api, monkeypatch, score,
):
    ticket, actor_id = await seed(session_factory)
    client, headers, redis = api
    ready = asyncio.Event()
    entered = 0
    original = RoutingRepository.expected_version

    async def expected_version(self, session, ticket_id):
        nonlocal entered
        version = await original(self, session, ticket_id)
        entered += 1
        if entered == 2:
            ready.set()
        await ready.wait()
        return version

    monkeypatch.setattr(RoutingRepository, "expected_version", expected_version)
    payload = {"interaction_rating": {"score": score} if score else None}

    async def resolve():
        return await client.post(resolve_url(ticket), headers=headers(actor_id), json=payload)

    responses = await asyncio.wait_for(asyncio.gather(resolve(), resolve()), 10)
    assert sorted(response.status_code for response in responses) == [200, 409]
    assert (await resolve()).json()["already_resolved"] is True
    total = await counts(session_factory)
    assert total["messages"] == total["audit_logs"] == total["ticket_status_history"] == 1
    assert total["user_interaction_ratings"] == int(score is not None)
    assert total["outbox_events"] == 2 + int(score is not None)
    assert redis.publish_event.await_count == 1


async def test_generic_resolve_remains_strict_and_stale(session_factory):
    ticket, actor_id = await seed(session_factory)
    async with session_factory() as stale:
        held = await stale.get(Ticket, ticket.id)
        async with session_factory() as fresh:
            await TicketService().resolve(fresh, ticket.id, actor_id=actor_id)
        assert held.status == TicketStatus.OPEN
        with pytest.raises(StateConflict):
            await TicketService().resolve(stale, ticket.id, actor_id=actor_id)
    async with session_factory() as session:
        with pytest.raises(TransitionNotAllowed):
            await TicketService().resolve(session, ticket.id, actor_id=actor_id)
    async with session_factory() as session:
        _, rating, replay = await TicketService().resolve_with_interaction_rating(
            session, ticket.id, actor_id=actor_id
        )
        assert rating is None and replay


@pytest.mark.parametrize("invalid", ["score_low", "score_high", "author", "ticket", "duplicate"])
async def test_database_constraints(session_factory, invalid):
    ticket, actor_id = await seed(session_factory)
    values = {"ticket_id": ticket.id, "author_id": actor_id, "score": 3}
    if invalid == "score_low":
        values["score"] = 0
    elif invalid == "score_high":
        values["score"] = 6
    elif invalid == "author":
        values["author_id"] = ticket.user_id
    elif invalid == "ticket":
        values["ticket_id"] = uuid.uuid4()
    else:
        async with session_factory() as session, session.begin():
            session.add(UserInteractionRating(**values))
    async with session_factory() as session:
        session.add(UserInteractionRating(**values))
        with pytest.raises(IntegrityError):
            await session.commit()
        await session.rollback()


@pytest.mark.parametrize("mutation", ["UPDATE user_interaction_ratings SET score = 2",
                                      "DELETE FROM user_interaction_ratings"])
async def test_database_immutable(session_factory, mutation):
    ticket, actor_id = await seed(session_factory)
    async with session_factory() as session, session.begin():
        session.add(UserInteractionRating(ticket_id=ticket.id, author_id=actor_id, score=5))
    async with session_factory() as session:
        with pytest.raises(IntegrityError, match="immutable"):
            await session.execute(text(mutation))
        await session.rollback()
        assert (await session.get(UserInteractionRating, ticket.id)).score == 5


@pytest.mark.parametrize("failure", ["error", "timeout", "missing"])
async def test_workspace_outbox_retry_and_no_tag_leak(session_factory, monkeypatch, failure):
    ticket, actor_id = await seed(session_factory)
    async with session_factory() as session:
        await TicketService().resolve_with_interaction_rating(
            session, ticket.id, actor_id=actor_id, score=2, comment="private interaction"
        )
    bot = SimpleNamespace(send_message=AsyncMock())
    monkeypatch.setattr(
        tasks, "build_default_outbox_handler",
        lambda **kwargs: tasks.RoutingOutboxHandler(bot=bot, fallback=kwargs["fallback"]),
    )
    publish = AsyncMock(side_effect=RuntimeError("redis unavailable"))
    if failure == "timeout":
        async def hang(*args):
            await asyncio.sleep(60)
        publish.side_effect = hang
    context = {"session_factory": session_factory}
    if failure != "missing":
        context["redis"] = SimpleNamespace(publish=publish)
    # Dispatched = 1 (the rating-request outbound). The stats push event
    # fails to deliver (no STATS_PUSH_URL in the test env) and stays in the
    # queue for retries; the workspace event fails on the redis mock below.
    assert await tasks.process_outbox(context) == 1
    async with session_factory() as session:
        stats_event = await session.scalar(
            select(OutboxEvent).where(OutboxEvent.event_type == "stats.dialog_event")
        )
        assert stats_event is not None
        assert stats_event.status != OutboxStatus.PROCESSED
        workspace = await session.scalar(
            select(OutboxEvent).where(OutboxEvent.event_type == "tickets.changed")
        )
        assert workspace.status == OutboxStatus.NEW
        assert workspace.attempts == 1 and workspace.last_error
        await session.execute(update(OutboxEvent).where(OutboxEvent.id == workspace.id).values(
            next_attempt_at=datetime.now(UTC) - timedelta(seconds=1)
        ))
        await session.commit()
    publish.side_effect = None
    context["redis"] = SimpleNamespace(publish=publish)
    assert await tasks.process_outbox(context) == 1
    assert publish.await_args is not None
    channel, raw = publish.await_args.args
    assert channel == EVENTS_CHANNEL
    assert json.loads(raw) == {
        "type": "tickets.changed", "event_id": str(workspace.id),
        "payload": {"reason": "interaction_rating.created", "ticket_id": str(ticket.id),
                    "user_id": str(ticket.user_id)},
    }
    assert "private interaction" not in raw
    assert bot.send_message.await_count == 1
    assert "interaction" not in json.dumps(bot.send_message.await_args.args)
    assert await tasks.process_outbox(context) == 0


async def test_schema_matches_model(session_factory):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    head = ScriptDirectory.from_config(config).get_current_head()
    assert head is not None
    table = UserInteractionRating.__table__
    assert isinstance(table, Table)
    async with session_factory() as session:
        connection = await session.connection()
        columns, pk, fks, checks = await connection.run_sync(lambda conn: (
            inspect(conn).get_columns("user_interaction_ratings"),
            inspect(conn).get_pk_constraint("user_interaction_ratings"),
            inspect(conn).get_foreign_keys("user_interaction_ratings"),
            inspect(conn).get_check_constraints("user_interaction_ratings"),
        ))
        assert {column["name"] for column in columns} == set(
            UserInteractionRating.__table__.columns.keys()
        )
        assert {column["name"]: column["nullable"] for column in columns} == {
            column.name: column.nullable for column in UserInteractionRating.__table__.columns
        }
        assert pk["constrained_columns"] == ["ticket_id"]
        assert {
            (tuple(fk["constrained_columns"]), fk["referred_table"], tuple(fk["referred_columns"]))
            for fk in fks
        } == {
            (("ticket_id",), "tickets", ("id",)), (("author_id",), "operators", ("id",)),
        }
        score = next(column for column in columns if column["name"] == "score")
        assert isinstance(score["type"], SmallInteger)
        assert {
            constraint.name: str(constraint.sqltext)
            for constraint in table.constraints
            if isinstance(constraint, CheckConstraint)
        } == {"ck_user_interaction_rating_score": "score BETWEEN 1 AND 5"}
        assert {
            check["name"]: " ".join(
                check["sqltext"].replace("(", "").replace(")", "").upper().split()
            ) for check in checks
        } == {"ck_user_interaction_rating_score": "SCORE >= 1 AND SCORE <= 5"}
        created = next(column for column in columns if column["name"] == "created_at")
        assert created["type"].timezone is True
        assert created["default"] == "now()" and created["nullable"] is False
        version = (await session.scalars(text("SELECT version_num FROM alembic_version"))).one()
        assert version == head
