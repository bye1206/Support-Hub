import asyncio
import os
import shutil
import subprocess
import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.config import get_settings
from app.models import (
    AuditActorType,
    AuditLog,
    Conversation,
    FileDeletion,
    HelpedOffer,
    Message,
    MessageAttachment,
    MessageAuthorType,
    Operator,
    OutboxEvent,
    Ticket,
    TicketRating,
    TicketStatus,
    User,
    UserInteractionRating,
)
from scripts.purge_test_chat_files import run as remove_queued_files

DEPLOY_DIR = Path(__file__).resolve().parents[2] / "deploy"
PURGE_SCRIPT = DEPLOY_DIR / "purge_test_data_before_2026-12-08.sql"
PREVIEW_SCRIPT = DEPLOY_DIR / "preview_test_data_before_2026-12-08.sql"


def _psql(
    url: str, script: Path, *, expected_count: int | None = None,
    expected_active_count: int = 0,
) -> subprocess.CompletedProcess[str]:
    if shutil.which("psql") is None:
        pytest.skip("PostgreSQL psql client is unavailable")
    database = make_url(url)
    env = {
        **os.environ,
        "PGHOST": database.host or "127.0.0.1",
        "PGPORT": str(database.port or 5432),
        "PGUSER": database.username or "",
        "PGPASSWORD": database.password or "",
        "PGDATABASE": database.database or "",
    }
    command = ["psql", "-X", "-v", "ON_ERROR_STOP=1"]
    if expected_count is not None:
        command.extend([
            "-v", f"expected_database={database.database}",
            "-v", f"expected_count={expected_count}",
            "-v", f"expected_active_count={expected_active_count}",
        ])
    command.extend(["-f", str(script)])
    return subprocess.run(command, env=env, text=True, capture_output=True, check=False)


async def _seed(
    url: str, *, old_status: TicketStatus = TicketStatus.RESOLVED,
) -> dict[str, uuid.UUID | str]:
    engine = create_async_engine(url)
    try:
        factory = async_sessionmaker(engine, expire_on_commit=False)
        async with factory() as session:
            user = User(display_name="Same user with old and new tickets")
            operator = Operator(email="purge-safety@example.test")
            session.add_all([user, operator])
            await session.flush()
            old_conversation = Conversation(user_id=user.id)
            new_conversation = Conversation(user_id=user.id)
            session.add_all([old_conversation, new_conversation])
            await session.flush()
            old_ticket = Ticket(
                conversation_id=old_conversation.id, user_id=user.id,
                status=old_status,
                created_at=datetime(2026, 12, 8, 12, 59, tzinfo=UTC),
            )
            new_ticket = Ticket(
                conversation_id=new_conversation.id, user_id=user.id,
                status=TicketStatus.OPEN,
                created_at=datetime(2026, 12, 8, 13, tzinfo=UTC),
            )
            session.add_all([old_ticket, new_ticket])
            await session.flush()
            old_message = Message(
                conversation_id=old_conversation.id, sequence_no=1,
                author_type=MessageAuthorType.USER, author_user_id=user.id,
                text="Old test question",
            )
            new_message = Message(
                conversation_id=new_conversation.id, sequence_no=1,
                author_type=MessageAuthorType.USER, author_user_id=user.id,
                text="Live question",
            )
            session.add_all([old_message, new_message])
            await session.flush()
            old_answer = Message(
                conversation_id=old_conversation.id, sequence_no=2,
                reply_to_message_id=old_message.id,
                author_type=MessageAuthorType.AI, text="Test answer",
            )
            session.add(old_answer)
            await session.flush()
            file_key = uuid.uuid4().hex
            session.add_all([
                MessageAttachment(
                    conversation_id=old_conversation.id, message_id=old_answer.id,
                    file_name="old.png", mime_type="image/png", size_bytes=8,
                    storage_key=file_key,
                ),
                TicketRating(ticket_id=old_ticket.id, score=1, review_text="test feedback"),
                TicketRating(ticket_id=new_ticket.id, score=5),
                UserInteractionRating(
                    ticket_id=old_ticket.id, author_id=operator.id, score=2,
                    comment="test operator feedback",
                ),
                HelpedOffer(
                    message_id=old_answer.id, ticket_id=old_ticket.id,
                    conversation_id=old_conversation.id,
                ),
                OutboxEvent(
                    event_type="message.outbound", aggregate_type="message",
                    aggregate_id=old_answer.id, idempotency_key=f"purge-old:{old_answer.id}",
                    payload={"message_id": str(old_answer.id)},
                ),
                OutboxEvent(
                    event_type="message.outbound", aggregate_type="message",
                    aggregate_id=new_message.id, idempotency_key=f"purge-new:{new_message.id}",
                    payload={"message_id": str(new_message.id)},
                ),
                AuditLog(
                    actor_type=AuditActorType.SYSTEM, action="ticket.created",
                    entity_type="ticket", entity_id=old_ticket.id,
                ),
            ])
            await session.commit()
            return {
                "user": user.id,
                "old_ticket": old_ticket.id,
                "new_ticket": new_ticket.id,
                "new_message": new_message.id,
                "file_key": file_key,
            }
    finally:
        await engine.dispose()


def test_old_chat_purge_preserves_live_records_and_rating_trigger(test_db_url: str) -> None:
    keys = asyncio.run(_seed(test_db_url))
    preview = _psql(test_db_url, PREVIEW_SCRIPT)
    assert preview.returncode == 0, preview.stderr
    assert "test feedback" not in preview.stdout
    wrong_count = _psql(test_db_url, PURGE_SCRIPT, expected_count=2)
    assert wrong_count.returncode != 0
    assert "Ticket counts changed" in wrong_count.stderr
    result = _psql(test_db_url, PURGE_SCRIPT, expected_count=1)
    assert result.returncode == 0, result.stderr
    assert "Committed" in result.stdout

    async def verify() -> None:
        engine = create_async_engine(test_db_url)
        try:
            async with async_sessionmaker(engine)() as session:
                assert await session.get(Ticket, keys["old_ticket"]) is None
                assert await session.get(Ticket, keys["new_ticket"]) is not None
                assert await session.get(User, keys["user"]) is not None
                assert await session.get(Message, keys["new_message"]) is not None
                assert await session.scalar(select(func.count()).select_from(TicketRating)) == 1
                assert await session.scalar(
                    select(func.count()).select_from(UserInteractionRating)
                ) == 0
                assert await session.scalar(select(func.count()).select_from(HelpedOffer)) == 0
                assert await session.scalar(select(func.count()).select_from(OutboxEvent)) == 1
                assert await session.scalar(select(func.count()).select_from(AuditLog)) == 1
                deletion = await session.get(FileDeletion, keys["file_key"])
                assert deletion is not None
                assert deletion.reason == "test_chat_purge_20261208"
                trigger = await session.scalar(text(
                    "SELECT tgenabled::text FROM pg_trigger WHERE "
                    "tgname = 'user_interaction_ratings_immutable'"
                ))
                assert trigger == "O"
        finally:
            await engine.dispose()

    asyncio.run(verify())


def test_active_old_ticket_requires_explicit_count(test_db_url: str) -> None:
    keys = asyncio.run(_seed(test_db_url, old_status=TicketStatus.OPEN))
    result = _psql(test_db_url, PURGE_SCRIPT, expected_count=1)
    assert result.returncode != 0
    assert "Ticket counts changed" in result.stderr

    async def verify() -> None:
        engine = create_async_engine(test_db_url)
        try:
            async with async_sessionmaker(engine)() as session:
                assert await session.get(Ticket, keys["old_ticket"]) is not None
        finally:
            await engine.dispose()

    asyncio.run(verify())
    confirmed = _psql(
        test_db_url, PURGE_SCRIPT, expected_count=1, expected_active_count=1,
    )
    assert confirmed.returncode == 0, confirmed.stderr


def test_file_purge_only_removes_keys_queued_by_chat_purge(
    test_db_url: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    keys = asyncio.run(_seed(test_db_url))
    result = _psql(test_db_url, PURGE_SCRIPT, expected_count=1)
    assert result.returncode == 0, result.stderr
    old_file = tmp_path / str(keys["file_key"])
    old_file.write_bytes(b"old file")
    retained_file = tmp_path / uuid.uuid4().hex
    retained_file.write_bytes(b"retained file")
    monkeypatch.setenv("DATABASE_URL", test_db_url)
    monkeypatch.setenv("FILES_DIR", str(tmp_path))
    get_settings.cache_clear()
    try:
        with pytest.raises(ValueError, match="must match"):
            asyncio.run(remove_queued_files(
                apply=True, database="wrong_database", files_dir=str(tmp_path)
            ))
        assert old_file.exists()
        asyncio.run(remove_queued_files(apply=False, database=None, files_dir=None))
        assert old_file.exists()
        asyncio.run(remove_queued_files(
            apply=True, database="support_hub_test", files_dir=str(tmp_path)
        ))
        assert not old_file.exists()
        assert retained_file.read_bytes() == b"retained file"

        async def check_tombstone() -> None:
            engine = create_async_engine(test_db_url)
            try:
                async with async_sessionmaker(engine)() as session:
                    assert await session.get(FileDeletion, keys["file_key"]) is None
            finally:
                await engine.dispose()

        asyncio.run(check_tombstone())
    finally:
        get_settings.cache_clear()
