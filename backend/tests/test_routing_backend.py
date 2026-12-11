import asyncio
import os
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import event, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.domain.exceptions import StateConflict
from app.models import (
    AuditActorType,
    AuditLog,
    Conversation,
    DialogMode,
    Message,
    Operator,
    OutboxEvent,
    PresenceStatus,
    Ticket,
    TicketStatus,
    User,
)
from app.repositories.operators import OperatorRepository
from app.services.tickets import TicketService
from tests.conftest import ADMIN_DSN, BACKEND_DIR

pytestmark = pytest.mark.anyio


@pytest.fixture(scope="module")
def test_db_url() -> Iterator[str]:
    name = f"support_hub_routing_{uuid.uuid4().hex}"
    admin_dsn = os.environ.get("ROUTING_TEST_ADMIN_DSN", ADMIN_DSN)
    url = admin_dsn.rsplit("/", 1)[0].replace("postgresql://", "postgresql+asyncpg://")
    url = f"{url}/{name}"

    async def database(create: bool) -> None:
        connection = await asyncpg.connect(admin_dsn)
        try:
            if create:
                await connection.execute(f'CREATE DATABASE "{name}"')
            else:
                await connection.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        finally:
            await connection.close()

    previous = os.environ.get("DATABASE_URL")
    asyncio.run(database(True))
    try:
        os.environ["DATABASE_URL"] = url
        config = Config(str(BACKEND_DIR / "alembic.ini"))
        config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
        command.upgrade(config, "head")
        yield url
    finally:
        asyncio.run(database(False))
        if previous is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = previous


async def seed(
    session: AsyncSession, *, count: int, capacities: tuple[int, ...] = (1,)
) -> tuple[list[Operator], list[Ticket]]:
    now = datetime.now(UTC)
    operators = [
        Operator(
            email=f"routing-{uuid.uuid4().hex}@test.local",
            max_active_tickets=capacity,
            presence_status=PresenceStatus.ACTIVE,
            created_at=now + timedelta(seconds=index),
        )
        for index, capacity in enumerate(capacities)
    ]
    user = User(display_name="Routing test")
    session.add_all([user, *operators])
    await session.flush()
    conversations = [
        Conversation(user_id=user.id, mode=DialogMode.HUMAN_ACTIVE) for _ in range(count)
    ]
    session.add_all(conversations)
    await session.flush()
    tickets = [
        Ticket(
            user_id=user.id,
            conversation_id=conversation.id,
            status=TicketStatus.OPEN,
            created_at=now + timedelta(seconds=index),
        )
        for index, conversation in enumerate(conversations)
    ]
    session.add_all(tickets)
    await session.commit()
    return operators, tickets


async def route(factory: async_sessionmaker[AsyncSession]) -> int:
    async with factory() as session:
        result = await TicketService().route_unassigned(session)
        await session.commit()
        return result


async def assert_assignment_notes(session: AsyncSession, expected: int) -> None:
    assert await session.scalar(select(func.count()).select_from(Message)) == expected
    assert await session.scalar(select(func.count()).select_from(OutboxEvent).where(
        OutboxEvent.event_type == "message.outbound",
    )) == expected
    duplicates = await session.scalar(
        select(Message.conversation_id)
        .group_by(Message.conversation_id)
        .having(func.count() > 1)
    )
    assert duplicates is None


async def test_leaving_active_clears_pending_reservation(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(1, 5))
        operators[0].presence_status = PresenceStatus.LUNCH
        tickets[0].assignee_id = operators[1].id
        tickets[0].pending_assignee_id = operators[0].id
        tickets[1].pending_assignee_id = operators[0].id
        await session.commit()
        await TicketService().release_operator_tickets(session, operators[0].id)
        await session.commit()
        await session.refresh(tickets[0])
        await session.refresh(tickets[1])
        assert tickets[0].assignee_id == operators[1].id
        assert tickets[0].pending_assignee_id is None
        assert tickets[1].pending_assignee_id is None
        assert tickets[1].assignee_id == operators[1].id


async def test_equal_load_assigns_by_login(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(5, 5))
        operators[0].email = "petrov@test.local"
        operators[0].created_at = tickets[0].created_at
        operators[1].email = "Ivanov@test.local"
        operators[1].created_at = tickets[0].created_at + timedelta(hours=1)
        await session.commit()
        assert await TicketService().route_unassigned(session) == 2
        await session.commit()
        await session.refresh(tickets[0])
        await session.refresh(tickets[1])
        assert tickets[0].assignee_id == operators[1].id
        assert tickets[1].assignee_id == operators[0].id


async def test_priority_fifo_capacity_and_exclusions(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=11, capacities=(3, 3, 20, 20))
        operators[0].email = "a-routing@test.local"
        operators[1].email = "b-routing@test.local"
        operators[2].presence_status = PresenceStatus.BREAK
        operators[3].is_active = False
        tickets[0].priority = "NORMAL"
        tickets[1].priority = "URGENT"
        tickets[2].priority = "HIGH"
        tickets[3].priority = "URGENT"
        tickets[4].priority = "HIGH"
        tickets[5].status = TicketStatus.AI_PROCESSING
        tickets[5].priority = "URGENT"
        tickets[6].status = TicketStatus.RESOLVED
        tickets[7].status = TicketStatus.CLOSED
        tickets[8].priority = "UNKNOWN"
        tickets[9].assignee_id = operators[0].id
        tickets[9].status = TicketStatus.PENDING_USER
        tickets[10].assignee_id = operators[1].id
        tickets[10].status = TicketStatus.AI_PROCESSING
        await session.commit()
        assert await TicketService().route_unassigned(session) == 4
        await session.commit()
        for index in (1, 2, 3, 4):
            await session.refresh(tickets[index])
        assert tickets[1].assignee_id == operators[0].id
        assert tickets[3].assignee_id == operators[1].id
        assert tickets[2].assignee_id == operators[0].id
        assert tickets[4].assignee_id == operators[1].id
        assert tickets[1].state_version == 1
        for index in (0, 5, 6, 7, 8):
            await session.refresh(tickets[index])
            assert tickets[index].assignee_id is None
        assert await TicketService().route_unassigned(session) == 0
        await assert_assignment_notes(session, 4)


async def test_full_drain_across_candidate_pages_and_id_ties(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=135, capacities=(200,))
        for ticket in tickets:
            ticket.created_at = tickets[0].created_at
        await session.commit()
        candidates = await TicketService()._routing.candidates(session, limit=1000)
        assert candidates == sorted(ticket.id for ticket in tickets)[:64]
        assert await TicketService().route_unassigned(session) == 135
        await session.commit()
        assert await TicketService()._tickets.count_active_for(session, operators[0].id) == 135
        await assert_assignment_notes(session, 135)


async def test_pending_fifo_claim_versions_and_rating_target(session_factory):
    service = TicketService()
    async with session_factory() as session:
        operators, tickets = await seed(session, count=4, capacities=(1,))
        operator_id = operators[0].id
        tickets[0].assignee_id = operator_id
        tickets[1].priority = "NORMAL"
        tickets[2].priority = "URGENT"
        tickets[1].status = TicketStatus.AI_PROCESSING
        await session.execute(
            update(Conversation).where(Conversation.id == tickets[1].conversation_id)
            .values(mode=DialogMode.AI_ACTIVE)
        )
        await session.commit()
        for ticket in tickets[1:3]:
            _, deferred = await service.assign(
                session, ticket.id, assignee_id=operator_id, actor_id=operator_id
            )
            assert deferred
        await service.resolve(session, tickets[0].id, actor_id=operator_id)
        await session.refresh(tickets[0])
        await session.refresh(tickets[1])
        assert tickets[0].rating_target == "OPERATOR"
        assert tickets[0].rating_operator_id == operator_id
        assert tickets[1].assignee_id == operator_id
        assert tickets[1].pending_assignee_id is None
        assert tickets[1].status == TicketStatus.OPEN
        assert tickets[1].state_version == 2
        conversation = await session.get(Conversation, tickets[1].conversation_id)
        assert conversation.mode == DialogMode.HUMAN_ACTIVE
        assert conversation.state_version == 2
        await service.assign(session, tickets[1].id, assignee_id=None, actor_id=operator_id)
        await session.refresh(tickets[2])
        assert tickets[2].assignee_id == operator_id
        assert tickets[2].pending_assignee_id is None
        assert await session.scalar(
            select(func.count()).select_from(AuditLog)
            .where(AuditLog.details["deferred_applied"].as_boolean().is_(True))
        ) == 2


async def test_auto_preserves_pending_target_and_reassignment_note(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(1, 1))
        operators[0].email = "a-routing@test.local"
        operators[1].email = "b-routing@test.local"
        tickets[0].assignee_id = operators[0].id
        tickets[1].pending_assignee_id = operators[0].id
        await session.commit()
        service = TicketService()
        assert await service.route_unassigned(session) == 1
        await session.commit()
        await session.refresh(tickets[1])
        assert tickets[1].assignee_id == operators[1].id
        assert tickets[1].pending_assignee_id == operators[0].id
        await service.assign(
            session, tickets[0].id, assignee_id=None, actor_id=operators[0].id
        )
        await session.refresh(tickets[1])
        assert tickets[1].assignee_id == operators[0].id
        assert tickets[1].pending_assignee_id is None
        await assert_assignment_notes(session, 1)


async def test_competing_routing_transactions_retry_without_duplicates(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=12, capacities=(3, 3))
    first_locked = asyncio.Event()
    second_contended = asyncio.Event()
    release = asyncio.Event()

    class HeldOperators(OperatorRepository):
        async def lock(self, session, operator_id):
            operator = await super().lock(session, operator_id)
            if not first_locked.is_set():
                first_locked.set()
                await release.wait()
            return operator

    class ObservedOperators(OperatorRepository):
        async def lock(self, session, operator_id):
            try:
                return await super().lock(session, operator_id)
            except Exception:
                second_contended.set()
                raise

    async def run(repository):
        async with session_factory() as session:
            result = await TicketService(operators=repository).route_unassigned(session)
            await session.commit()
            return result

    first = asyncio.create_task(run(HeldOperators()))
    await asyncio.wait_for(first_locked.wait(), 5)
    second = asyncio.create_task(run(ObservedOperators()))
    try:
        await asyncio.wait_for(second_contended.wait(), 5)
    finally:
        release.set()
    results = await asyncio.wait_for(asyncio.gather(first, second), 10)
    assert sum(results) == 6
    async with session_factory() as session:
        for operator in operators:
            assert await TicketService()._tickets.count_active_for(session, operator.id) == 3
        await assert_assignment_notes(session, 6)
        assert await session.scalar(
            select(func.count()).select_from(AuditLog).where(AuditLog.action == "ticket.assigned")
        ) == 6


@pytest.mark.parametrize("release_kind", ["resolve", "unassign", "presence"])
async def test_competing_assign_and_release_delivers_pending(session_factory, release_kind):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(1,))
        operator_id = operators[0].id
        tickets[0].assignee_id = operator_id
        await session.commit()
    locked = asyncio.Event()
    contended = asyncio.Event()
    release = asyncio.Event()

    class HeldOperators(OperatorRepository):
        async def lock(self, session, operator_id):
            result = await super().lock(session, operator_id)
            if not locked.is_set():
                locked.set()
                await release.wait()
            return result

    class ObservedOperators(OperatorRepository):
        async def lock(self, session, operator_id):
            try:
                return await super().lock(session, operator_id)
            except Exception:
                contended.set()
                raise

    async def assign():
        async with session_factory() as session:
            return await TicketService(operators=HeldOperators()).assign(
                session, tickets[1].id, assignee_id=operator_id, actor_id=operator_id
            )

    async def free():
        async with session_factory() as session:
            service = TicketService(operators=ObservedOperators())
            if release_kind == "resolve":
                await service.resolve(session, tickets[0].id, actor_id=operator_id)
            elif release_kind == "unassign":
                await service.assign(
                    session, tickets[0].id, assignee_id=None, actor_id=operator_id
                )
            else:
                await OperatorRepository().set_presence(
                    session, operator_id, status=PresenceStatus.BREAK
                )
                await service.release_operator_tickets(session, operator_id)

    first = asyncio.create_task(assign())
    await asyncio.wait_for(locked.wait(), 5)
    second = asyncio.create_task(free())
    try:
        if release_kind != "presence":
            await asyncio.wait_for(contended.wait(), 5)
        else:
            await asyncio.sleep(0.05)
            assert not second.done()
    finally:
        release.set()
    assigned, _ = await asyncio.wait_for(asyncio.gather(first, second), 10)
    assert assigned[1]
    async with session_factory() as session:
        pending = await session.get(Ticket, tickets[1].id)
        if release_kind == "presence":
            assert pending.pending_assignee_id is None
            assert pending.assignee_id is None
            await OperatorRepository().set_presence(
                session, operator_id, status=PresenceStatus.ACTIVE
            )
            await TicketService().route_unassigned(session)
            await session.commit()
        else:
            assert pending.assignee_id == operator_id
            assert pending.pending_assignee_id is None
        assert await TicketService()._tickets.count_active_for(session, operator_id) <= 1


async def test_competing_manual_assignments_respect_capacity(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2)
        operator_id = operators[0].id
    start = asyncio.Event()

    async def assign(ticket_id):
        async with session_factory() as session:
            await start.wait()
            return await TicketService().assign(
                session, ticket_id, assignee_id=operator_id, actor_id=operator_id
            )

    tasks = [asyncio.create_task(assign(ticket.id)) for ticket in tickets]
    start.set()
    results = await asyncio.wait_for(asyncio.gather(*tasks), 10)
    assert sorted(deferred for _, deferred in results) == [False, True]
    async with session_factory() as session:
        assert await TicketService()._tickets.count_active_for(session, operator_id) == 1
        assert await session.scalar(
            select(func.count()).select_from(Ticket)
            .where(Ticket.pending_assignee_id == operator_id)
        ) == 1
        await assert_assignment_notes(session, 1)


async def test_cross_operator_pending_resolutions_retry_atomically(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=4, capacities=(2, 2))
        tickets[0].assignee_id = operators[0].id
        tickets[1].assignee_id = operators[1].id
        tickets[2].assignee_id = operators[1].id
        tickets[2].pending_assignee_id = operators[0].id
        tickets[3].assignee_id = operators[0].id
        tickets[3].pending_assignee_id = operators[1].id
        await session.commit()
    ready = asyncio.Event()
    entered = set()

    class SimultaneousResolves(TicketService):
        async def _notify_resolution(self, session, conversation_id, **kwargs):
            await super()._notify_resolution(session, conversation_id, **kwargs)
            entered.add(conversation_id)
            if len(entered) == 2:
                ready.set()
            await ready.wait()

    async def resolve(index):
        async with session_factory() as session:
            await SimultaneousResolves().resolve(
                session, tickets[index].id, actor_id=operators[index].id
            )

    await asyncio.wait_for(asyncio.gather(resolve(0), resolve(1)), 10)
    async with session_factory() as session:
        for index in range(2):
            ticket = await session.get(Ticket, tickets[index].id)
            assert ticket.status == TicketStatus.RESOLVED
            assert ticket.rating_operator_id == operators[index].id
            load = await TicketService()._tickets.count_active_for(session, operators[index].id)
            assert load == 1
        for index in (2, 3):
            ticket = await session.get(Ticket, tickets[index].id)
            assert ticket.pending_assignee_id is None
            assert ticket.assignee_id == operators[index - 2].id
        await assert_assignment_notes(session, 4)
        assert await session.scalar(
            select(func.count()).select_from(AuditLog).where(AuditLog.action == "ticket.resolved")
        ) == 2


async def test_unrelated_manual_assignment_does_not_wait_for_routing(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(1, 1))
        operators[1].presence_status = PresenceStatus.OFFLINE
        await session.commit()
    async with session_factory() as holder:
        await OperatorRepository().lock(holder, operators[0].id)
        async with session_factory() as session:
            _, deferred = await asyncio.wait_for(
                TicketService().assign(
                    session, tickets[1].id,
                    assignee_id=operators[1].id, actor_id=operators[1].id,
                ), 2,
            )
            assert not deferred
        await holder.rollback()


async def test_conversation_first_writer_and_router_retry(session_factory):
    async with session_factory() as session:
        _, tickets = await seed(session, count=1)
    async with session_factory() as writer:
        await writer.execute(
            select(Conversation).where(Conversation.id == tickets[0].conversation_id)
            .with_for_update()
        )
        task = asyncio.create_task(route(session_factory))
        await asyncio.sleep(0.05)
        assert not task.done()
        await writer.execute(
            update(Ticket).where(Ticket.id == tickets[0].id).values(priority="HIGH")
        )
        await writer.commit()
        assert await asyncio.wait_for(task, 5) == 1


async def test_retry_exhaustion_rolls_back_without_partial_routing(session_factory, monkeypatch):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=2, capacities=(1, 1))
    async def no_sleep(delay):
        return None
    monkeypatch.setattr("app.services.tickets.asyncio.sleep", no_sleep)
    async with session_factory() as holder:
        await OperatorRepository().lock(holder, operators[1].id)
        async with session_factory() as session:
            with pytest.raises(StateConflict, match="Routing contention"):
                await TicketService().route_unassigned(session)
            assert await session.scalar(select(func.count()).select_from(Message)) == 0
            assert await session.scalar(
                select(func.count()).select_from(Ticket).where(Ticket.assignee_id.is_not(None))
            ) == 0
            await session.rollback()
        await holder.rollback()
    assert await route(session_factory) == 2


class LegacyRoutingService(TicketService):
    async def _auto_route_queue(self, session):
        assigned = 0
        while True:
            queue = await self._tickets.list_unassigned_active(session)
            if not queue:
                break
            operator = await self._operators.least_loaded_active(session)
            if operator is None:
                break
            ticket = queue[0]
            await self._tickets.set_assignee(session, ticket.id, assignee_id=operator.id)
            await self._claim_from_ai(session, ticket)
            await self._audit.log(
                session, actor_type=AuditActorType.SYSTEM, action="ticket.assigned",
                entity_type="ticket", entity_id=ticket.id,
                details={"assignee_id": str(operator.id), "auto": True},
            )
            await self._notify_assignment(session, ticket.conversation_id)
            assigned += 1
        return assigned


@pytest.mark.parametrize("queue_size", [16, 1024])
async def test_query_budget_against_legacy(session_factory, queue_size, capsys):
    async with session_factory() as session:
        await seed(session, count=queue_size, capacities=(8,))
    engine = session_factory.kw["bind"].sync_engine
    evidence = {}
    for label, service in (("before", LegacyRoutingService()), ("after", TicketService())):
        metrics = {"statements": 0, "queue_statements": 0, "queue_rows": 0, "load_queries": 0}

        def record(conn, cursor, statement, parameters, context, executemany, metrics=metrics):
            metrics["statements"] += 1
            if statement.startswith("SELECT") and "tickets.assignee_id IS NULL" in statement:
                metrics["queue_statements"] += 1
                assert cursor.rowcount >= 0
                metrics["queue_rows"] += cursor.rowcount
            if statement.startswith("SELECT") and "count(" in statement and "tickets" in statement:
                metrics["load_queries"] += 1

        event.listen(engine, "after_cursor_execute", record)
        try:
            async with session_factory() as session:
                assert await service.route_unassigned(session) == 8
                await session.rollback()
        finally:
            event.remove(engine, "after_cursor_execute", record)
        evidence[label] = metrics
    assert evidence["before"]["queue_rows"] == 9 * queue_size - 36
    assert evidence["before"]["load_queries"] == 9
    assert evidence["after"]["queue_rows"] <= 64
    assert evidence["after"]["queue_statements"] == 1
    assert evidence["after"]["load_queries"] == 2
    with capsys.disabled():
        print(f"routing queue={queue_size}, assigned=8: {evidence}")


async def test_pending_counts_once_for_multiple_deliveries(session_factory):
    async with session_factory() as session:
        operators, tickets = await seed(session, count=70, capacities=(100,))
        for ticket in tickets:
            ticket.pending_assignee_id = operators[0].id
        await session.commit()
        statements: list[str] = []

        def record(conn, cursor, statement, parameters, context, executemany):
            statements.append(statement)

        engine = session_factory.kw["bind"].sync_engine
        event.listen(engine, "after_cursor_execute", record)
        try:
            await TicketService()._apply_pending(session, operators[0].id)
            await session.commit()
        finally:
            event.remove(engine, "after_cursor_execute", record)
        counts = [sql for sql in statements if sql.startswith("SELECT count(")]
        assert len(counts) == 1
        await assert_assignment_notes(session, 70)
        assert await session.scalar(
            select(func.count()).select_from(Ticket).where(Ticket.pending_assignee_id.is_not(None))
        ) == 0
