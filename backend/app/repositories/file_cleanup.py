from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, exists, func, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import FileDeletion, KbArticle, KbAttachment, MessageAttachment


class FileCleanupRepository:
    async def enqueue(
        self, session: AsyncSession, storage_key: str, *, reason: str,
        now: datetime | None = None, due_at: datetime | None = None,
    ) -> None:
        now = now or datetime.now(UTC)
        await session.execute(
            insert(FileDeletion).values(
                storage_key=storage_key, reason=reason, created_at=now,
                next_attempt_at=due_at or now, attempts=0,
            ).on_conflict_do_nothing(index_elements=[FileDeletion.storage_key])
        )

    async def is_referenced(self, session: AsyncSession, storage_key: str) -> bool:
        return bool(await session.scalar(select(or_(
            exists().where(MessageAttachment.storage_key == storage_key),
            exists().where(KbAttachment.storage_key == storage_key),
        ))))

    async def collect_pending(
        self, session: AsyncSession, *, now: datetime, grace_days: int, batch_size: int,
    ) -> int:
        if grace_days < 7 or not 1 <= batch_size <= 1000:
            raise ValueError("Cleanup requires grace >= 7 days and batch size 1..1000")
        rows = list(await session.scalars(
            select(MessageAttachment)
            .where(
                MessageAttachment.message_id.is_(None),
                MessageAttachment.created_at <= now - timedelta(days=grace_days),
            )
            .order_by(MessageAttachment.id)
            .limit(batch_size)
            .with_for_update(skip_locked=True)
            .execution_options(populate_existing=True)
        ))
        for attachment in rows:
            await self.enqueue(session, attachment.storage_key, reason="pending_upload", now=now)
        if rows:
            await session.execute(delete(MessageAttachment).where(
                MessageAttachment.id.in_([attachment.id for attachment in rows]),
                MessageAttachment.message_id.is_(None),
            ))
        return len(rows)

    async def due(
        self, session: AsyncSession, *, now: datetime, batch_size: int,
    ) -> list[FileDeletion]:
        return list(await session.scalars(
            select(FileDeletion)
            .where(FileDeletion.next_attempt_at <= now)
            .order_by(FileDeletion.next_attempt_at, FileDeletion.storage_key)
            .limit(batch_size)
            .with_for_update(skip_locked=True)
        ))

    async def inventory(
        self, session: AsyncSession, *, now: datetime, grace_days: int,
    ) -> dict[str, int]:
        from app.repositories.kb import KB_ARCHIVE_DAYS

        return {
            "pending_eligible": int(await session.scalar(
                select(func.count()).select_from(MessageAttachment).where(
                    MessageAttachment.message_id.is_(None),
                    MessageAttachment.created_at <= now - timedelta(days=grace_days),
                )
            ) or 0),
            "kb_expired": int(await session.scalar(
                select(func.count()).select_from(KbArticle).where(
                    KbArticle.deleted_at < now - timedelta(days=KB_ARCHIVE_DAYS),
                )
            ) or 0),
            "tombstones": int(await session.scalar(
                select(func.count()).select_from(FileDeletion)
            ) or 0),
            "tombstones_due": int(await session.scalar(
                select(func.count()).select_from(FileDeletion).where(
                    FileDeletion.next_attempt_at <= now,
                )
            ) or 0),
            "tombstones_referenced": int(await session.scalar(
                select(func.count()).select_from(FileDeletion).where(or_(
                    exists().where(MessageAttachment.storage_key == FileDeletion.storage_key),
                    exists().where(KbAttachment.storage_key == FileDeletion.storage_key),
                ))
            ) or 0),
        }
