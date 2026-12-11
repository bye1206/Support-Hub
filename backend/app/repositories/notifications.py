import uuid
from datetime import datetime

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.notification import Notification, NotificationRecipientState


class NotificationRepository:
    async def _lock_state(
        self, session: AsyncSession, recipient_id: uuid.UUID,
    ) -> NotificationRecipientState:
        await session.execute(pg_insert(NotificationRecipientState).values(
            recipient_operator_id=recipient_id,
        ).on_conflict_do_nothing(index_elements=["recipient_operator_id"]))
        return (await session.scalars(
            select(NotificationRecipientState).where(
                NotificationRecipientState.recipient_operator_id == recipient_id,
            ).with_for_update().execution_options(populate_existing=True)
        )).one()

    async def lock_state(
        self, session: AsyncSession, recipient_id: uuid.UUID,
    ) -> NotificationRecipientState:
        return await self._lock_state(session, recipient_id)

    async def lock_states(
        self, session: AsyncSession, recipient_ids: list[uuid.UUID],
    ) -> dict[uuid.UUID, NotificationRecipientState]:
        return {
            recipient_id: await self._lock_state(session, recipient_id)
            for recipient_id in sorted(set(recipient_ids))
        }

    async def by_source(
        self, session: AsyncSession, recipient_id: uuid.UUID, source_key: str,
    ) -> Notification | None:
        return await session.scalar(select(Notification).where(
            Notification.recipient_operator_id == recipient_id,
            Notification.source_key == source_key,
        ))

    async def statuses(
        self, session: AsyncSession, recipient_id: uuid.UUID, ids: list[uuid.UUID],
    ) -> dict[uuid.UUID, tuple[datetime | None, datetime | None]]:
        if not ids:
            return {}
        rows = await session.execute(select(
            Notification.id, Notification.read_at, Notification.resolved_at,
        ).where(
            Notification.recipient_operator_id == recipient_id, Notification.id.in_(ids),
        ))
        return {row.id: (row.read_at, row.resolved_at) for row in rows}

    async def unread_count(self, session: AsyncSession, recipient_id: uuid.UUID) -> int:
        return int(await session.scalar(select(func.count()).select_from(Notification).where(
            Notification.recipient_operator_id == recipient_id, Notification.read_at.is_(None),
        )) or 0)

    async def page(
        self, session: AsyncSession, recipient_id: uuid.UUID, *, watermark: int,
        before: int | None, unread_only: bool, limit: int,
    ) -> list[Notification]:
        stmt = select(Notification).where(
            Notification.recipient_operator_id == recipient_id, Notification.seq <= watermark,
        )
        if before is not None:
            stmt = stmt.where(Notification.seq < before)
        if unread_only:
            stmt = stmt.where(Notification.read_at.is_(None))
        return list(await session.scalars(stmt.order_by(Notification.seq.desc()).limit(limit)))

    async def delete_for_recipient(
        self, session: AsyncSession, recipient_id: uuid.UUID, notification_id: uuid.UUID,
    ) -> tuple[uuid.UUID, datetime | None] | None:
        row = (await session.execute(delete(Notification).where(
            Notification.id == notification_id,
            Notification.recipient_operator_id == recipient_id,
        ).returning(Notification.id, Notification.read_at))).one_or_none()
        return None if row is None else (row.id, row.read_at)

    async def delete_read(
        self, session: AsyncSession, recipient_id: uuid.UUID,
    ) -> list[uuid.UUID]:
        return list(await session.scalars(delete(Notification).where(
            Notification.recipient_operator_id == recipient_id,
            Notification.read_at.is_not(None),
        ).returning(Notification.id)))
