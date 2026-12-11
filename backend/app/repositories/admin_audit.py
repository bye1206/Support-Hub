import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import literal, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import Select

from app.models import AuditActorType, AuditLog


@dataclass(frozen=True)
class AuditFilters:
    created_from: datetime | None = None
    created_to: datetime | None = None
    action: str | None = None
    actor_type: AuditActorType | None = None
    entity_type: str | None = None
    entity_id: uuid.UUID | None = None


def audit_query(filters: AuditFilters) -> Select:
    stmt = select(
        AuditLog.id.label("audit_id"), AuditLog.actor_type, AuditLog.action,
        AuditLog.entity_type, AuditLog.entity_id, AuditLog.created_at,
    )
    for column, value in (
        (AuditLog.action, filters.action), (AuditLog.actor_type, filters.actor_type),
        (AuditLog.entity_type, filters.entity_type), (AuditLog.entity_id, filters.entity_id),
    ):
        if value is not None:
            stmt = stmt.where(column == value)
    if filters.created_from is not None:
        stmt = stmt.where(AuditLog.created_at >= filters.created_from)
    if filters.created_to is not None:
        stmt = stmt.where(AuditLog.created_at < filters.created_to)
    return stmt


class AdminAuditRepository:
    async def page(
        self, session: AsyncSession, filters: AuditFilters, *, limit: int,
        before: tuple[datetime, uuid.UUID] | None = None,
    ) -> list[dict[str, Any]]:
        stmt = audit_query(filters)
        if before is not None:
            stmt = stmt.where(
                tuple_(AuditLog.created_at, AuditLog.id)
                < tuple_(literal(before[0]), literal(before[1]))
            )
        rows = await session.execute(stmt.order_by(
            AuditLog.created_at.desc(), AuditLog.id.desc(),
        ).limit(limit))
        return [dict(row) for row in rows.mappings()]
