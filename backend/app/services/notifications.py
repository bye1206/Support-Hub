import re
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any, cast

from sqlalchemy import CursorResult, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.errors import ApiError
from app.models import Operator
from app.models.notification import NOTIFICATION_KINDS, Notification
from app.repositories.notifications import NotificationRepository
from app.repositories.outbox import OutboxRepository
from app.services.history_read import HistoryCursor

MAX_SEQ = 2**63 - 1
_COLLECT = "notification_emit_collect"
ASSIGNMENT_ALERT_KINDS = {"ticket.assigned", "ticket.transferred", "assignment.fulfilled"}
NAME_FIELDS = {"actor_name", "specialist_name", "previous_operator_name", "target_operator_name"}
ENUM_FIELDS = {
    "reason": {"replaced", "completed", "unassigned"},
    "delivery_state": {"rejected", "unknown", "local_error"},
}


async def emit_operator_alert(
    session: AsyncSession, *, operator_id: uuid.UUID, alert_id: str, kind: str,
    ticket_id: uuid.UUID, conversation_id: uuid.UUID,
) -> None:
    if kind not in ASSIGNMENT_ALERT_KINDS | {"message.received"}:
        raise ValueError("Invalid operator alert kind")
    await OutboxRepository().register(
        session, event_type="operator.alert", aggregate_type="operator",
        aggregate_id=operator_id, idempotency_key=f"operator.alert:{alert_id}",
        payload={
            "operator_id": str(operator_id), "alert_id": alert_id, "kind": kind,
            "ticket_id": str(ticket_id), "conversation_id": str(conversation_id),
        },
    )


def safe_data(data: dict | None) -> dict[str, str]:
    result = {}
    for key, value in (data or {}).items():
        if not isinstance(value, str):
            continue
        if key in NAME_FIELDS:
            result[key] = " ".join(value.split())[:200]
        elif key in ENUM_FIELDS and value in ENUM_FIELDS[key]:
            result[key] = value
    return result


def decimal_seq(value: str) -> int:
    if not re.fullmatch(r"0|[1-9][0-9]{0,18}", value) or int(value) > MAX_SEQ:
        raise ApiError(code="VALIDATION_ERROR", message="Invalid watermark", status_code=422)
    return int(value)


def notification_view(row: Notification) -> dict[str, Any]:
    return {
        "id": str(row.id), "seq": str(row.seq), "kind": row.kind,
        "ticket_id": str(row.ticket_id), "user_id": str(row.user_id),
        "conversation_id": str(row.conversation_id),
        "actor_id": str(row.actor_id) if row.actor_id else None, "data": row.data,
        "created_at": row.created_at.isoformat(),
        "read_at": row.read_at.isoformat() if row.read_at else None,
        "resolved_at": row.resolved_at.isoformat() if row.resolved_at else None,
    }


class NotificationService:
    def __init__(self) -> None:
        self.repo = NotificationRepository()

    async def _active_ids(
        self, session: AsyncSession, recipient_ids: list[uuid.UUID],
    ) -> set[uuid.UUID]:
        ordered = sorted(set(recipient_ids))
        if not ordered:
            return set()
        return set(await session.scalars(select(Operator.id).where(
            Operator.id.in_(ordered), Operator.is_active.is_(True),
        )))

    async def _active(self, session: AsyncSession, recipient_id: uuid.UUID) -> bool:
        return recipient_id in await self._active_ids(session, [recipient_id])

    async def _require_active(self, session: AsyncSession, recipient_id: uuid.UUID) -> None:
        if not await self._active(session, recipient_id):
            raise ApiError(
                code="OPERATOR_DEACTIVATED", message="Active operator required", status_code=403,
            )

    async def _changed(
        self, session: AsyncSession, recipient_id: uuid.UUID, key: str,
    ) -> None:
        await OutboxRepository().register(
            session, event_type="notifications.changed", aggregate_type="operator",
            aggregate_id=recipient_id, idempotency_key=f"notifications:{key}",
            payload={"operator_id": str(recipient_id)},
        )

    async def emit(
        self, session: AsyncSession, *, recipient_id: uuid.UUID, source_key: str, kind: str,
        ticket_id: uuid.UUID, user_id: uuid.UUID, conversation_id: uuid.UUID,
        actor_id: uuid.UUID | None = None, data: dict | None = None,
    ) -> Notification | None:
        item = dict(
            recipient_id=recipient_id, source_key=source_key, kind=kind, ticket_id=ticket_id,
            user_id=user_id, conversation_id=conversation_id, actor_id=actor_id, data=data,
        )
        bucket = session.info.get(_COLLECT)
        if isinstance(bucket, list):
            bucket.append(item)
            return None
        return (await self._emit_many(session, [item]))[0]

    async def emit_all(
        self, session: AsyncSession, calls: Callable[[], Awaitable[None]],
    ) -> None:
        bucket: list[dict[str, Any]] = []
        session.info[_COLLECT] = bucket
        try:
            await calls()
        finally:
            session.info.pop(_COLLECT, None)
        await self._emit_many(session, bucket)

    async def _emit_many(
        self, session: AsyncSession, items: list[dict[str, Any]],
    ) -> list[Notification | None]:
        if not items:
            return []
        active = await self._active_ids(session, [item["recipient_id"] for item in items])
        if not active:
            return [None for _ in items]
        states = await self.repo.lock_states(session, list(active))
        active = await self._active_ids(session, list(states))
        if not active:
            return [None for _ in items]
        for item in items:
            if item["recipient_id"] not in active:
                continue
            source_key = item["source_key"]
            if item["kind"] not in NOTIFICATION_KINDS:
                raise ValueError("Invalid notification kind")
            if not source_key or len(source_key) > 255:
                raise ValueError("Invalid notification source key")
        seen: set[tuple[uuid.UUID, str]] = set()
        created: list[tuple[int, Notification]] = []
        results: list[Notification | None] = [None] * len(items)
        for index, item in enumerate(items):
            recipient_id = item["recipient_id"]
            source_key = item["source_key"]
            identity = (recipient_id, source_key)
            if recipient_id not in active or identity in seen:
                continue
            seen.add(identity)
            if await self.repo.by_source(session, recipient_id, source_key) is not None:
                continue
            state = states[recipient_id]
            state.last_seq += 1
            row = Notification(
                recipient_operator_id=recipient_id, seq=state.last_seq, source_key=source_key,
                kind=item["kind"], ticket_id=item["ticket_id"], user_id=item["user_id"],
                conversation_id=item["conversation_id"], actor_id=item.get("actor_id"),
                data=safe_data(item.get("data")),
            )
            session.add(row)
            created.append((index, row))
        if created:
            await session.flush()
            for index, row in created:
                await self._changed(session, row.recipient_operator_id, f"created:{row.id}")
                if row.kind in ASSIGNMENT_ALERT_KINDS:
                    await emit_operator_alert(
                        session, operator_id=row.recipient_operator_id,
                        alert_id=f"notification:{row.id}", kind=row.kind,
                        ticket_id=row.ticket_id, conversation_id=row.conversation_id,
                    )
                results[index] = row
        return results

    async def resolve(
        self, session: AsyncSession, *, recipient_id: uuid.UUID, source_key: str,
    ) -> bool:
        if not await self._active(session, recipient_id):
            return False
        await self.repo.lock_state(session, recipient_id)
        if not await self._active(session, recipient_id):
            return False
        row_id = await session.scalar(update(Notification).where(
            Notification.recipient_operator_id == recipient_id,
            Notification.source_key == source_key, Notification.resolved_at.is_(None),
        ).values(resolved_at=datetime.now(UTC)).returning(Notification.id))
        if row_id is None:
            return False
        await self._changed(session, recipient_id, f"resolved:{row_id}")
        return True

    async def page(
        self, session: AsyncSession, operator: Operator, *, unread_only: bool = False,
        limit: int = 50, cursor: str | None = None,
    ) -> dict[str, Any]:
        await self._require_active(session, operator.id)
        codec = HistoryCursor("personal-notifications", operator, {"unread_only": unread_only})
        position = codec.decode(cursor) if cursor is not None else None
        state = await self.repo.lock_state(session, operator.id)
        await self._require_active(session, operator.id)
        watermark, before = state.last_seq, None
        if position is not None:
            try:
                watermark_text, before_text = position
                watermark, before = decimal_seq(watermark_text), decimal_seq(before_text)
                if not 0 < before <= watermark <= state.last_seq:
                    raise ValueError
            except (ValueError, ApiError):
                raise codec.invalid() from None
        rows = await self.repo.page(
            session, operator.id, watermark=watermark, before=before,
            unread_only=unread_only, limit=limit + 1,
        )
        has_more = len(rows) > limit
        rows = rows[:limit]
        return {
            "items": [notification_view(row) for row in rows], "has_more": has_more,
            "next_cursor": codec.encode([str(watermark), str(rows[-1].seq)]) if has_more else None,
            "unread_count": await self.repo.unread_count(session, operator.id),
            "watermark": str(watermark),
        }

    async def status(
        self, session: AsyncSession, *, recipient_id: uuid.UUID, ids: list[uuid.UUID],
    ) -> dict[str, Any]:
        if len(ids) > 200:
            raise ApiError(code="VALIDATION_ERROR", message="Too many IDs", status_code=422)
        await self._require_active(session, recipient_id)
        state = await self.repo.lock_state(session, recipient_id)
        await self._require_active(session, recipient_id)
        ids = list(dict.fromkeys(ids))
        statuses = await self.repo.statuses(session, recipient_id, ids)
        items = []
        for notification_id in ids:
            if notification_id not in statuses:
                continue
            read_at, resolved_at = statuses[notification_id]
            items.append({
                "id": str(notification_id),
                "read_at": read_at.isoformat() if read_at else None,
                "resolved_at": resolved_at.isoformat() if resolved_at else None,
            })
        return {
            "items": items, "unread_count": await self.repo.unread_count(session, recipient_id),
            "watermark": str(state.last_seq),
        }

    async def unread_count(
        self, session: AsyncSession, recipient_id: uuid.UUID,
    ) -> dict[str, Any]:
        await self._require_active(session, recipient_id)
        state = await self.repo.lock_state(session, recipient_id)
        await self._require_active(session, recipient_id)
        return {"unread_count": await self.repo.unread_count(session, recipient_id),
                "watermark": str(state.last_seq)}

    async def read(
        self, session: AsyncSession, *, recipient_id: uuid.UUID, notification_id: uuid.UUID,
    ) -> dict[str, Any]:
        await self._require_active(session, recipient_id)
        state = await self.repo.lock_state(session, recipient_id)
        await self._require_active(session, recipient_id)
        row = await session.scalar(select(Notification).where(
            Notification.id == notification_id, Notification.recipient_operator_id == recipient_id,
        ))
        if row is None:
            raise ApiError(code="NOT_FOUND", message="Notification not found", status_code=404)
        if row.read_at is None:
            row.read_at = datetime.now(UTC)
            await session.flush()
            await self._changed(session, recipient_id, f"read:{row.id}")
        return {"id": str(row.id), "read_at": row.read_at.isoformat(),
                "unread_count": await self.repo.unread_count(session, recipient_id),
                "watermark": str(state.last_seq)}

    async def read_all(
        self, session: AsyncSession, *, recipient_id: uuid.UUID, through: str,
    ) -> dict[str, Any]:
        seq = decimal_seq(through)
        await self._require_active(session, recipient_id)
        state = await self.repo.lock_state(session, recipient_id)
        await self._require_active(session, recipient_id)
        if seq > state.last_seq:
            raise ApiError(code="VALIDATION_ERROR", message="Future watermark", status_code=422)
        result = await session.execute(update(Notification).where(
            Notification.recipient_operator_id == recipient_id,
            Notification.seq <= seq, Notification.read_at.is_(None),
        ).values(read_at=datetime.now(UTC)))
        updated = cast(CursorResult[Any], result).rowcount
        if updated:
            await self._changed(session, recipient_id, f"read-all:{recipient_id}:{seq}")
        return {"through": str(seq), "updated": updated,
                "unread_count": await self.repo.unread_count(session, recipient_id),
                "watermark": str(state.last_seq)}

    async def delete(
        self, session: AsyncSession, *, recipient_id: uuid.UUID, notification_id: uuid.UUID,
    ) -> dict[str, Any]:
        await self._require_active(session, recipient_id)
        state = await self.repo.lock_state(session, recipient_id)
        await self._require_active(session, recipient_id)
        row = await self.repo.delete_for_recipient(session, recipient_id, notification_id)
        if row is None:
            raise ApiError(code="NOT_FOUND", message="Notification not found", status_code=404)
        row_id, read_at = row
        await self._changed(session, recipient_id, f"deleted:{row_id}")
        return {"id": str(row_id), "deleted": True, "was_unread": read_at is None,
                "unread_count": await self.repo.unread_count(session, recipient_id),
                "watermark": str(state.last_seq)}

    async def clear_read(
        self, session: AsyncSession, *, recipient_id: uuid.UUID,
    ) -> dict[str, Any]:
        await self._require_active(session, recipient_id)
        state = await self.repo.lock_state(session, recipient_id)
        await self._require_active(session, recipient_id)
        deleted = await self.repo.delete_read(session, recipient_id)
        if deleted:
            await self._changed(session, recipient_id, f"cleared:{uuid.uuid4()}")
        return {"deleted": len(deleted),
                "unread_count": await self.repo.unread_count(session, recipient_id),
                "watermark": str(state.last_seq)}


emit = NotificationService().emit
resolve = NotificationService().resolve
