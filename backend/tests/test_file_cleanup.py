import asyncio
import io
import os
import threading
import uuid
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from pydantic import ValidationError
from sqlalchemy import event, func, inspect, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import (
    AsyncConnection,
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.config import Settings
from app.infra import db as db_module
from app.infra.db import (
    UPLOAD_RESERVATION_FACTORY,
    DatabaseClient,
    UploadReservationDatabase,
)
from app.infra.file_storage import FileStorageError, LocalFileStorage
from app.models import (
    Conversation,
    FileDeletion,
    KbArticle,
    KbAttachment,
    Message,
    MessageAttachment,
    MessageAuthorType,
    User,
)
from app.repositories.attachments import AttachmentRepository
from app.repositories.file_cleanup import FileCleanupRepository
from app.repositories.kb import KbRepository
from app.services.file_cleanup import cleanup_local_attachments, reserve_upload_key
from app.services.messages import IncomingFile, MessageService
from tests.conftest import ADMIN_DSN, BACKEND_DIR

NOW = datetime(2026, 11, 27, tzinfo=UTC)


@pytest.fixture(autouse=True)
def clean_tables_between_tests() -> None:
    pass


@pytest.fixture(scope="module")
def cleanup_database() -> Iterator[str]:
    name = f"support_hub_cleanup_test_{uuid.uuid4().hex}"
    admin_dsn = os.environ.get("CLEANUP_TEST_ADMIN_DSN", ADMIN_DSN)
    from sqlalchemy.engine import make_url

    url = make_url(admin_dsn).set(drivername="postgresql+asyncpg", database=name)

    async def create() -> None:
        connection = await asyncpg.connect(admin_dsn, timeout=3)
        try:
            await connection.execute(f'CREATE DATABASE "{name}"')
        finally:
            await connection.close()

    async def drop() -> None:
        connection = await asyncpg.connect(admin_dsn, timeout=3)
        try:
            await connection.execute(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                "WHERE datname = $1 AND pid <> pg_backend_pid()",
                name,
            )
            await connection.execute(f'DROP DATABASE "{name}"')
        finally:
            await connection.close()

    try:
        asyncio.run(create())
    except (OSError, asyncpg.PostgresError):
        pytest.skip("Isolated PostgreSQL test database is unavailable")
    previous = os.environ.get("DATABASE_URL")
    value = url.render_as_string(hide_password=False)
    config = Config()
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    try:
        os.environ["DATABASE_URL"] = value
        command.upgrade(config, "0030_file_deletions")
        command.downgrade(config, "0029_multiple_attachments")
        command.upgrade(config, "0030_file_deletions")
        yield value
    finally:
        with db_module._FALLBACK_GUARD:
            leftover = list(db_module._FALLBACK_POOLS.values())
            db_module._FALLBACK_POOLS.clear()
        for pool in leftover:
            pool._engine.sync_engine.dispose()
        if previous is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = previous
        asyncio.run(drop())


@pytest.fixture
async def cleanup_factory(
    cleanup_database: str,
) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    engine = create_async_engine(cleanup_database)
    try:
        async with engine.begin() as connection:
            await connection.execute(text(
                "DO $$ DECLARE r RECORD; BEGIN "
                "FOR r IN (SELECT tablename FROM pg_tables "
                "WHERE schemaname = 'public' AND tablename <> 'alembic_version') "
                "LOOP EXECUTE 'TRUNCATE TABLE public.' || quote_ident(r.tablename) "
                "|| ' CASCADE'; END LOOP; END $$;"
            ))
        yield async_sessionmaker(engine, expire_on_commit=False)
    finally:
        await engine.dispose()


@pytest.fixture
def settings() -> Settings:
    return Settings(_env_file=None, file_cleanup_enabled=True)


async def seed_chat(factory: async_sessionmaker[AsyncSession]) -> tuple[uuid.UUID, uuid.UUID]:
    async with factory() as session, session.begin():
        user = User(display_name="Cleanup test")
        session.add(user)
        await session.flush()
        conversation = Conversation(user_id=user.id)
        session.add(conversation)
        await session.flush()
        message = Message(
            conversation_id=conversation.id, sequence_no=1,
            author_type=MessageAuthorType.SYSTEM, text="test",
        )
        session.add(message)
        await session.flush()
        return conversation.id, message.id


async def add_pending(
    factory: async_sessionmaker[AsyncSession], storage: LocalFileStorage,
    conversation_id: uuid.UUID, *, age: timedelta = timedelta(days=8),
    message_id: uuid.UUID | None = None, key: str | None = None,
) -> MessageAttachment:
    key = key or await storage.save(b"attachment")
    async with factory() as session, session.begin():
        attachment = MessageAttachment(
            conversation_id=conversation_id, message_id=message_id,
            file_name="test.txt", mime_type="text/plain", size_bytes=10,
            storage_key=key, created_at=NOW - age,
        )
        session.add(attachment)
        await session.flush()
        return attachment


async def add_kb(
    factory: async_sessionmaker[AsyncSession], storage: LocalFileStorage, *,
    deleted_at: datetime | None = None, key: str | None = None,
) -> tuple[KbArticle, KbAttachment]:
    key = key or await storage.save(b"kb attachment")
    async with factory() as session, session.begin():
        article = KbArticle(title="Live note", body="Unsaved editor body", deleted_at=deleted_at)
        session.add(article)
        await session.flush()
        attachment = KbAttachment(
            article_id=article.id, file_name="note.txt", mime_type="text/plain",
            size_bytes=13, storage_key=key, created_at=NOW - timedelta(days=90),
        )
        session.add(attachment)
        await session.flush()
        return article, attachment


@pytest.mark.anyio
async def test_pending_boundary_fresh_linked_and_live_kb(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path, settings: Settings,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    conversation, message = await seed_chat(cleanup_factory)
    old = await add_pending(cleanup_factory, storage, conversation)
    boundary = await add_pending(cleanup_factory, storage, conversation, age=timedelta(days=7))
    fresh = await add_pending(
        cleanup_factory, storage, conversation, age=timedelta(days=7, microseconds=-1),
    )
    linked = await add_pending(cleanup_factory, storage, conversation, message_id=message)
    _, kb_file = await add_kb(cleanup_factory, storage)
    inventory = await cleanup_local_attachments(cleanup_factory, settings=settings, now=NOW)
    assert inventory == {
        "pending_eligible": 2, "kb_expired": 0, "tombstones": 0,
        "tombstones_due": 0, "tombstones_referenced": 0,
    }
    assert len(list(tmp_path.iterdir())) == 5
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=NOW, dry_run=False,
    )
    assert result["pending_removed"] == result["files_deleted"] == 2
    for attachment in (old, boundary):
        assert not (tmp_path / attachment.storage_key).exists()
    for attachment in (fresh, linked, kb_file):
        assert (tmp_path / attachment.storage_key).exists()
    async with cleanup_factory() as session:
        assert await session.get(MessageAttachment, old.id) is None
        assert await session.get(MessageAttachment, linked.id) is not None


@pytest.mark.anyio
async def test_pending_batch_and_configurable_grace(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path, settings: Settings,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    conversation, _ = await seed_chat(cleanup_factory)
    for _ in range(3):
        await add_pending(cleanup_factory, storage, conversation, age=timedelta(days=10))
    retained = await add_pending(cleanup_factory, storage, conversation)
    settings.file_cleanup_pending_grace_days = 10
    settings.file_cleanup_batch_size = 2
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=NOW, dry_run=False,
    )
    assert result["pending_removed"] == 2
    assert result["files_deleted"] == 2
    assert (tmp_path / retained.storage_key).exists()


@pytest.mark.anyio
async def test_kb_purge_enqueues_before_cascade_and_is_bounded(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path, settings: Settings,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    for _ in range(3):
        await add_kb(cleanup_factory, storage, deleted_at=NOW - timedelta(days=15))
    boundary, _ = await add_kb(cleanup_factory, storage, deleted_at=NOW - timedelta(days=14))
    async with cleanup_factory() as session, session.begin():
        assert await KbRepository().purge_expired(session, now=NOW, batch_size=2) == 2
        assert await session.scalar(select(func.count()).select_from(FileDeletion)) == 2
        assert await session.scalar(select(func.count()).select_from(KbAttachment)) == 2
        assert await session.get(KbArticle, boundary.id) is not None
        assert len(list(tmp_path.iterdir())) == 4
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=NOW, dry_run=False,
    )
    assert result["kb_purged"] == 1
    assert result["files_deleted"] == 3
    assert len(list(tmp_path.iterdir())) == 1


@pytest.mark.anyio
@pytest.mark.parametrize("operation", ["delete", "purge"])
async def test_kb_metadata_failure_rolls_back_tombstone_and_preserves_bytes(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path, operation: str,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    article, attachment = await add_kb(
        cleanup_factory, storage, deleted_at=NOW - timedelta(days=15),
    )
    with pytest.raises(IntegrityError):
        async with cleanup_factory() as session, session.begin():
            if operation == "delete":
                await KbRepository().delete_attachment(session, attachment.id)
            else:
                await KbRepository().purge_expired(session, now=NOW)
            session.add(KbAttachment(
                article_id=uuid.uuid4(), file_name="invalid", mime_type="text/plain",
                size_bytes=1, storage_key="invalid",
            ))
            await session.flush()
    assert await storage.open(attachment.storage_key) == b"kb attachment"
    async with cleanup_factory() as session:
        assert await session.get(KbAttachment, attachment.id) is not None
        assert await session.get(KbArticle, article.id) is not None
        assert await session.get(FileDeletion, attachment.storage_key) is None


@pytest.mark.anyio
async def test_disk_failure_retry_and_missing_file_completion(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path,
    settings: Settings, monkeypatch: pytest.MonkeyPatch,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    _, attachment = await add_kb(cleanup_factory, storage)
    async with cleanup_factory() as session, session.begin():
        await KbRepository().delete_attachment(session, attachment.id)
    now = datetime.now(UTC)
    delete = storage.delete
    failure = AsyncMock(side_effect=PermissionError("disk unavailable"))
    monkeypatch.setattr(storage, "delete", failure)
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=now, dry_run=False,
    )
    assert result["failed"] == 1
    async with cleanup_factory() as session:
        row = await session.get(FileDeletion, attachment.storage_key)
        assert row is not None and row.attempts == 1 and row.last_error == "PermissionError"
        assert row.next_attempt_at == now + timedelta(seconds=300)
    await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=now, dry_run=False,
    )
    assert failure.await_count == 1
    await delete(attachment.storage_key)
    monkeypatch.setattr(storage, "delete", delete)
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage,
        now=now + timedelta(seconds=300), dry_run=False,
    )
    assert result["files_deleted"] == 1
    async with cleanup_factory() as session:
        assert await session.get(FileDeletion, attachment.storage_key) is None


@pytest.mark.anyio
@pytest.mark.parametrize("reference", ["message", "kb"])
async def test_shared_storage_key_vetoes_deletion(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path,
    settings: Settings, reference: str,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    conversation, message = await seed_chat(cleanup_factory)
    pending = await add_pending(cleanup_factory, storage, conversation)
    if reference == "message":
        await add_pending(
            cleanup_factory, storage, conversation, message_id=message, key=pending.storage_key,
        )
    else:
        await add_kb(cleanup_factory, storage, key=pending.storage_key)
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=NOW, dry_run=False,
    )
    assert result["pending_removed"] == result["referenced"] == 1
    assert result["files_deleted"] == 0
    assert await storage.open(pending.storage_key) == b"attachment"
    inventory = await cleanup_local_attachments(cleanup_factory, settings=settings, now=NOW)
    assert inventory["tombstones_referenced"] == 1
    assert inventory["tombstones_due"] == 0


@pytest.mark.anyio
async def test_link_wins_gc_skips_locked_row(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path, settings: Settings,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    conversation, message = await seed_chat(cleanup_factory)
    attachment = await add_pending(cleanup_factory, storage, conversation)
    async with cleanup_factory() as linker, linker.begin():
        await AttachmentRepository().link_to_message(
            linker, [attachment.id], conversation_id=conversation, message_id=message,
        )
        async with cleanup_factory() as collector, collector.begin():
            assert await FileCleanupRepository().collect_pending(
                collector, now=NOW, grace_days=7, batch_size=10,
            ) == 0
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=NOW, dry_run=False,
    )
    assert result["pending_removed"] == result["files_deleted"] == 0
    assert (tmp_path / attachment.storage_key).exists()


@pytest.mark.anyio
async def test_gc_wins_link_cannot_resurrect_removed_attachment(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    conversation, message = await seed_chat(cleanup_factory)
    attachment = await add_pending(cleanup_factory, storage, conversation)
    started = asyncio.Event()

    async def link() -> None:
        async with cleanup_factory() as session, session.begin():
            started.set()
            await AttachmentRepository().link_to_message(
                session, [attachment.id], conversation_id=conversation, message_id=message,
            )

    async with cleanup_factory() as collector, collector.begin():
        assert await FileCleanupRepository().collect_pending(
            collector, now=NOW, grace_days=7, batch_size=10,
        ) == 1
        task = asyncio.create_task(link())
        await started.wait()
        await asyncio.sleep(0.05)
        assert not task.done()
        assert (tmp_path / attachment.storage_key).exists()
    with pytest.raises(ValueError, match="not pending"):
        await asyncio.wait_for(task, timeout=5)


@pytest.mark.anyio
async def test_uncommitted_reference_blocks_physical_delete(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path, settings: Settings,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    key = await storage.save(b"keep")
    article, _ = await add_kb(cleanup_factory, storage)
    async with cleanup_factory() as session, session.begin():
        await FileCleanupRepository().enqueue(session, key, reason="test", now=NOW)
    async with cleanup_factory() as writer, writer.begin():
        writer.add(KbAttachment(
            article_id=article.id, file_name="shared", mime_type="text/plain",
            size_bytes=4, storage_key=key,
        ))
        await writer.flush()
        result = await cleanup_local_attachments(
            cleanup_factory, settings=settings, storage=storage, now=NOW, dry_run=False,
        )
        assert result["busy"] == 1
        assert await storage.open(key) == b"keep"
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=NOW, dry_run=False,
    )
    assert result["referenced"] == 1


@pytest.mark.anyio
@pytest.mark.parametrize("commit", [False, True])
async def test_upload_reservation_survives_only_rollback(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path,
    settings: Settings, commit: bool,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    conversation, _ = await seed_chat(cleanup_factory)
    service = MessageService(storage=storage)
    async with cleanup_factory() as session:
        attachments = await service._store_attachments(
            session, conversation_id=conversation, message_id=None,
            files=[IncomingFile(file_name="new", mime_type="text/plain", content=b"new")],
        )
        key = attachments[0].storage_key
        async with cleanup_factory() as observer:
            assert await observer.get(FileDeletion, key) is not None
        if commit:
            await session.commit()
        else:
            await session.rollback()
    async with cleanup_factory() as session:
        assert (await session.get(FileDeletion, key) is None) == commit
        now = datetime.now(UTC) + timedelta(days=8)
        if commit:
            attachment = await session.get(MessageAttachment, attachments[0].id)
            assert attachment is not None
            attachment.created_at = now
            await session.commit()
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage, now=now, dry_run=False,
    )
    assert result["files_deleted"] == (0 if commit else 1)
    assert (tmp_path / key).exists() == commit


@pytest.mark.anyio
async def test_failed_upload_metadata_leaves_retryable_reservation(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path, settings: Settings,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    service = MessageService(storage=storage)
    with pytest.raises(IntegrityError):
        async with cleanup_factory() as session, session.begin():
            await service._store_attachments(
                session, conversation_id=uuid.uuid4(), message_id=None,
                files=[IncomingFile(file_name="new", mime_type="text/plain", content=b"new")],
            )
    assert len(list(tmp_path.iterdir())) == 1
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage,
        now=datetime.now(UTC) + timedelta(days=8), dry_run=False,
    )
    assert result["files_deleted"] == 1
    assert not list(tmp_path.iterdir())


@pytest.mark.anyio
async def test_reservation_rechecks_references_after_ambiguous_rollback(
    cleanup_factory: async_sessionmaker[AsyncSession], tmp_path: Path, settings: Settings,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    async with cleanup_factory() as session:
        key = await reserve_upload_key(session)
        await storage.save(b"keep", key=key)
        await session.rollback()
    await add_kb(cleanup_factory, storage, key=key)
    result = await cleanup_local_attachments(
        cleanup_factory, settings=settings, storage=storage,
        now=datetime.now(UTC) + timedelta(days=8), dry_run=False,
    )
    assert result["referenced"] == 1
    assert await storage.open(key) == b"keep"


@pytest.mark.anyio
async def test_migration_indexes_registered(
    cleanup_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with cleanup_factory() as session:
        connection = await session.connection()
        indexes = await connection.run_sync(
            lambda conn: inspect(conn).get_indexes("message_attachments")
        )
        assert "ix_attachments_pending_age" in {index["name"] for index in indexes}
        indexes = await connection.run_sync(
            lambda conn: inspect(conn).get_indexes("file_deletions")
        )
        assert "ix_file_deletions_due" in {index["name"] for index in indexes}


@pytest.mark.anyio
async def test_disabled_cleanup_does_not_access_db_or_disk(tmp_path: Path) -> None:
    factory = AsyncMock()
    result = await cleanup_local_attachments(
        factory, dry_run=False, settings=Settings(_env_file=None, file_cleanup_enabled=False),
        storage=LocalFileStorage(str(tmp_path / "missing")),
    )
    assert result["disabled"] == 1
    factory.assert_not_called()


@pytest.mark.anyio
async def test_cleanup_requires_existing_shared_directory(
    tmp_path: Path, settings: Settings,
) -> None:
    factory = AsyncMock()
    with pytest.raises(FileStorageError, match="Shared FILES_DIR"):
        await cleanup_local_attachments(
            factory, dry_run=False, settings=settings,
            storage=LocalFileStorage(str(tmp_path / "missing")),
        )
    factory.assert_not_called()


@pytest.mark.anyio
@pytest.mark.parametrize(
    "key", ["..", ".", "../outside", "a/b", "a\\b", "C:outside", "x:stream", ""],
)
async def test_unsafe_storage_keys_are_rejected(tmp_path: Path, key: str) -> None:
    storage = LocalFileStorage(str(tmp_path))
    with pytest.raises(FileStorageError, match="Bad storage key"):
        await storage.delete(key)


@pytest.mark.anyio
async def test_symlinks_are_not_followed(tmp_path: Path) -> None:
    target = tmp_path / "target"
    target.write_bytes(b"keep")
    link = tmp_path / "link"
    try:
        link.symlink_to(target)
    except OSError:
        pytest.skip("Symlink creation is unavailable")
    with pytest.raises(FileStorageError, match="Symlinks"):
        await LocalFileStorage(str(tmp_path)).delete("link")
    assert target.read_bytes() == b"keep"


@pytest.mark.parametrize("days", [0, 6])
def test_grace_cannot_be_less_than_seven_days(days: int) -> None:
    with pytest.raises(ValidationError):
        Settings(_env_file=None, file_cleanup_pending_grace_days=days)


@pytest.mark.anyio
async def test_admin_delete_delegates_without_disk_io(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi import Request

    from app.api import admin

    session = AsyncMock(spec=AsyncSession)
    session.__aenter__.return_value = session
    session.begin = lambda: AsyncMock()
    repository_delete = AsyncMock()
    monkeypatch.setattr(KbRepository, "delete_attachment", repository_delete)
    storage = AsyncMock()
    monkeypatch.setattr(admin, "LocalFileStorage", storage)
    app = SimpleNamespace(state=SimpleNamespace(
        deps=SimpleNamespace(db=SimpleNamespace(session_factory=lambda: session))
    ))
    attachment_id = uuid.uuid4()
    await admin.delete_kb_attachment(attachment_id, Request({"type": "http", "app": app}), None)
    repository_delete.assert_awaited_once_with(session, attachment_id)
    storage.assert_not_called()


@pytest.mark.anyio
async def test_delete_waits_for_disk_before_propagating_cancellation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    storage = LocalFileStorage(str(tmp_path))
    key = await storage.save(b"remove")
    started = threading.Event()
    finish = threading.Event()
    original = Path.unlink

    def blocked_unlink(path: Path, missing_ok: bool = False) -> None:
        started.set()
        if not finish.wait(timeout=5):
            raise TimeoutError("Test did not release unlink")
        original(path, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", blocked_unlink)
    task = asyncio.create_task(storage.delete(key))
    try:
        assert await asyncio.to_thread(started.wait, 5)
        task.cancel()
        await asyncio.sleep(0.01)
        assert not task.done()
    finally:
        finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not (tmp_path / key).exists()


@pytest.mark.anyio
async def test_storage_reservation_never_overwrites_existing_key(tmp_path: Path) -> None:
    storage = LocalFileStorage(str(tmp_path))
    key = await storage.save(b"keep")
    with pytest.raises(FileStorageError):
        await storage.save(b"replace", key=key)
    assert await storage.open(key) == b"keep"


def test_cleanup_migration_offline_sql() -> None:
    output = io.StringIO()
    config = Config(output_buffer=output)
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    command.upgrade(config, "0029_multiple_attachments:0030_file_deletions", sql=True)
    sql = output.getvalue()
    assert "CREATE TABLE file_deletions" in sql
    assert "WHERE message_id IS NULL" in sql
    assert "ix_file_deletions_due" in sql
    assert "ix_kb_attachments_article" not in sql
    output.seek(0)
    output.truncate()
    command.downgrade(config, "0030_file_deletions:0029_multiple_attachments", sql=True)
    sql = output.getvalue()
    assert "DROP TABLE file_deletions" in sql
    assert "ix_kb_attachments_article" not in sql


@pytest.mark.anyio
@pytest.mark.parametrize("mode", ["managed", "engine_fallback", "connection_fallback"])
@pytest.mark.parametrize("pool_size,uploads", [(1, 4), (4, 12), (20, 24)])
async def test_uploads_do_not_wait_for_second_main_pool_connection(
    cleanup_factory: async_sessionmaker[AsyncSession], cleanup_database: str,
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str, pool_size: int, uploads: int,
) -> None:
    conversation, message = await seed_chat(cleanup_factory)
    engine = create_async_engine(
        cleanup_database, pool_size=pool_size, max_overflow=0, pool_timeout=2,
    )
    reservations = UploadReservationDatabase(cleanup_database)
    info = {UPLOAD_RESERVATION_FACTORY: reservations.session_factory} if mode == "managed" else {}
    storage = LocalFileStorage(str(tmp_path))
    barrier = asyncio.Barrier(pool_size)
    created: list[AsyncEngine] = []
    disposed: list[AsyncEngine] = []
    active = 0
    peak = 0

    def watch(target: AsyncEngine) -> None:
        def checkout(*args: object) -> None:
            nonlocal active, peak
            active += 1
            peak = max(peak, active)

        def checkin(*args: object) -> None:
            nonlocal active
            active -= 1

        event.listen(target.sync_engine, "checkout", checkout)
        event.listen(target.sync_engine, "checkin", checkin)
        event.listen(target.sync_engine, "engine_disposed", lambda _: disposed.append(target))

    def fallback_engine(*args: object, **kwargs: object) -> AsyncEngine:
        target = create_async_engine(*args, **kwargs)
        created.append(target)
        watch(target)
        return target

    watch(reservations._engine)
    monkeypatch.setattr(db_module, "create_async_engine", fallback_engine)
    created.clear()

    async def upload_bound(bind: AsyncEngine | AsyncConnection, index: int) -> str:
        factory = async_sessionmaker(bind, expire_on_commit=False, info=info)
        async with factory() as session, session.begin():
            await session.execute(text("SELECT 1"))
            if index < pool_size:
                await barrier.wait()
            attachments = await MessageService(storage=storage)._store_attachments(
                session, conversation_id=conversation,
                message_id=message if index % 2 else None,
                files=[IncomingFile(file_name="pool", mime_type="text/plain", content=b"keep")],
            )
            return attachments[0].storage_key

    async def upload(index: int) -> str:
        if mode == "connection_fallback":
            async with engine.connect() as connection:
                return await upload_bound(connection, index)
        return await upload_bound(engine, index)

    try:
        async with asyncio.timeout(20):
            async with asyncio.TaskGroup() as group:
                tasks = [group.create_task(upload(index)) for index in range(uploads)]
        keys = [task.result() for task in tasks]
        assert len(set(keys)) == uploads
        assert 1 <= peak <= 2
        assert active == 0
        assert len(created) == (0 if mode == "managed" else 1)
        assert disposed == []
        async with cleanup_factory() as session:
            assert await session.scalar(select(func.count()).select_from(FileDeletion)) == 0
            count = await session.scalar(select(func.count()).select_from(MessageAttachment))
            assert count == uploads
        assert all((tmp_path / key).read_bytes() == b"keep" for key in keys)
    finally:
        await db_module.close_upload_reservation_fallback()
        await reservations.close()
        await engine.dispose()
    assert disposed.count(reservations._engine) == 1
    loop_id = id(asyncio.get_running_loop())
    assert not [key for key in db_module._FALLBACK_POOLS if key[0] == loop_id]
    if mode != "managed":
        assert len(created) == 1 and created[0] in disposed


@pytest.mark.anyio
@pytest.mark.parametrize("mode", ["managed", "fallback"])
@pytest.mark.parametrize("failure", ["exception", "cancel", "cancel_after_commit"])
async def test_reservation_failure_and_cancellation_release_only_owned_resources(
    cleanup_factory: async_sessionmaker[AsyncSession], cleanup_database: str,
    monkeypatch: pytest.MonkeyPatch, mode: str, failure: str,
) -> None:
    engine = create_async_engine(cleanup_database, pool_size=1, max_overflow=0, pool_timeout=1)
    reservations = UploadReservationDatabase(cleanup_database)
    info = {UPLOAD_RESERVATION_FACTORY: reservations.session_factory} if mode == "managed" else {}
    factory = async_sessionmaker(engine, expire_on_commit=False, info=info)
    original = FileCleanupRepository.enqueue
    entered = asyncio.Event()
    created: list[AsyncEngine] = []
    disposed: list[AsyncEngine] = []

    def fallback_engine(*args: object, **kwargs: object) -> AsyncEngine:
        target = create_async_engine(*args, **kwargs)
        created.append(target)
        event.listen(target.sync_engine, "engine_disposed", lambda _: disposed.append(target))
        return target

    async def fail_enqueue(*args: object, **kwargs: object) -> None:
        await original(*args, **kwargs)
        entered.set()
        if failure == "exception":
            raise RuntimeError("reservation failed")
        await asyncio.Event().wait()

    async def blocked_claim(*args: object, **kwargs: object) -> None:
        entered.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(db_module, "create_async_engine", fallback_engine)
    created.clear()
    if failure != "cancel_after_commit":
        monkeypatch.setattr(FileCleanupRepository, "enqueue", fail_enqueue)
    try:
        async with factory() as session, session.begin():
            await session.execute(text("SELECT 1"))
            if failure == "cancel_after_commit":
                monkeypatch.setattr(session, "scalar", blocked_claim)
            task = asyncio.create_task(reserve_upload_key(session))
            await asyncio.wait_for(entered.wait(), timeout=5)
            if failure != "exception":
                task.cancel()
            expected = RuntimeError if failure == "exception" else asyncio.CancelledError
            with pytest.raises(expected):
                await asyncio.wait_for(task, timeout=5)
            assert (await session.execute(text("SELECT 1"))).scalar_one() == 1
        assert len(created) == (1 if mode == "fallback" else 0)
        assert disposed == []
        loop_id = id(asyncio.get_running_loop())
        own = [key for key in db_module._FALLBACK_POOLS if key[0] == loop_id]
        assert (mode == "fallback") == bool(own)
        async with cleanup_factory() as session:
            count = await session.scalar(select(func.count()).select_from(FileDeletion))
            assert count == int(failure == "cancel_after_commit")
    finally:
        await db_module.close_upload_reservation_fallback()
        await reservations.close()
        await engine.dispose()
    if mode == "fallback":
        assert set(disposed) == set(created)
    loop_id = id(asyncio.get_running_loop())
    assert not [key for key in db_module._FALLBACK_POOLS if key[0] == loop_id]


@pytest.mark.anyio
async def test_database_client_injects_reuses_and_disposes_reservation_pool(
    cleanup_factory: async_sessionmaker[AsyncSession], cleanup_database: str,
) -> None:
    db = DatabaseClient(cleanup_database)
    reservations = db._upload_reservations
    disposed: list[str] = []
    event.listen(db._engine.sync_engine, "engine_disposed", lambda _: disposed.append("main"))
    event.listen(
        reservations._engine.sync_engine, "engine_disposed",
        lambda _: disposed.append("reservation"),
    )
    try:
        for _ in range(3):
            async with db.session_factory() as session:
                assert session.info[UPLOAD_RESERVATION_FACTORY] is reservations.session_factory
                await session.execute(text("SELECT 1"))
                key = await reserve_upload_key(session)
                await session.rollback()
                async with cleanup_factory() as observer:
                    assert await observer.get(FileDeletion, key) is not None
        assert not disposed
    finally:
        await db.close()
    assert disposed == ["reservation", "main"]


@pytest.mark.anyio
@pytest.mark.parametrize("failure", ["exception", "cancel"])
async def test_database_client_shutdown_finishes_both_pools(
    monkeypatch: pytest.MonkeyPatch, failure: str,
) -> None:
    entered = asyncio.Event()
    finish = asyncio.Event()
    order: list[str] = []

    async def dispose() -> None:
        entered.set()
        await finish.wait()
        order.append("reservation")
        if failure == "exception":
            raise RuntimeError("dispose failed")

    primary = SimpleNamespace(dispose=AsyncMock(side_effect=lambda: order.append("main")))
    secondary = SimpleNamespace(dispose=AsyncMock(side_effect=dispose))
    monkeypatch.setattr(
        db_module, "create_async_engine", MagicMock(side_effect=[primary, secondary]),
    )
    monkeypatch.setattr(db_module, "async_sessionmaker", MagicMock())
    db = DatabaseClient("postgresql+asyncpg://unused/test")
    task = asyncio.create_task(db.close())
    await asyncio.wait_for(entered.wait(), timeout=5)
    if failure == "cancel":
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finish.set()
    expected = RuntimeError if failure == "exception" else asyncio.CancelledError
    with pytest.raises(expected):
        await task
    assert order == ["reservation", "main"]


@pytest.mark.anyio
@pytest.mark.parametrize("failure", [RuntimeError, asyncio.CancelledError])
async def test_api_lifespan_closes_dependencies_on_failure(failure: type[BaseException]) -> None:
    from app.main import lifespan

    close = AsyncMock()
    app = SimpleNamespace(state=SimpleNamespace(deps=SimpleNamespace(close=close)))
    with pytest.raises(failure):
        async with lifespan(app):
            raise failure()
    close.assert_awaited_once()
