"""Knowledge base article storage (owner request, 2026-11-23, plan 8).

Owner (2026-11-25): deletes are SOFT — deleted articles live in the
archive for KB_ARCHIVE_DAYS (the worker purges them), and every
operator can add/edit articles.
"""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import case, delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.errors import ApiError
from app.models import (
    KbArticle,
    KbArticleLink,
    KbArticleLock,
    KbArticleVersion,
    KbAttachment,
    KbFolder,
    Operator,
)
from app.repositories.file_cleanup import FileCleanupRepository

KB_ARCHIVE_DAYS = 14
KB_VERSION_LIMIT = 3
KB_LOCK_TTL = timedelta(minutes=10)


class KbRepository:
    async def list_all(self, session: AsyncSession) -> list[KbArticle]:
        """Active reference: NOT deleted (archive is a separate listing)."""
        stmt = (
            select(KbArticle)
            .where(KbArticle.deleted_at.is_(None))
            .order_by(KbArticle.title)
        )
        return list((await session.scalars(stmt)).all())

    async def list_active(self, session: AsyncSession) -> list[KbArticle]:
        stmt = (
            select(KbArticle)
            .where(
                KbArticle.is_active.is_(True),
                KbArticle.deleted_at.is_(None),
            )
            .order_by(KbArticle.title)
        )
        return list((await session.scalars(stmt)).all())

    async def list_archive(self, session: AsyncSession) -> list[KbArticle]:
        stmt = (
            select(KbArticle)
            .where(KbArticle.deleted_at.is_not(None))
            .order_by(KbArticle.deleted_at.desc())
        )
        return list((await session.scalars(stmt)).all())

    async def get(self, session: AsyncSession, article_id: uuid.UUID) -> KbArticle | None:
        return await session.get(KbArticle, article_id)

    async def list_folders(self, session: AsyncSession) -> list[KbFolder]:
        stmt = select(KbFolder).order_by(KbFolder.name)
        return list((await session.scalars(stmt)).all())

    async def require_folder(self, session: AsyncSession, folder_id: uuid.UUID) -> KbFolder:
        folder = await session.get(KbFolder, folder_id)
        if folder is None:
            raise ApiError("KB_NOT_FOUND", "Folder was not found", status_code=404)
        return folder

    async def validate_parent(
        self, session: AsyncSession, parent_id: uuid.UUID | None,
        *, folder_id: uuid.UUID | None = None,
    ) -> None:
        visited = {folder_id} if folder_id is not None else set()
        while parent_id is not None:
            if parent_id in visited:
                raise ApiError("KB_FOLDER_CYCLE", "Folder hierarchy cannot contain cycles",
                               status_code=409)
            visited.add(parent_id)
            parent = await self.require_folder(session, parent_id)
            parent_id = parent.parent_id

    async def create_folder(
        self, session: AsyncSession, *, name: str, parent_id: uuid.UUID | None
    ) -> KbFolder:
        await self.validate_parent(session, parent_id)
        now = datetime.now(UTC)
        folder = KbFolder(
            name=name, parent_id=parent_id, created_at=now, updated_at=now
        )
        session.add(folder)
        await session.flush()
        return folder

    async def update_folder(
        self, session: AsyncSession, folder: KbFolder, *, name: str,
        parent_id: uuid.UUID | None,
    ) -> None:
        await self.validate_parent(session, parent_id, folder_id=folder.id)
        folder.name = name
        folder.parent_id = parent_id
        folder.updated_at = datetime.now(UTC)
        await session.flush()

    async def delete_folder(self, session: AsyncSession, folder: KbFolder) -> None:
        children = await session.scalars(
            select(KbFolder).where(KbFolder.parent_id == folder.id)
        )
        for child in children:
            child.parent_id = folder.parent_id
            child.updated_at = datetime.now(UTC)
        articles = await session.scalars(
            select(KbArticle).where(KbArticle.folder_id == folder.id)
        )
        for article in articles:
            article.folder_id = folder.parent_id
            article.updated_at = datetime.now(UTC)
        await session.flush()
        await session.delete(folder)

    async def create(
        self, session: AsyncSession, *, title: str, body: str, author: Operator,
        folder_id: uuid.UUID | None = None,
    ) -> KbArticle:
        if folder_id is not None:
            await self.require_folder(session, folder_id)
        article = KbArticle(
            title=title.strip(), body=body.strip(), created_by=author.id, folder_id=folder_id
        )
        session.add(article)
        await session.flush()
        return article

    async def soft_delete(
        self, session: AsyncSession, article: KbArticle, actor: Operator
    ) -> None:
        article.deleted_at = datetime.now(UTC)
        article.deleted_by = actor.id
        article.updated_at = datetime.now(UTC)
        await session.flush()

    async def restore(self, session: AsyncSession, article: KbArticle) -> None:
        article.deleted_at = None
        article.deleted_by = None
        article.updated_at = datetime.now(UTC)
        await session.flush()

    async def push_version(
        self, session: AsyncSession, article: KbArticle, *, now: datetime | None = None,
    ) -> KbArticleVersion:
        version = KbArticleVersion(
            article_id=article.id, title=article.title, body=article.body,
            folder_id=article.folder_id, author_id=article.updated_by or article.created_by,
            created_at=now or datetime.now(UTC),
        )
        session.add(version)
        await session.flush()
        stale = list(await session.scalars(
            select(KbArticleVersion.id)
            .where(KbArticleVersion.article_id == article.id)
            .order_by(KbArticleVersion.created_at.desc(), KbArticleVersion.id.desc())
            .offset(KB_VERSION_LIMIT)
        ))
        if stale:
            await session.execute(
                delete(KbArticleVersion).where(KbArticleVersion.id.in_(stale))
            )
        return version

    async def list_versions(
        self, session: AsyncSession, article_id: uuid.UUID,
    ) -> list[KbArticleVersion]:
        return list(await session.scalars(
            select(KbArticleVersion)
            .where(KbArticleVersion.article_id == article_id)
            .order_by(KbArticleVersion.created_at.desc(), KbArticleVersion.id.desc())
            .limit(KB_VERSION_LIMIT)
        ))

    async def get_version(
        self, session: AsyncSession, article_id: uuid.UUID, version_id: uuid.UUID,
    ) -> KbArticleVersion:
        version = await session.get(KbArticleVersion, version_id)
        if version is None or version.article_id != article_id:
            raise ApiError("KB_VERSION_NOT_FOUND", "Версия не найдена", status_code=404)
        return version

    async def active_locks(
        self, session: AsyncSession, article_ids: set[uuid.UUID], *,
        now: datetime | None = None,
    ) -> dict[uuid.UUID, KbArticleLock]:
        if not article_ids:
            return {}
        now = now or datetime.now(UTC)
        rows = await session.scalars(
            select(KbArticleLock).where(
                KbArticleLock.article_id.in_(article_ids),
                KbArticleLock.expires_at > now,
            )
        )
        return {row.article_id: row for row in rows}

    async def acquire_lock(
        self, session: AsyncSession, article_id: uuid.UUID, operator_id: uuid.UUID,
        *, now: datetime | None = None,
    ) -> tuple[KbArticleLock | None, bool]:
        now = now or datetime.now(UTC)
        insert = pg_insert(KbArticleLock).values(
            article_id=article_id, operator_id=operator_id,
            acquired_at=now, expires_at=now + KB_LOCK_TTL,
        )
        renewing = (KbArticleLock.operator_id == operator_id) & (KbArticleLock.expires_at > now)
        stmt = insert.on_conflict_do_update(
            index_elements=[KbArticleLock.article_id],
            set_={
                "operator_id": insert.excluded.operator_id,
                "acquired_at": case(
                    (renewing, KbArticleLock.acquired_at), else_=insert.excluded.acquired_at
                ),
                "expires_at": insert.excluded.expires_at,
            },
            where=(KbArticleLock.operator_id == operator_id) | (KbArticleLock.expires_at <= now),
        ).returning(KbArticleLock)
        lock = (
            await session.execute(stmt, execution_options={"populate_existing": True})
        ).scalar_one_or_none()
        return lock, lock is not None and lock.acquired_at == now

    async def release_lock(
        self, session: AsyncSession, article_id: uuid.UUID, operator_id: uuid.UUID,
    ) -> bool:
        result = await session.execute(
            delete(KbArticleLock)
            .where(
                KbArticleLock.article_id == article_id,
                KbArticleLock.operator_id == operator_id,
            )
            .returning(KbArticleLock.expires_at)
        )
        expires = result.scalar_one_or_none()
        return expires is not None and expires > datetime.now(UTC)

    async def drop_lock(self, session: AsyncSession, article_id: uuid.UUID) -> None:
        await session.execute(
            delete(KbArticleLock).where(KbArticleLock.article_id == article_id)
        )

    async def links_from(
        self, session: AsyncSession, article_ids: set[uuid.UUID],
    ) -> dict[uuid.UUID, list[uuid.UUID]]:
        if not article_ids:
            return {}
        rows = await session.execute(
            select(KbArticleLink.source_id, KbArticleLink.target_id)
            .join(KbArticle, KbArticle.id == KbArticleLink.target_id)
            .where(
                KbArticleLink.source_id.in_(article_ids),
                KbArticle.deleted_at.is_(None),
            )
            .order_by(KbArticleLink.created_at, KbArticleLink.id)
        )
        grouped: dict[uuid.UUID, list[uuid.UUID]] = {}
        for source_id, target_id in rows:
            grouped.setdefault(source_id, []).append(target_id)
        return grouped

    async def add_link(
        self, session: AsyncSession, source: KbArticle, target: KbArticle, actor: Operator,
    ) -> bool:
        if source.id == target.id:
            raise ApiError(
                "KB_LINK_SELF", "Нельзя связать заметку саму с собой", status_code=422
            )
        result = await session.execute(
            pg_insert(KbArticleLink)
            .values(
                id=uuid.uuid4(), source_id=source.id, target_id=target.id,
                created_by=actor.id, created_at=datetime.now(UTC),
            )
            .on_conflict_do_nothing(constraint="uq_kb_article_links_pair")
            .returning(KbArticleLink.id)
        )
        return result.scalar_one_or_none() is not None

    async def remove_link(
        self, session: AsyncSession, source_id: uuid.UUID, target_id: uuid.UUID,
    ) -> bool:
        result = await session.execute(
            delete(KbArticleLink)
            .where(KbArticleLink.source_id == source_id, KbArticleLink.target_id == target_id)
            .returning(KbArticleLink.id)
        )
        return result.scalar_one_or_none() is not None

    async def delete_attachment(
        self, session: AsyncSession, attachment_id: uuid.UUID,
    ) -> None:
        attachment = await session.scalar(
            select(KbAttachment).where(KbAttachment.id == attachment_id)
            .with_for_update().execution_options(populate_existing=True)
        )
        if attachment is None:
            raise ApiError("NOT_FOUND", "Attachment not found", status_code=404)
        await FileCleanupRepository().enqueue(
            session, attachment.storage_key, reason="kb_attachment_deleted",
        )
        await session.delete(attachment)

    async def purge_expired(
        self, session: AsyncSession, *, now: datetime | None = None,
        batch_size: int | None = None,
    ) -> int:
        now = now or datetime.now(UTC)
        batch_size = (
            get_settings().file_cleanup_batch_size if batch_size is None else batch_size
        )
        if not 1 <= batch_size <= 1000:
            raise ValueError("Cleanup batch size must be 1..1000")
        cutoff = now - timedelta(days=KB_ARCHIVE_DAYS)
        ids = list(await session.scalars(
            select(KbArticle.id).where(KbArticle.deleted_at < cutoff)
            .order_by(KbArticle.id).limit(batch_size).with_for_update(skip_locked=True)
        ))
        if not ids:
            return 0
        keys = await session.scalars(
            select(KbAttachment.storage_key).where(KbAttachment.article_id.in_(ids))
            .order_by(KbAttachment.storage_key).distinct()
        )
        cleanup = FileCleanupRepository()
        for key in keys:
            await cleanup.enqueue(session, key, reason="kb_archive_expired", now=now)
        await session.execute(delete(KbArticle).where(KbArticle.id.in_(ids)))
        return len(ids)
