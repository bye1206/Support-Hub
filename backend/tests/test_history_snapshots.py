import asyncio
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import event, func, inspect, select, text, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import Session

from app.domain.exceptions import StateConflict
from app.domain.state_machines import TicketTrigger
from app.models import (
    AuditLog,
    DialogParticipant,
    DialogParticipationPeriod,
    Message,
    Operator,
    OutboxEvent,
    Ticket,
    TicketCategory,
    TicketCompletionSnapshot,
    TicketHistoryKind,
    TicketStatus,
    TicketStatusHistory,
    UserInteractionRating,
)
from app.repositories.participants import ParticipantRepository
from app.repositories.tickets import TicketRepository
from app.services.messages import MessageService
from app.services.ticket_snapshots import TicketSnapshotService
from app.services.tickets import TicketService
from tests.conftest import BACKEND_DIR
from tests.test_user_interaction_ratings import seed

pytestmark = pytest.mark.anyio


async def categories(session_factory):
    async with session_factory() as session, session.begin():
        root = TicketCategory(name="Hardware")
        session.add(root)
        await session.flush()
        leaf = TicketCategory(name="Printer", parent_id=root.id)
        session.add(leaf)
        await session.flush()
        return root, leaf


@pytest.mark.parametrize("action,status,reason", [
    ("resolve", TicketStatus.RESOLVED, "operator_resolved"),
    ("close", TicketStatus.CLOSED, "operator_closed"),
    ("timeout", TicketStatus.CLOSED, "session_timeout"),
    ("ai", TicketStatus.RESOLVED, "ai_resolved"),
])
async def test_completion_evidence(session_factory, action, status, reason):
    ticket, actor_id = await seed(
        session_factory, status=TicketStatus.AI_PROCESSING if action == "ai" else TicketStatus.OPEN,
    )
    root, leaf = await categories(session_factory)
    async with session_factory() as session, session.begin():
        await session.execute(update(Ticket).where(Ticket.id == ticket.id).values(
            category_id=leaf.id, assignee_id=actor_id,
        ))
    before = datetime.now(UTC)
    async with session_factory() as session:
        service = TicketService()
        if action == "timeout":
            await service.close_on_timeout(session, ticket.id)
            await session.commit()
        elif action == "ai":
            stored = await session.get(Ticket, ticket.id)
            await MessageService().apply_ticket_trigger(session, stored, TicketTrigger.AI_RESOLVED)
            await session.commit()
        else:
            await getattr(service, action)(session, ticket.id, actor_id=actor_id)
    after = datetime.now(UTC)
    async with session_factory() as session:
        snapshot = (await session.scalars(select(TicketCompletionSnapshot))).one()
        history = await session.get(TicketStatusHistory, snapshot.event_id)
        assert snapshot.ticket_id == ticket.id
        assert snapshot.status == status and snapshot.reason == reason
        assert before <= snapshot.completed_at == history.changed_at <= after
        assert history.from_status == ticket.status
        assert snapshot.category_path == [
            {"category_id": str(root.id), "name": "Hardware"},
            {"category_id": str(leaf.id), "name": "Printer"},
        ]
        assert snapshot.assignee_snapshot == {
            "id": str(actor_id), "name": "Resolving operator",
            "email": (await session.get(Operator, actor_id)).email,
        }
        assert history.sla_deadline == ticket.sla_deadline
        assert history.sla_outcome == "stopped"
        stored = await session.get(Ticket, ticket.id)
        assert stored.sla_deadline is None and stored.sla_breached_at is None
        if action == "ai":
            assert await session.scalar(select(func.count()).select_from(OutboxEvent)) == 0


async def test_resolved_then_closed_and_frozen_names(session_factory):
    ticket, actor_id = await seed(session_factory)
    root, leaf = await categories(session_factory)
    async with session_factory() as session:
        await TicketService().resolve_with_interaction_rating(
            session, ticket.id, actor_id=actor_id, category_id=leaf.id, category_provided=True,
        )
    async with session_factory() as session, session.begin():
        (await session.get(TicketCategory, root.id)).name = "Renamed root"
        (await session.get(TicketCategory, leaf.id)).name = "Renamed leaf"
        (await session.get(Operator, actor_id)).display_name = "Renamed operator"
    async with session_factory() as session:
        await TicketService().close(session, ticket.id, actor_id=actor_id)
    async with session_factory() as session:
        snapshots = list(await session.scalars(select(TicketCompletionSnapshot).order_by(
            TicketCompletionSnapshot.completed_at,
        )))
        assert [s.reason for s in snapshots] == ["operator_resolved", "operator_closed"]
        assert snapshots[0].event_id != snapshots[1].event_id
        assert [c["name"] for c in snapshots[0].category_path] == ["Hardware", "Printer"]
        assert [c["name"] for c in snapshots[1].category_path] == ["Renamed root", "Renamed leaf"]
        event = await session.get(TicketStatusHistory, snapshots[1].event_id)
        assert event.from_status == "RESOLVED"


@pytest.mark.parametrize("provided", [False, True])
async def test_category_replay_uses_captured_leaf_not_mutable_ticket(session_factory, provided):
    ticket, actor_id = await seed(session_factory)
    _, leaf = await categories(session_factory)
    async with session_factory() as session:
        await TicketService().set_category(
            session, ticket.id, category_id=leaf.id, actor_id=actor_id,
        )
    kwargs = {"actor_id": actor_id, "score": 4, "comment": " private "}
    if provided:
        kwargs.update(category_id=leaf.id, category_provided=True)
    async with session_factory() as session:
        _, _, replay = await TicketService().resolve_with_interaction_rating(
            session, ticket.id, **kwargs,
        )
        assert not replay
    async with session_factory() as session:
        await TicketService().set_category(session, ticket.id, category_id=None, actor_id=actor_id)
    async with session_factory() as session, session.begin():
        (await session.get(TicketCategory, leaf.id)).is_active = False
    async with session_factory() as session:
        _, _, replay = await TicketService().resolve_with_interaction_rating(
            session, ticket.id, **kwargs,
        )
        assert replay
    async with session_factory() as session:
        with pytest.raises(StateConflict):
            await TicketService().resolve_with_interaction_rating(
                session, ticket.id, actor_id=actor_id, score=4, comment="private",
                category_provided=True, category_id=None,
            )
    async with session_factory() as session:
        assert (await session.get(Ticket, ticket.id)).category_id is None
        assert await session.scalar(select(func.count()).select_from(Message)) == 1
        assert await session.scalar(select(func.count()).select_from(TicketCompletionSnapshot)) == 1
        assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
            OutboxEvent.event_type == "message.outbound",
        )) == 1


@pytest.mark.parametrize("category_mode", ["null", "missing", "inactive"])
async def test_category_validation_and_explicit_clear(session_factory, category_mode):
    ticket, actor_id = await seed(session_factory)
    _, leaf = await categories(session_factory)
    async with session_factory() as session, session.begin():
        (await session.get(Ticket, ticket.id)).category_id = leaf.id
        (await session.get(TicketCategory, leaf.id)).is_active = False
    selected = {"null": None, "missing": uuid.uuid4(), "inactive": leaf.id}[category_mode]
    async with session_factory() as session:
        if category_mode == "null":
            await TicketService().resolve_with_interaction_rating(
                session, ticket.id, actor_id=actor_id, category_provided=True, category_id=selected,
            )
            snapshot = (await session.scalars(select(TicketCompletionSnapshot))).one()
            assert snapshot.category_path == [] and snapshot.assignee_snapshot is None
        else:
            with pytest.raises(ValueError, match="not found or inactive"):
                await TicketService().resolve_with_interaction_rating(
                    session, ticket.id, actor_id=actor_id, category_provided=True,
                    category_id=selected, score=5,
                )
            assert (await session.get(Ticket, ticket.id)).status == TicketStatus.OPEN
            assert await session.scalar(select(func.count()).select_from(Message)) == 0


@pytest.mark.parametrize("failure", ["rating", "snapshot", "commit"])
async def test_atomic_category_rating_completion_rollback(session_factory, failure):
    ticket, actor_id = await seed(session_factory)
    _, leaf = await categories(session_factory)

    def before_flush(session, context, instances):
        model = UserInteractionRating if failure == "rating" else TicketCompletionSnapshot
        if failure != "commit" and any(isinstance(row, model) for row in session.new):
            raise RuntimeError("injected failure")

    def before_commit(session):
        if failure == "commit" and session.get_nested_transaction() is None:
            raise RuntimeError("injected failure")

    event.listen(Session, "before_flush", before_flush)
    event.listen(Session, "before_commit", before_commit)
    try:
        async with session_factory() as session:
            with pytest.raises(RuntimeError, match="injected failure"):
                await TicketService().resolve_with_interaction_rating(
                    session, ticket.id, actor_id=actor_id, score=5,
                    category_id=leaf.id, category_provided=True,
                )
    finally:
        event.remove(Session, "before_flush", before_flush)
        event.remove(Session, "before_commit", before_commit)
    async with session_factory() as session:
        stored = await session.get(Ticket, ticket.id)
        assert stored.category_id is None and stored.status == TicketStatus.OPEN
        assert stored.sla_deadline == ticket.sla_deadline
        for model in (UserInteractionRating, TicketCompletionSnapshot, TicketStatusHistory,
                      Message, OutboxEvent, AuditLog):
            assert await session.scalar(select(func.count()).select_from(model)) == 0


async def test_legacy_reads_do_not_invent_evidence(session_factory):
    ticket, actor_id = await seed(session_factory, status=TicketStatus.RESOLVED)
    async with session_factory() as session, session.begin():
        history = await TicketRepository().add_history(
            session, ticket_id=ticket.id, kind=TicketHistoryKind.STATUS,
            from_status="OPEN", to_status="RESOLVED", changed_at=datetime(2020, 1, 1, tzinfo=UTC),
        )
        await TicketRepository().add_history(
            session, ticket_id=ticket.id, kind=TicketHistoryKind.SLA_MET,
        )
        session.add(DialogParticipant(conversation_id=ticket.conversation_id, operator_id=actor_id))
    for _ in range(2):
        async with session_factory() as session:
            rows = await TicketRepository().list_history(session, ticket.id)
            assert all(row.sla_deadline is None and row.sla_outcome is None for row in rows)
            assert await session.get(TicketCompletionSnapshot, history.id) is None
            assert not await TicketSnapshotService().resolution_category_matches(
                session, ticket.id, None,
            )
            assert await ParticipantRepository().list_periods(
                session, conversation_id=ticket.conversation_id,
            ) == []
            await session.commit()
    async with session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(TicketCompletionSnapshot)) == 0
        assert await session.scalar(
            select(func.count()).select_from(DialogParticipationPeriod),
        ) == 0


async def test_leave_reinvite_preserves_generations_and_terminal_active(session_factory):
    ticket, actor_id = await seed(session_factory)
    other_ticket, specialist_id = await seed(session_factory)
    repo = ParticipantRepository()
    async with session_factory() as session, session.begin():
        first = await repo.invite(
            session, conversation_id=ticket.conversation_id, operator_id=specialist_id,
            invited_by_operator_id=actor_id,
        )
        generation = first.joined_at
        await repo.invite(
            session, conversation_id=ticket.conversation_id, operator_id=specialist_id,
        )
        await repo.invite(
            session, conversation_id=other_ticket.conversation_id, operator_id=actor_id,
        )
    async with session_factory() as session:
        await MessageService().leave_specialist(
            session, ticket_id=ticket.id, operator_id=specialist_id,
        )
    async with session_factory() as session, session.begin():
        (await session.get(Operator, specialist_id)).display_name = "Second name"
        participant = await repo.invite(
            session, conversation_id=ticket.conversation_id, operator_id=specialist_id,
            invited_by_operator_id=actor_id,
        )
        assert participant.joined_at > generation
    async with session_factory() as session:
        await TicketService().close(session, ticket.id, actor_id=actor_id)
    async with session_factory() as session:
        periods = await repo.list_periods(session, conversation_id=ticket.conversation_id)
        assert len(periods) == 2
        first, second = periods
        assert first.participant_id == second.participant_id
        assert first.joined_at == generation and first.left_at is not None
        assert first.operator_snapshot["name"] == "Resolving operator"
        assert second.operator_snapshot["name"] == "Second name"
        assert first.inviter_snapshot["id"] == str(actor_id)
        assert first.source == second.source == "captured"
        assert second.left_at is None
        assert not list(await session.scalars(select(OutboxEvent).where(
            OutboxEvent.event_type == "message.outbound",
        )))


@pytest.mark.parametrize("rollback_first", [False, True])
async def test_reinvite_preserves_departed_legacy_generation(session_factory, rollback_first):
    ticket, specialist_id = await seed(session_factory)
    repo = ParticipantRepository()
    joined_at = datetime(2020, 1, 1, tzinfo=UTC)
    left_at = joined_at + timedelta(hours=1)
    async with session_factory() as session, session.begin():
        old_inviter = Operator(email="old-inviter@corp.test", display_name="Old inviter")
        new_inviter = Operator(email="new-inviter@corp.test", display_name="New inviter")
        session.add_all([old_inviter, new_inviter])
        await session.flush()
        legacy = DialogParticipant(
            conversation_id=ticket.conversation_id, operator_id=specialist_id,
            invited_by_operator_id=old_inviter.id, joined_at=joined_at, left_at=left_at,
        )
        session.add(legacy)
    if rollback_first:
        with pytest.raises(RuntimeError, match="injected rollback"):
            async with session_factory() as session, session.begin():
                await repo.invite(
                    session, conversation_id=ticket.conversation_id, operator_id=specialist_id,
                    invited_by_operator_id=new_inviter.id,
                )
                raise RuntimeError("injected rollback")
        async with session_factory() as session:
            stored = await session.get(DialogParticipant, legacy.id)
            assert stored.joined_at == joined_at and stored.left_at == left_at
            assert stored.invited_by_operator_id == old_inviter.id
            assert await repo.list_periods(session, conversation_id=ticket.conversation_id) == []
    async with session_factory() as session, session.begin():
        participant = await repo.invite(
            session, conversation_id=ticket.conversation_id, operator_id=specialist_id,
            invited_by_operator_id=new_inviter.id,
        )
        generation = participant.joined_at
        assert participant.id == legacy.id and participant.left_at is None
        assert generation > left_at and participant.invited_by_operator_id == new_inviter.id
    async with session_factory() as session, session.begin():
        periods = await repo.list_periods(session, conversation_id=ticket.conversation_id)
        assert len(periods) == 2
        old, new = periods
        assert old.participant_id == new.participant_id == legacy.id
        assert old.operator_id == new.operator_id == specialist_id
        assert old.joined_at == joined_at and old.left_at == left_at
        assert old.invited_by_operator_id == old_inviter.id
        assert old.source == "legacy_unknown"
        assert old.operator_snapshot is None and old.inviter_snapshot is None
        assert new.source == "captured" and new.joined_at == generation and new.left_at is None
        assert new.invited_by_operator_id == new_inviter.id
        assert new.operator_snapshot["id"] == str(specialist_id)
        assert new.inviter_snapshot["id"] == str(new_inviter.id)
        period_ids = [period.id for period in periods]
        await repo.invite(
            session, conversation_id=ticket.conversation_id, operator_id=specialist_id,
            invited_by_operator_id=old_inviter.id,
        )
        assert [period.id for period in await repo.list_periods(
            session, conversation_id=ticket.conversation_id,
        )] == period_ids
    for expected_count in (3, 4):
        async with session_factory() as session, session.begin():
            await repo.leave(
                session, conversation_id=ticket.conversation_id, operator_id=specialist_id,
            )
            await repo.invite(
                session, conversation_id=ticket.conversation_id, operator_id=specialist_id,
                invited_by_operator_id=new_inviter.id,
            )
            periods = await repo.list_periods(session, conversation_id=ticket.conversation_id)
            assert len(periods) == expected_count
            assert [period.id for period in periods[:2]] == period_ids
            assert periods[0].joined_at == joined_at and periods[0].left_at == left_at
            assert sum(period.source == "legacy_unknown" for period in periods) == 1


async def test_legacy_leave_marker_is_explicitly_unknown(session_factory):
    ticket, actor_id = await seed(session_factory)
    repo = ParticipantRepository()
    async with session_factory() as session, session.begin():
        legacy = DialogParticipant(
            conversation_id=ticket.conversation_id, operator_id=actor_id,
            joined_at=datetime(2020, 1, 1, tzinfo=UTC),
        )
        session.add(legacy)
    async with session_factory() as session, session.begin():
        assert await repo.leave(
            session, conversation_id=ticket.conversation_id, operator_id=actor_id,
        )
        assert not await repo.leave(
            session, conversation_id=ticket.conversation_id, operator_id=actor_id,
        )
    async with session_factory() as session:
        period = (await session.scalars(select(DialogParticipationPeriod))).one()
        assert period.source == "legacy_unknown"
        assert period.operator_snapshot is None and period.inviter_snapshot is None
        assert period.joined_at == legacy.joined_at and period.left_at is not None


@pytest.mark.parametrize("late", [False, True])
async def test_reply_deadline_evidence_survives_clear(session_factory, late):
    ticket, actor_id = await seed(session_factory)
    deadline = datetime.now(UTC) + timedelta(minutes=-1 if late else 1)
    async with session_factory() as session, session.begin():
        await TicketRepository().set_sla_deadline(session, ticket.id, deadline)
    async with session_factory() as session:
        reply = await MessageService().add_operator_reply(
            session, ticket_id=ticket.id, text="Reply", operator_id=actor_id,
        )
    async with session_factory() as session:
        rows = await TicketRepository().list_history(session, ticket.id)
        outcome = next(row for row in rows if row.kind in ("sla_reply", "sla_met"))
        assert outcome.sla_deadline == deadline
        assert outcome.changed_at == reply.message.created_at
        assert outcome.sla_outcome == ("late" if late else "on_time")
        assert (outcome.changed_at <= deadline) is not late
        assert rows[0].kind == "sla_armed" and rows[0].sla_deadline == deadline
        assert (await session.get(Ticket, ticket.id)).sla_deadline is None


@pytest.mark.parametrize("intervening", ["reply", "rearm", "terminal"])
async def test_stale_breach_cannot_mark_new_or_cleared_clock(session_factory, intervening):
    ticket, actor_id = await seed(session_factory)
    repo = TicketRepository()
    old = datetime.now(UTC) - timedelta(minutes=10)
    now = datetime.now(UTC)
    async with session_factory() as session, session.begin():
        await repo.set_sla_deadline(session, ticket.id, old)
    async with session_factory() as observer:
        observed = (await repo.list_overdue_sla(observer, now)).pop()
        assert observed.sla_deadline == old
        if intervening == "reply":
            async with session_factory() as session:
                await MessageService().add_operator_reply(
                    session, ticket_id=ticket.id, text="Reply", operator_id=actor_id,
                )
        elif intervening == "terminal":
            async with session_factory() as session:
                await TicketService().resolve(session, ticket.id, actor_id=actor_id)
        else:
            async with session_factory() as session, session.begin():
                await repo.set_sla_deadline(session, ticket.id, now - timedelta(minutes=1))
        assert not await repo.mark_sla_breached(
            observer, ticket.id, now, observed_deadline=old,
        )
        await observer.commit()
    async with session_factory() as session:
        assert (await session.get(Ticket, ticket.id)).sla_breached_at is None
        assert not list(await session.scalars(select(TicketStatusHistory).where(
            TicketStatusHistory.kind == TicketHistoryKind.SLA_BREACHED,
        )))


async def test_concurrent_breach_once_and_evidence_after_reply(session_factory):
    ticket, actor_id = await seed(session_factory)
    deadline = datetime.now(UTC) - timedelta(minutes=2)
    async with session_factory() as session, session.begin():
        await TicketRepository().set_sla_deadline(session, ticket.id, deadline)

    async def mark():
        async with session_factory() as session, session.begin():
            return await TicketRepository().mark_sla_breached(
                session, ticket.id, datetime.now(UTC), observed_deadline=deadline,
            )

    assert sorted(await asyncio.wait_for(asyncio.gather(mark(), mark()), 10)) == [False, True]
    async with session_factory() as session:
        await MessageService().add_operator_reply(
            session, ticket_id=ticket.id, text="Late reply", operator_id=actor_id,
        )
    async with session_factory() as session:
        stored = await session.get(Ticket, ticket.id)
        assert stored.sla_deadline is None and stored.sla_breached_at is None
        rows = await TicketRepository().list_history(session, ticket.id)
        breaches = [row for row in rows if row.kind == "sla_breached"]
        assert len(breaches) == 1 and breaches[0].sla_deadline == deadline
        assert breaches[0].sla_outcome == "breached"
        assert not any(row.kind == "sla_met" for row in rows)


async def test_schema_columns_and_history_indexes(session_factory):
    async with session_factory() as session:
        connection = await session.connection()
        for model in (TicketCompletionSnapshot, DialogParticipationPeriod, TicketStatusHistory):
            columns = await connection.run_sync(
                lambda conn, model=model: inspect(conn).get_columns(model.__tablename__),
            )
            assert {c["name"]: c["nullable"] for c in columns} == {
                c.name: c.nullable for c in model.__table__.columns
            }
        indexes = await connection.run_sync(lambda conn: inspect(conn).get_indexes("tickets"))
        for columns in (["created_at", "id"], ["user_id", "created_at", "id"],
                        ["assignee_id", "created_at", "id"]):
            assert sum(index["column_names"] == columns for index in indexes) == 1


async def test_category_change_serializes_with_completion(session_factory, monkeypatch):
    ticket, actor_id = await seed(session_factory)
    _, leaf = await categories(session_factory)
    entered, release = asyncio.Event(), asyncio.Event()
    original = TicketSnapshotService.capture

    async def capture(self, session, **kwargs):
        entered.set()
        await release.wait()
        return await original(self, session, **kwargs)

    monkeypatch.setattr(TicketSnapshotService, "capture", capture)

    async def resolve():
        async with session_factory() as session:
            await TicketService().resolve_with_interaction_rating(
                session, ticket.id, actor_id=actor_id, category_id=leaf.id, category_provided=True,
            )

    async def classify():
        async with session_factory() as session:
            with pytest.raises(StateConflict):
                await TicketService().set_category(
                    session, ticket.id, actor_id=actor_id, category_id=None,
                )

    resolving = asyncio.create_task(resolve())
    await asyncio.wait_for(entered.wait(), 5)
    classifying = asyncio.create_task(classify())
    try:
        await asyncio.sleep(0.05)
        assert not classifying.done()
    finally:
        release.set()
    await asyncio.wait_for(asyncio.gather(resolving, classifying), 10)
    async with session_factory() as session:
        snapshot = (await session.scalars(select(TicketCompletionSnapshot))).one()
        assert snapshot.category_path[-1]["category_id"] == str(leaf.id)
        assert (await session.get(Ticket, ticket.id)).category_id == leaf.id


async def test_worker_rearm_race_has_no_breach_side_effects(session_factory, monkeypatch):
    ticket, _ = await seed(session_factory)
    now = datetime.now(UTC)
    old_deadline = now - timedelta(minutes=10)
    new_deadline = now - timedelta(minutes=1)
    async with session_factory() as session, session.begin():
        await TicketRepository().set_sla_deadline(session, ticket.id, old_deadline)
    observed, release = asyncio.Event(), asyncio.Event()
    original = TicketRepository.mark_sla_breached

    async def mark(self, session, ticket_id, at, *, observed_deadline):
        assert observed_deadline == old_deadline
        observed.set()
        await release.wait()
        return await original(self, session, ticket_id, at, observed_deadline=observed_deadline)

    monkeypatch.setattr(TicketRepository, "mark_sla_breached", mark)
    worker = asyncio.create_task(TicketService().breach_overdue_slas(session_factory))
    await asyncio.wait_for(observed.wait(), 5)
    try:
        async with session_factory() as session, session.begin():
            await TicketRepository().set_sla_deadline(session, ticket.id, new_deadline)
    finally:
        release.set()
    assert await asyncio.wait_for(worker, 5) == 0
    async with session_factory() as session:
        stored = await session.get(Ticket, ticket.id)
        assert stored.sla_deadline == new_deadline and stored.sla_breached_at is None
        assert not list(await session.scalars(select(TicketStatusHistory).where(
            TicketStatusHistory.kind == "sla_breached",
        )))


async def test_reply_exactly_at_deadline_is_on_time(session_factory):
    ticket, _ = await seed(session_factory)
    async with session_factory() as session, session.begin():
        await TicketRepository().clear_sla(session, ticket.id, reply_at=ticket.sla_deadline)
    async with session_factory() as session:
        history = (await session.scalars(select(TicketStatusHistory))).one()
        assert history.kind == "sla_met" and history.sla_outcome == "on_time"
        assert history.changed_at == history.sla_deadline == ticket.sla_deadline


def test_0033_upgrade_preserves_legacy_unknown_and_roundtrips(test_db_url):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    history_id, sla_id = uuid.uuid4(), uuid.uuid4()

    async def prepare():
        engine = create_async_engine(test_db_url)
        try:
            factory = async_sessionmaker(engine, expire_on_commit=False)
            ticket, actor_id = await seed(factory, status=TicketStatus.RESOLVED)
            async with factory() as session, session.begin():
                for event_id, kind in ((history_id, "status"), (sla_id, "sla_met")):
                    await session.execute(text(
                        "INSERT INTO ticket_status_history "
                        "(id, ticket_id, kind, from_status, to_status, changed_at) "
                        "VALUES (:id, :ticket, :kind, 'OPEN', 'RESOLVED', :at)"
                    ), {"id": event_id, "ticket": ticket.id, "kind": kind,
                        "at": datetime(2020, 1, 1, tzinfo=UTC)})
                session.add(DialogParticipant(
                    conversation_id=ticket.conversation_id, operator_id=actor_id,
                ))
        finally:
            await engine.dispose()

    async def check():
        engine = create_async_engine(test_db_url)
        try:
            factory = async_sessionmaker(engine, expire_on_commit=False)
            async with factory() as session:
                assert (await session.get(TicketStatusHistory, history_id)).sla_deadline is None
                assert (await session.get(TicketStatusHistory, sla_id)).sla_outcome is None
                for model in (TicketCompletionSnapshot, DialogParticipationPeriod):
                    assert await session.scalar(select(func.count()).select_from(model)) == 0
                assert await session.scalar(
                    select(func.count()).select_from(DialogParticipant),
                ) == 1
        finally:
            await engine.dispose()

    command.downgrade(config, "0032_dialog_participant_inviter")
    try:
        asyncio.run(prepare())
    finally:
        command.upgrade(config, "head")
    asyncio.run(check())
    command.downgrade(config, "0032_dialog_participant_inviter")
    command.upgrade(config, "head")
    asyncio.run(check())
