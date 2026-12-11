"""Read-only stats export for the orchestrator dashboard (tech doc v1.0,
2026-12-11). Classification of dialog outcomes by the closure snapshot
reason: `ai_resolved` -> explicit (button "Да" / "помогло" / short
confirmation), `ai_auto_resolved` -> the 15+10 auto-close (the only
AI_AUTO_RESOLVED caller), `operator_*` -> handoff accepted, everything
else -> other. Open tickets: assignee/PENDING_USER -> handoff accepted,
OPEN without assignee -> handoff requested, still in the AI stage ->
unfinished.
"""

import base64
import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import func, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import true
from sqlalchemy.sql.elements import ColumnElement

from app.models import (
    Conversation,
    Operator,
    Ticket,
    TicketCompletionSnapshot,
    TicketRating,
    TicketStatus,
    User,
)

MAX_LIMIT = 1000
DEFAULT_LIMIT = 500

# A row of the selection: ticket, conversation, user, snapshot columns
# (completed_at, reason), operator, rating, sort timestamp.
Row = tuple[Any, ...]


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _classify(ticket: Ticket, snap_reason: str | None) -> str:
    if snap_reason is not None:
        if snap_reason == "ai_resolved":
            return "resolved_bot_explicit"
        if snap_reason == "ai_auto_resolved":
            return "resolved_bot_auto"
        if snap_reason in ("operator_resolved", "operator_closed"):
            return "handoff_accepted"
        return "other"
    if ticket.assignee_id is not None or ticket.status == TicketStatus.PENDING_USER:
        return "handoff_accepted"
    if ticket.status == TicketStatus.OPEN:
        return "handoff_requested"
    return "unfinished"


def _user_block(user: User) -> dict[str, str | None]:
    ad = user.ad_info if isinstance(user.ad_info, dict) else {}
    return {
        "login": ad.get("login"),
        "email": user.email or ad.get("email"),
        "full_name": user.display_name or ad.get("full_name"),
    }


def _operator_block(operator: Operator | None) -> dict[str, str | None] | None:
    if operator is None:
        return None
    return {
        "id": str(operator.id),
        "email": operator.email,
        "full_name": operator.display_name,
    }


def _row_item(row: Row) -> dict[str, Any]:
    ticket, conversation, user, closed_at, snap_reason, operator, rating, sort_ts = row
    # updated_at is the time of the last VISIBLE change (status/operator/
    # rating). For a closed dialog the closure stamp dominates unless the
    # ticket row was touched later (e.g. a rating pushed onto it by
    # stats_push) — the receiver's upsert requires a strictly newer
    # updated_at for every snapshot.
    stamps = [ts for ts in (closed_at, ticket.updated_at) if ts is not None]
    return {
        "conversation_id": conversation.ai_chat_id,
        "ticket_id": str(ticket.id),
        "outcome": _classify(ticket, snap_reason),
        "closed_at": _iso(closed_at),
        "updated_at": _iso(max(stamps) if stamps else sort_ts),
        "user": _user_block(user),
        "operator": _operator_block(operator),
        "rating": (
            {"score": rating.score, "created_at": _iso(rating.created_at)}
            if rating is not None
            else None
        ),
    }


def _selection(
    window_from: datetime | None,
    window_to: datetime | None,
    cursor: tuple[datetime, uuid.UUID] | None,
    ticket_id: uuid.UUID | None = None,
) -> Any:
    latest_snap = (
        select(
            TicketCompletionSnapshot.completed_at,
            TicketCompletionSnapshot.reason,
        )
        .correlate(Ticket)
        .where(TicketCompletionSnapshot.ticket_id == Ticket.id)
        .order_by(TicketCompletionSnapshot.completed_at.desc())
        .limit(1)
        .lateral()
    )
    sort_ts = func.coalesce(latest_snap.c.completed_at, Ticket.updated_at)
    conditions: list[ColumnElement[bool]] = []
    if window_from is not None:
        conditions.append(sort_ts >= window_from)
    if window_to is not None:
        conditions.append(sort_ts < window_to)
    if ticket_id is not None:
        conditions.append(Ticket.id == ticket_id)
    if cursor is not None:
        conditions.append(
            tuple_(sort_ts, Ticket.id) > tuple_(cursor[0], cursor[1])
        )
    return (
        select(
            Ticket, Conversation, User,
            latest_snap.c.completed_at, latest_snap.c.reason,
            Operator, TicketRating, sort_ts,
        )
        .join(Conversation, Conversation.id == Ticket.conversation_id)
        .join(User, User.id == Ticket.user_id)
        .outerjoin(latest_snap, true())
        .outerjoin(Operator, Operator.id == Ticket.assignee_id)
        .outerjoin(TicketRating, TicketRating.ticket_id == Ticket.id)
        .where(*conditions)
        .order_by(sort_ts.asc(), Ticket.id.asc())
    )


async def _rows(
    session: AsyncSession,
    window_from: datetime | None,
    window_to: datetime | None,
    cursor: tuple[datetime, uuid.UUID] | None = None,
    limit: int | None = None,
    ticket_id: uuid.UUID | None = None,
) -> list[Row]:
    stmt = _selection(window_from, window_to, cursor, ticket_id)
    if limit is not None:
        stmt = stmt.limit(limit + 1)
    return list((await session.execute(stmt)).all())


def encode_cursor(sort_ts: datetime, ticket_id: uuid.UUID) -> str:
    raw = f"{sort_ts.isoformat()}|{ticket_id}"
    return base64.urlsafe_b64encode(raw.encode()).decode()


def decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    raw = base64.urlsafe_b64decode(cursor.encode()).decode()
    ts_raw, id_raw = raw.rsplit("|", 1)
    stamp = datetime.fromisoformat(ts_raw)
    if stamp.tzinfo is None:
        raise ValueError("cursor timestamp must be timezone-aware")
    return stamp, uuid.UUID(id_raw)


class StatsExportRepository:
    """Cursor-paged dialog statuses + period summary (tech doc v1.0 §3/§4);
    `snapshot_for_ticket` feeds the push delivery (v1.1 §6)."""

    async def snapshot_for_ticket(
        self, session: AsyncSession, ticket_id: uuid.UUID,
    ) -> dict[str, Any] | None:
        """Full snapshot item of one dialog (the same shape as a pull item)
        or None when the ticket does not exist. Caller's transaction."""
        rows = await _rows(session, None, None, ticket_id=ticket_id, limit=1)
        if not rows:
            return None
        return _row_item(rows[0])

    async def dialog_statuses(
        self, session: AsyncSession, *, window_from: datetime, window_to: datetime,
        limit: int = DEFAULT_LIMIT, cursor: tuple[datetime, uuid.UUID] | None = None,
    ) -> tuple[list[dict[str, Any]], str | None]:
        rows = await _rows(session, window_from, window_to, cursor, limit)
        page = rows[:limit]
        items = [_row_item(row) for row in page]
        next_cursor: str | None = None
        if len(rows) > limit and page:
            last = page[-1]
            stamp = last[3] if last[3] is not None else last[7]
            next_cursor = encode_cursor(stamp, last[0].id)
        return items, next_cursor

    async def summary(
        self, session: AsyncSession, *, window_from: datetime, window_to: datetime,
    ) -> dict[str, Any]:
        rows = await _rows(session, window_from, window_to)
        by_outcome = {
            "resolved_bot_explicit": 0, "resolved_bot_auto": 0,
            "handoff_requested": 0, "handoff_accepted": 0,
            "unfinished": 0, "other": 0,
        }
        distribution = {"1": 0, "2": 0, "3": 0, "4": 0, "5": 0}
        ratings_total = 0
        for ticket, _, _, _, snap_reason, _, rating, _ in rows:
            by_outcome[_classify(ticket, snap_reason)] += 1
            if rating is not None:
                ratings_total += 1
                key = str(rating.score)
                if key in distribution:
                    distribution[key] += 1
        return {
            "dialogs_total": len(rows),
            "by_outcome": by_outcome,
            "ratings": {"total": ratings_total, "distribution": distribution},
        }
