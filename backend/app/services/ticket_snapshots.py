import uuid
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.state_machines import TicketTrigger
from app.models import (
    Operator,
    Ticket,
    TicketCategory,
    TicketCompletionSnapshot,
    TicketStatusHistory,
)


async def operator_snapshot(
    session: AsyncSession, operator_id: uuid.UUID | None, *, include_label: bool = False,
) -> dict[str, Any] | None:
    if operator_id is None:
        return None
    row = (await session.execute(
        select(Operator.id, Operator.display_name, Operator.email).where(Operator.id == operator_id)
    )).one_or_none()
    if row is None:
        return None
    snapshot = {"id": str(row.id), "name": row.display_name, "email": row.email}
    if include_label:
        snapshot["label"] = row.display_name or row.email.split("@")[0]
    return snapshot


class TicketSnapshotService:
    async def validate_category(
        self, session: AsyncSession, category_id: uuid.UUID | None,
    ) -> None:
        if category_id is None:
            return
        found = await session.scalar(
            select(TicketCategory.id).where(
                TicketCategory.id == category_id, TicketCategory.is_active.is_(True),
            ).with_for_update(read=True)
        )
        if found is None:
            raise ValueError(f"Category {category_id} not found or inactive")

    async def capture(
        self, session: AsyncSession, *, ticket: Ticket, event: TicketStatusHistory,
        trigger: TicketTrigger,
    ) -> TicketCompletionSnapshot:
        reasons = {
            TicketTrigger.OPERATOR_RESOLVED: "operator_resolved",
            TicketTrigger.OPERATOR_CLOSED: "operator_closed",
            TicketTrigger.AI_RESOLVED: "ai_resolved",
            TicketTrigger.AI_AUTO_RESOLVED: "ai_auto_resolved",
            TicketTrigger.SESSION_TIMEOUT: "session_timeout",
        }
        path: list[dict[str, str]] = []
        if ticket.category_id is not None:
            tree = select(
                TicketCategory.id, TicketCategory.parent_id, TicketCategory.name,
            ).where(TicketCategory.id == ticket.category_id).cte(recursive=True)
            tree = tree.union(select(
                TicketCategory.id, TicketCategory.parent_id, TicketCategory.name,
            ).join(tree, TicketCategory.id == tree.c.parent_id))
            rows = (await session.execute(select(tree))).all()
            by_id = {row.id: row for row in rows}
            current = ticket.category_id
            visited: set[uuid.UUID] = set()
            while current is not None:
                if current in visited or current not in by_id:
                    raise ValueError("Invalid category ancestry")
                visited.add(current)
                row = by_id[current]
                path.append({"category_id": str(row.id), "name": row.name})
                current = row.parent_id
            path.reverse()
        snapshot = TicketCompletionSnapshot(
            event_id=event.id, ticket_id=ticket.id, status=event.to_status,
            completed_at=event.changed_at, reason=reasons[trigger], category_path=path,
            assignee_snapshot=await operator_snapshot(session, ticket.assignee_id),
        )
        session.add(snapshot)
        await session.flush()
        return snapshot

    async def resolution_category_matches(
        self, session: AsyncSession, ticket_id: uuid.UUID, category_id: uuid.UUID | None,
    ) -> bool:
        snapshot = await session.scalar(select(TicketCompletionSnapshot).where(
            TicketCompletionSnapshot.ticket_id == ticket_id,
            TicketCompletionSnapshot.reason == "operator_resolved",
        ).order_by(TicketCompletionSnapshot.completed_at.desc()).limit(1))
        if snapshot is None:
            return False
        leaf = snapshot.category_path[-1]["category_id"] if snapshot.category_path else None
        return leaf == (str(category_id) if category_id is not None else None)
