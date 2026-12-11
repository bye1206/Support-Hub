"""Push of dialog status snapshots to the orchestrator dashboard (tech doc
v1.1 §6, 2026-12-11). One FULL snapshot per dialog state change, delivered
by the worker through the transactional outbox: the event is registered in
the same transaction as the business change; the outbox mechanics provide
at-least-once delivery with growing retry pauses. Repeats are safe on their
side (upsert by ticket_id with an updated_at recency check).

Every emission bumps `Ticket.updated_at` (DB clock, not the app clock) so
the snapshot carries a strictly newer timestamp than the previous one for
the same dialog — including a rating added to an already closed dialog:
their recency check ("apply only if updated_at is newer") would otherwise
reject it, because the closure snapshot already carries completed_at.
"""

import hashlib
import json
import uuid

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Ticket
from app.repositories.stats_export import StatsExportRepository
from app.services.outbox import OutboxService

EVENT_TYPE = "stats.dialog_event"


async def emit_dialog_event(session: AsyncSession, ticket_id: uuid.UUID) -> None:
    """Register a full-snapshot event for the ticket in the caller's
    transaction. The snapshot content digest is the idempotency key: two
    emissions within one transaction with the same bumped timestamp
    dedupe, any visible change produces a new event."""
    status = await session.scalar(select(Ticket.status).where(Ticket.id == ticket_id))
    if status is None:
        return
    bumped = await session.scalar(
        update(Ticket)
        .where(Ticket.id == ticket_id)
        .values(updated_at=func.now())
        .returning(Ticket.updated_at)
    )
    item = await StatsExportRepository().snapshot_for_ticket(session, ticket_id)
    if item is None:
        return
    if bumped is not None:
        item["updated_at"] = bumped.isoformat()
    digest = hashlib.sha256(
        json.dumps(item, sort_keys=True, default=str).encode()
    ).hexdigest()[:16]
    await OutboxService().register(
        session,
        event_type=EVENT_TYPE,
        aggregate_type="ticket",
        aggregate_id=ticket_id,
        idempotency_key=f"stats:{ticket_id}:{digest}",
        payload={"ticket_id": str(ticket_id), "item": item},
    )
