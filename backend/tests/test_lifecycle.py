"""Integration tests of the ingress/lifecycle flows on real PostgreSQL."""

import asyncio
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import func, inspect, select, text

from app.domain.exceptions import StateConflict, TransitionNotAllowed
from app.infra.file_storage import LocalFileStorage
from app.models import (
    AuditLog,
    Conversation,
    ConversationSession,
    DialogMode,
    Message,
    MessageAuthorType,
    OutboxEvent,
    SessionStatus,
    Ticket,
    TicketStatus,
)
from app.repositories.conversations import SessionRepository
from app.services.messages import IncomingFile, MessageService
from app.services.sessions import SESSION_DURATION, SessionService
from app.services.tickets import TicketService

INGRESS = dict(
    channel_type="tag",
    external_user_id="tag-user-1",
    external_user_name="Ivan Petrov",
)


def ingress_kwargs(**overrides: object) -> dict:
    kwargs = dict(INGRESS)
    kwargs.update(overrides)
    return kwargs


async def start_dialog(session, text: str, *, post_id: str | None = None):
    """Start a dialog with a greeting and a subsequent user question."""
    service = MessageService()
    await service.handle_incoming_user_message(
        session,
        **ingress_kwargs(
            text="здравствуйте",
            external_post_id=f"post-hello-{uuid.uuid4().hex[:8]}",
        ),
    )
    return await service.handle_incoming_user_message(
        session, **ingress_kwargs(text=text, external_post_id=post_id)
    )


@pytest.mark.anyio
async def test_first_message_creates_full_chain(session_factory) -> None:
    async with session_factory() as session:
        result = await MessageService().handle_incoming_user_message(
            session,
            **ingress_kwargs(text="Не работает вход", external_post_id="post-1"),
        )

        # P-06: user auto-provisioned with the channel identity.
        assert result.message.author_user_id is not None
        assert result.ticket.status == TicketStatus.AI_PROCESSING
        assert result.conversation.mode == DialogMode.AI_ACTIVE
        assert result.conversation_created is True
        # D-007: exactly 3 hours.
        assert result.session.expires_at - result.session.started_at == SESSION_DURATION
        assert result.message.sequence_no == 1

        outbox = list((await session.scalars(
            select(OutboxEvent).order_by(OutboxEvent.created_at)
        )).all())
        assert [event.event_type for event in outbox] == [
            "message.outbound", "message.user_received",
        ]
        assert outbox[0].created_at < outbox[1].created_at

        audit_actions = set(
            (await session.scalars(select(AuditLog.action))).all()
        )
        assert {"ticket.created", "message.created"} <= audit_actions


@pytest.mark.anyio
@pytest.mark.parametrize("text_value", ["Привет!", "Добрый день 👋", "Здравствуйте."])
async def test_first_pure_greeting_goes_to_ai(session_factory, text_value: str) -> None:
    async with session_factory() as session:
        result = await MessageService().handle_incoming_user_message(
            session, **ingress_kwargs(text=text_value),
        )
        events = list((await session.scalars(
            select(OutboxEvent.event_type).order_by(OutboxEvent.created_at)
        )).all())
        greeting = await session.scalar(select(Message).where(
            Message.conversation_id == result.conversation.id,
            Message.author_type == MessageAuthorType.SYSTEM,
        ))
        assert events == ["message.outbound", "message.user_received"]
        assert greeting is not None
        assert greeting.text.endswith(
            "Вы обратились в чат технической поддержки пользователей офисов."
        )


@pytest.mark.anyio
async def test_first_question_with_greeting_is_sent_to_ai(session_factory) -> None:
    async with session_factory() as session:
        result = await MessageService().handle_incoming_user_message(
            session, **ingress_kwargs(text="Привет, у меня проблема с форти"),
        )
        events = list((await session.scalars(
            select(OutboxEvent).order_by(OutboxEvent.created_at)
        )).all())
        assert [event.event_type for event in events] == [
            "message.outbound", "message.user_received",
        ]
        greeting = await session.scalar(select(Message).where(
            Message.conversation_id == result.conversation.id,
            Message.author_type == MessageAuthorType.SYSTEM,
        ))
        assert greeting is not None
        assert greeting.text.endswith(
            "Вы обратились в чат технической поддержки пользователей офисов."
        )


@pytest.mark.anyio
async def test_first_file_only_message_starts_ai(session_factory, tmp_path) -> None:
    service = MessageService(storage=LocalFileStorage(str(tmp_path)))
    async with session_factory() as session:
        result = await service.handle_incoming_user_message(
            session,
            **ingress_kwargs(
                text="", files=[IncomingFile("problem.png", "image/png", b"image")],
            ),
        )
        assert result.message.text == ""
        assert list((await session.scalars(
            select(OutboxEvent.event_type).order_by(OutboxEvent.created_at)
        )).all()) == ["message.outbound", "message.user_received"]


@pytest.mark.anyio
async def test_duplicate_post_id_does_not_create_second_message(session_factory) -> None:
    service = MessageService()
    async with session_factory() as first_session:
        first = await service.handle_incoming_user_message(
            first_session,
            **ingress_kwargs(text="Первый раз", external_post_id="post-dup"),
        )

    async with session_factory() as second_session:
        second = await service.handle_incoming_user_message(
            second_session,
            **ingress_kwargs(text="Повторная доставка", external_post_id="post-dup"),
        )

    assert second.deduplicated is True
    assert second.message.id == first.message.id

    async with session_factory() as check:
        assert len(list((await check.scalars(select(Message))).all())) == 2
        events = list((await check.scalars(select(OutboxEvent.event_type))).all())
        assert sorted(events) == ["message.outbound", "message.user_received"]
        assert len(list((await check.scalars(select(Ticket))).all())) == 1


@pytest.mark.anyio
async def test_ai_reply_opens_new_ticket(session_factory) -> None:
    service = MessageService()
    async with session_factory() as session:
        first = await start_dialog(session, "Вопрос к ИИ")
        conversation_id, ticket_id = first.conversation.id, first.ticket.id

    async with session_factory() as session:
        reply = await service.add_ai_reply(
            session, conversation_id=conversation_id, text="Ответ ИИ"
        )

    assert reply.ticket.id == ticket_id
    # Owner's final FSM (2026-11-19): the AI stage stays AI_PROCESSING —
    # the AI answer does not open the ticket.
    assert reply.ticket.status == TicketStatus.AI_PROCESSING
    assert reply.message.sequence_no == 4  # hello, greeting, question, AI
    assert reply.message.author_type == MessageAuthorType.AI

    async with session_factory() as check:
        events = list((await check.scalars(
            select(OutboxEvent.event_type).order_by(OutboxEvent.created_at)
        )).all())
    assert events == [
        "message.outbound",
        "message.user_received",
        "message.user_received",
        "message.outbound",
    ]


@pytest.mark.anyio
async def test_operator_reply_pends_user_and_takes_over_dialog(session_factory) -> None:
    service = MessageService()
    async with session_factory() as session:
        # Neutral question: the operator-request detector (2026-11-23) must
        # not fire — this test exercises the reply FSM, not the trigger.
        first = await start_dialog(session, "Не работает принтер")
        ticket_id = first.ticket.id

    async with session_factory() as session:
        reply = await service.add_operator_reply(
            session, ticket_id=ticket_id, text="Здравствуйте, я оператор"
        )

    # D-011: straight to PENDING_USER; dialog in human mode.
    assert reply.ticket.status == TicketStatus.PENDING_USER
    assert reply.conversation.mode == DialogMode.HUMAN_ACTIVE
    assert reply.message.sequence_no == 4

    # User's next message returns the ticket to OPEN (docs/01 §5).
    async with session_factory() as session:
        follow_up = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="Вот скриншот")
        )
    assert follow_up.ticket.status == TicketStatus.OPEN
    assert follow_up.message.sequence_no == 5


@pytest.mark.anyio
async def test_resolve_then_user_message_starts_new_ticket(session_factory) -> None:
    """D-010 revised: a resolved ticket is terminal — the user's next message
    creates a NEW ticket in a NEW dialog; no reopen exists."""
    service = MessageService()
    async with session_factory() as session:
        first = await start_dialog(session, "Проблема")
        ticket_id, old_conversation_id = first.ticket.id, first.conversation.id

    async with session_factory() as session:
        await TicketService().resolve(session, ticket_id)

    async with session_factory() as session:
        again = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="Опять сломалось")
        )

    assert again.ticket_reopened is False
    assert again.ticket.id != ticket_id
    assert again.conversation.id != old_conversation_id
    assert again.conversation_created is True


@pytest.mark.anyio
async def test_close_then_new_message_starts_new_ticket_and_dialog(
    session_factory,
) -> None:
    service = MessageService()
    async with session_factory() as session:
        first = await start_dialog(session, "Проблема №1")
        ticket_id, old_conversation_id = first.ticket.id, first.conversation.id

    async with session_factory() as session:
        await TicketService().close(session, ticket_id)

    async with session_factory() as session:
        second = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="Новая проблема")
        )

    assert second.ticket.id != ticket_id
    assert second.conversation.id != old_conversation_id
    assert second.conversation_created is True
    # Fresh dialog: greeting stage, the ticket is already AI_PROCESSING.
    assert second.ticket.status == TicketStatus.AI_PROCESSING
    assert second.message.sequence_no == 1  # numbering restarts in the new dialog

    # The old dialog is closed with its sessions ENDED.
    async with session_factory() as check:
        old_conversation = await check.get(Conversation, old_conversation_id)
        assert old_conversation is not None
        assert old_conversation.mode == DialogMode.CLOSED
        sessions = list(
            (
                await check.scalars(
                    select(ConversationSession).where(
                        ConversationSession.conversation_id == old_conversation_id
                    )
                )
            ).all()
        )
        assert {s.status for s in sessions} == {SessionStatus.ENDED}


@pytest.mark.anyio
async def test_concurrent_messages_in_one_dialog_get_distinct_sequences(
    session_factory,
) -> None:
    """Two simultaneous user messages: no duplicates, one ticket, retry wins."""
    service = MessageService()
    async with session_factory() as session:
        first = await start_dialog(session, "Первое")
        conversation_id = first.conversation.id
        ticket_id = first.ticket.id

    async def send(text_value: str) -> None:
        async with session_factory() as session:
            await service.handle_incoming_user_message(
                session,
                channel_type="tag",
                external_user_id=INGRESS["external_user_id"],
                text=text_value,
            )

    # Both live messages observe the same state_version; the optimistic-lock
    # loser must retry the FSM transition instead of failing (D-039 flow).
    await asyncio.gather(send("Второе"), send("Третье"))

    async with session_factory() as check:
        sequences = list(
            (
                await check.scalars(
                    select(Message.sequence_no).where(
                        Message.conversation_id == conversation_id
                    )
                )
            ).all()
        )
        ticket = await check.get(Ticket, ticket_id)
        assert ticket is not None
        # hello, greeting, question + the two concurrent messages.
        assert sorted(sequences) == [1, 2, 3, 4, 5]
        assert ticket.status == TicketStatus.AI_PROCESSING  # D-039, both raced here
        assert ticket.state_version == 2


@pytest.mark.anyio
async def test_optimistic_conflict_on_simultaneous_resolve(session_factory) -> None:
    async with session_factory() as session:
        first = await start_dialog(session, "Конфликтный тикет")
        ticket_id = first.ticket.id

    async with session_factory() as loser, session_factory() as winner:
        # Both load version 1, then the winner commits first. The loser keeps
        # a strong reference: the identity map is weak, so a discarded result
        # would be GC'd and session.get would re-fetch the winner's committed
        # state instead of raising the optimistic-lock conflict.
        loser_ticket = await loser.get(Ticket, ticket_id)
        stale_version = loser_ticket.state_version
        await winner.get(Ticket, ticket_id)
        await TicketService().resolve(winner, ticket_id)
        before = await _lifecycle_effects(winner)

        with pytest.raises(StateConflict):
            await TicketService().resolve(loser, ticket_id)

        assert await _lifecycle_effects(winner) == before
    assert stale_version == 2  # both loaded after the first message (v1 -> v2)


async def _lifecycle_effects(session) -> tuple[frozenset, ...]:
    return tuple([
        frozenset(await session.scalars(select(model.id)))
        for model in (Message, OutboxEvent, AuditLog)
    ])


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("mutation", "winner_mutation"),
    [
        ("close", "resolve"),
        ("close", "close"),
        ("close_on_timeout", "resolve"),
        ("close_on_timeout", "close_on_timeout"),
    ],
)
async def test_stale_terminal_mutation_conflicts_without_side_effects(
    session_factory, mutation, winner_mutation,
) -> None:
    async with session_factory() as session:
        first = await start_dialog(session, "Stale terminal mutation")
        ticket_id = first.ticket.id
    async with session_factory() as loser, session_factory() as winner:
        stale = await loser.get(Ticket, ticket_id)
        assert stale.state_version == 2
        await getattr(TicketService(), winner_mutation)(winner, ticket_id)
        await winner.commit()
        before = await _lifecycle_effects(winner)
        with pytest.raises(StateConflict, match="changed concurrently"):
            await getattr(TicketService(), mutation)(loser, ticket_id=ticket_id)
        assert await _lifecycle_effects(winner) == before


@pytest.mark.anyio
@pytest.mark.parametrize("mutation", ["resolve", "close", "close_on_timeout"])
async def test_fresh_terminal_mutation_preserves_transition_contract(
    session_factory, mutation,
) -> None:
    async with session_factory() as session:
        first = await start_dialog(session, "Fresh terminal mutation")
        ticket_id = first.ticket.id
        await getattr(TicketService(), mutation)(session, ticket_id)
        await session.commit()
        before = await _lifecycle_effects(session)
    async with session_factory() as session:
        if mutation == "close_on_timeout":
            assert await TicketService().close_on_timeout(session, ticket_id) is None
        else:
            with pytest.raises(TransitionNotAllowed):
                await getattr(TicketService(), mutation)(session, ticket_id)
        assert await _lifecycle_effects(session) == before


@pytest.mark.anyio
@pytest.mark.parametrize("mutation", ["resolve", "close", "close_on_timeout"])
@pytest.mark.parametrize("expired_attributes", [None, ["state_version"], ["status"]])
async def test_terminal_mutation_with_expired_identity(
    session_factory, mutation, expired_attributes,
) -> None:
    async with session_factory() as session:
        first = await start_dialog(session, "Expired identity")
        ticket = first.ticket
        ticket_id = ticket.id
        session.expire(ticket, attribute_names=expired_attributes)
        result = await getattr(TicketService(), mutation)(session, ticket_id)
        assert result is ticket
        assert result.state_version == 3
        assert result.status == (
            TicketStatus.RESOLVED if mutation == "resolve" else TicketStatus.CLOSED
        )
        await session.commit()


@pytest.mark.anyio
@pytest.mark.parametrize("competing_resolve", [False, True])
async def test_resolve_retry_keeps_original_version_after_savepoint_expiration(
    session_factory, competing_resolve,
) -> None:
    async with session_factory() as session:
        first = await start_dialog(session, "Retry version")
        ticket_id = first.ticket.id
        blocker = Conversation(user_id=first.ticket.user_id)
        session.add(blocker)
        await session.flush()
        blocked_ticket = Ticket(
            conversation_id=blocker.id,
            user_id=first.ticket.user_id,
            status=TicketStatus.AI_PROCESSING,
        )
        session.add(blocked_ticket)
        await session.commit()
    retrying = asyncio.Event()
    resume = asyncio.Event()

    class ContendedResolve(TicketService):
        lock_attempts = 0
        block_note = True

        async def _lock_assignment(self, session, ticket_id, assignee_id=None):
            self.lock_attempts += 1
            if self.lock_attempts == 2:
                retrying.set()
                await resume.wait()
            return await super()._lock_assignment(session, ticket_id, assignee_id)

        async def _notify_resolution(self, session, conversation_id, **kwargs):
            await super()._notify_resolution(session, conversation_id, **kwargs)
            if self.block_note:
                self.block_note = False
                await self._routing.lock_ticket(session, blocked_ticket.id)

    async with session_factory() as holder, session_factory() as loser:
        await holder.execute(
            select(Conversation).where(Conversation.id == blocker.id).with_for_update()
        )
        stale = await loser.get(Ticket, ticket_id)
        assert stale.state_version == 2
        service = ContendedResolve()
        task = asyncio.create_task(service.resolve(loser, ticket_id))
        try:
            await asyncio.wait_for(retrying.wait(), 5)
            assert "state_version" in inspect(stale).expired_attributes
            if competing_resolve:
                async with session_factory() as winner:
                    await TicketService().resolve(winner, ticket_id)
        finally:
            resume.set()
        if competing_resolve:
            with pytest.raises(StateConflict, match="changed concurrently"):
                await asyncio.wait_for(task, 5)
        else:
            resolved = await asyncio.wait_for(task, 5)
            assert resolved.state_version == 3
        assert service.lock_attempts == 2
        await holder.rollback()
    async with session_factory() as session:
        ticket = await session.get(Ticket, ticket_id)
        assert ticket.status == TicketStatus.RESOLVED
        assert ticket.state_version == 3
        notes = list(await session.scalars(
            select(Message).where(
                Message.conversation_id == ticket.conversation_id,
                Message.author_type == MessageAuthorType.SYSTEM,
                Message.text.contains("Оцените, пожалуйста"),
            )
        ))
        assert len(notes) == 1
        outbound = list(await session.scalars(
            select(OutboxEvent).where(OutboxEvent.aggregate_id == notes[0].id)
        ))
        assert len(outbound) == 1
        audits = list(await session.scalars(
            select(AuditLog).where(
                AuditLog.entity_id == ticket_id, AuditLog.action == "ticket.resolved"
            )
        ))
        assert len(audits) == 1


@pytest.mark.anyio
async def test_expired_session_is_replaced_lazily(session_factory) -> None:
    conversation_id, _ = await _seed_conversation(session_factory, "user-expired-1")

    # Age the ACTIVE session into the past (expires_at = started_at + 3h holds).
    await _expire_seed_session(session_factory, conversation_id)

    async with session_factory() as session:
        fresh = await SessionService().ensure_active(session, conversation_id)

    assert fresh.expires_at - fresh.started_at == SESSION_DURATION
    assert fresh.expires_at > datetime.now(UTC)


@pytest.mark.anyio
async def test_worker_expires_due_sessions_only(session_factory) -> None:
    from app.worker.tasks import expire_sessions

    conversation_id, _ = await _seed_conversation(session_factory, "user-expired-2")
    other_id, _ = await _seed_conversation(session_factory, "user-fresh-2")

    # The first dialog's session started 4 hours ago; the second is fresh.
    await _expire_seed_session(session_factory, conversation_id)

    expired = await expire_sessions({"session_factory": session_factory})

    assert expired == 1
    async with session_factory() as check:
        statuses = dict(
            (
                await check.execute(
                    select(
                        ConversationSession.conversation_id,
                        ConversationSession.status,
                    )
                )
            ).all()
        )
    assert statuses[conversation_id] == SessionStatus.EXPIRED
    assert statuses[other_id] == SessionStatus.ACTIVE


async def _seed_conversation(
    session_factory, external_user_id: str
) -> tuple[uuid.UUID, uuid.UUID]:
    async with session_factory() as session:
        result = await MessageService().handle_incoming_user_message(
            session,
            channel_type="tag",
            external_user_id=external_user_id,
            text="здравствуйте",
        )
        conversation_id, user_id = result.conversation.id, result.message.author_user_id
    assert user_id is not None
    return conversation_id, user_id


async def _expire_seed_session(session_factory, conversation_id: uuid.UUID) -> None:
    async with session_factory() as session:
        active = await SessionRepository().get_active(session, conversation_id)
        assert active is not None
        active.started_at = datetime.now(UTC) - timedelta(hours=4)
        active.expires_at = active.started_at + SESSION_DURATION
        await session.commit()


async def _wait_for_pg_blocker(session_factory, pid: int) -> None:
    async with session_factory() as observer:
        while not await observer.scalar(text("SELECT pg_blocking_pids(:pid)"), {"pid": pid}):
            await asyncio.sleep(0.01)


@pytest.mark.anyio
async def test_expired_ingress_waits_for_manual_close_without_holding_session_lock(
    session_factory,
) -> None:
    async with session_factory() as session:
        original = await MessageService().handle_incoming_user_message(
            session, **ingress_kwargs(text="Initial", external_post_id="before-close-race")
        )
    conversation_id = original.conversation.id
    await _expire_seed_session(session_factory, conversation_id)
    close_before_end = asyncio.Event()
    release_close = asyncio.Event()

    class PausedCloseSessions(SessionService):
        async def end_active(self, session, conversation_id):
            close_before_end.set()
            await release_close.wait()
            await super().end_active(session, conversation_id)

    async with session_factory() as closer, session_factory() as ingress:
        ingress_pid = await ingress.scalar(text("SELECT pg_backend_pid()"))
        close_task = asyncio.create_task(TicketService(sessions=PausedCloseSessions()).close(
            closer, original.ticket.id
        ))
        await asyncio.wait_for(close_before_end.wait(), 5)
        incoming_task = asyncio.create_task(MessageService().handle_incoming_user_message(
            ingress, **ingress_kwargs(text="Must persist", external_post_id="during-close-race")
        ))
        try:
            await asyncio.wait_for(_wait_for_pg_blocker(session_factory, ingress_pid), 5)
            async with session_factory() as observer:
                session_id = await observer.scalar(
                    select(ConversationSession.id)
                    .where(ConversationSession.conversation_id == conversation_id)
                    .with_for_update(nowait=True)
                )
                assert session_id == original.session.id
            assert not incoming_task.done()
        finally:
            release_close.set()
            closed, incoming = await asyncio.wait_for(asyncio.gather(close_task, incoming_task), 5)
    assert closed.status == TicketStatus.CLOSED
    assert incoming.ticket.id != original.ticket.id
    assert incoming.conversation_created
    assert incoming.ticket.status == TicketStatus.AI_PROCESSING
    assert incoming.conversation.mode == DialogMode.AI_ACTIVE
    assert incoming.message.sequence_no == 1
    assert incoming.session.expires_at - incoming.session.started_at == SESSION_DURATION
    async with session_factory() as session:
        replay = await MessageService().handle_incoming_user_message(
            session, **ingress_kwargs(text="Replay", external_post_id="during-close-race")
        )
        assert replay.deduplicated
        assert replay.message.id == incoming.message.id
        assert await session.scalar(select(func.count()).select_from(Message).where(
            Message.external_post_id == "during-close-race"
        )) == 1
        assert await session.scalar(select(func.count()).select_from(Ticket)) == 2
        assert (await session.get(Conversation, conversation_id)).mode == DialogMode.CLOSED
        assert (await session.get(ConversationSession, original.session.id)).status == (
            SessionStatus.ENDED
        )
        assert await session.scalar(select(func.count()).select_from(AuditLog).where(
            AuditLog.action == "ticket.closed", AuditLog.entity_id == original.ticket.id
        )) == 1
        assert await session.scalar(select(func.count()).select_from(AuditLog).where(
            AuditLog.action == "ticket.timeout_closed", AuditLog.entity_id == original.ticket.id
        )) == 0


@pytest.mark.anyio
@pytest.mark.parametrize("method", ["ensure_active", "has_live_session"])
async def test_session_mutations_lock_conversation_before_expired_session(session_factory, method):
    conversation_id, _ = await _seed_conversation(session_factory, f"lock-order-{method}")
    await _expire_seed_session(session_factory, conversation_id)
    async with session_factory() as holder, session_factory() as contender:
        await holder.execute(
            select(Conversation.id).where(Conversation.id == conversation_id)
            .with_for_update(key_share=True)
        )
        contender_pid = await contender.scalar(text("SELECT pg_backend_pid()"))
        operation = asyncio.create_task(
            getattr(SessionService(), method)(contender, conversation_id)
        )
        try:
            await asyncio.wait_for(_wait_for_pg_blocker(session_factory, contender_pid), 5)
            assert await asyncio.wait_for(SessionRepository().end_active(
                holder, conversation_id, at=datetime.now(UTC)
            ), 2) == 1
        finally:
            await holder.rollback()
        await asyncio.wait_for(operation, 5)
        await contender.commit()
