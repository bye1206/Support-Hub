import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import Settings, get_settings
from app.infra.db import upload_reservation_factory
from app.infra.file_storage import FileStorageError, LocalFileStorage
from app.models import FileDeletion
from app.repositories.file_cleanup import FileCleanupRepository
from app.repositories.kb import KbRepository


async def reserve_upload_key(session: AsyncSession) -> str:
    key = uuid.uuid4().hex
    now = datetime.now(UTC)
    async with upload_reservation_factory(session) as factory:
        async with factory() as reservation, reservation.begin():
            await FileCleanupRepository().enqueue(
                reservation, key, reason="upload_rollback", now=now,
                due_at=now + timedelta(days=get_settings().file_cleanup_pending_grace_days),
            )
    claimed = await session.scalar(
        delete(FileDeletion).where(FileDeletion.storage_key == key)
        .returning(FileDeletion.storage_key)
    )
    if claimed != key:
        raise FileStorageError("Upload cleanup reservation was lost")
    return key


async def cleanup_local_attachments(
    session_factory: async_sessionmaker[AsyncSession], *,
    dry_run: bool = True,
    storage: LocalFileStorage | None = None,
    settings: Settings | None = None,
    now: datetime | None = None,
) -> dict[str, int]:
    settings = settings or get_settings()
    now = now or datetime.now(UTC)
    repository = FileCleanupRepository()
    if dry_run:
        async with session_factory() as session:
            return await repository.inventory(
                session, now=now, grace_days=settings.file_cleanup_pending_grace_days,
            )
    result = {
        "pending_removed": 0, "kb_purged": 0, "files_deleted": 0,
        "referenced": 0, "failed": 0, "busy": 0, "disabled": 0,
    }
    if not settings.file_cleanup_enabled:
        result["disabled"] = 1
        return result
    storage = storage or LocalFileStorage(settings.files_dir)
    await storage.require_directory()
    async with session_factory() as session, session.begin():
        result["pending_removed"] = await repository.collect_pending(
            session, now=now, grace_days=settings.file_cleanup_pending_grace_days,
            batch_size=settings.file_cleanup_batch_size,
        )
    async with session_factory() as session, session.begin():
        result["kb_purged"] = await KbRepository().purge_expired(
            session, now=now, batch_size=settings.file_cleanup_batch_size,
        )
    try:
        async with session_factory() as session, session.begin():
            await session.execute(text(
                "LOCK TABLE message_attachments, kb_attachments IN SHARE MODE NOWAIT"
            ))
            rows = await repository.due(
                session, now=now, batch_size=settings.file_cleanup_batch_size,
            )
            for tombstone in rows:
                if await repository.is_referenced(session, tombstone.storage_key):
                    tombstone.last_error = "referenced"
                    tombstone.next_attempt_at = now + timedelta(
                        seconds=settings.file_cleanup_retry_seconds
                    )
                    result["referenced"] += 1
                    continue
                tombstone.attempts += 1
                try:
                    await storage.delete(tombstone.storage_key)
                except (FileStorageError, OSError) as exc:
                    tombstone.last_error = type(exc).__name__
                    tombstone.next_attempt_at = now + timedelta(seconds=min(
                        86400,
                        settings.file_cleanup_retry_seconds * 2 ** min(tombstone.attempts - 1, 10),
                    ))
                    result["failed"] += 1
                else:
                    await session.delete(tombstone)
                    result["files_deleted"] += 1
    except DBAPIError as exc:
        if getattr(exc.orig, "sqlstate", None) != "55P03":
            raise
        result["busy"] = 1
    return result
