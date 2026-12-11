import base64
import binascii
import hashlib
import hmac
import json
import re
import uuid
from dataclasses import asdict, replace
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.errors import ApiError
from app.models import (
    DialogParticipant,
    DialogParticipationPeriod,
    Operator,
    Ticket,
    TicketCompletionSnapshot,
    TicketHistoryKind,
    UserInteractionRating,
)
from app.repositories.history import HistoryFilters, HistoryRepository
from app.repositories.tickets import TicketRepository


def normalize_search(value: str | None) -> str | None:
    return value.strip().lower() or None if value is not None else None


def normalize_filters(filters: HistoryFilters) -> HistoryFilters:
    for value in (filters.created_from, filters.created_to):
        if value is not None and value.utcoffset() is None:
            raise ApiError(code="VALIDATION_ERROR", message="Timezone required", status_code=422)
    if (filters.created_from is not None and filters.created_to is not None
            and filters.created_from >= filters.created_to):
        raise ApiError(code="VALIDATION_ERROR", message="Invalid date range", status_code=422)
    query = normalize_search(filters.q)
    if query:
        compact = query.replace("-", "")
        canonical = "00000000-0000-0000-0000-000000000000"
        valid = re.fullmatch(r"[0-9a-f]{1,32}", compact) is not None
        if "-" in query:
            valid = valid and len(query) <= 36 and all(
                (char == "-") == (canonical[index] == "-")
                for index, char in enumerate(query)
            )
        if not valid:
            raise ApiError(
                code="VALIDATION_ERROR", message="Invalid ticket prefix", status_code=422
            )
        query = compact
    return replace(
        filters, q=query, user=normalize_search(filters.user), tag=normalize_search(filters.tag),
        text=normalize_search(filters.text),
        created_from=filters.created_from.astimezone(UTC) if filters.created_from else None,
        created_to=filters.created_to.astimezone(UTC) if filters.created_to else None,
    )


class HistoryCursor:
    def __init__(self, kind: str, operator: Operator, filters: dict[str, Any]) -> None:
        scope = json.dumps(
            [kind, str(operator.id), str(operator.role), filters],
            sort_keys=True, separators=(",", ":"), default=str,
        )
        self.scope = hashlib.sha256(scope.encode()).hexdigest()
        self.key = get_settings().operator_dev_token.encode()

    def encode(self, position: list[str]) -> str:
        raw = json.dumps(
            {"v": 1, "scope": self.scope, "position": position}, separators=(",", ":")
        ).encode()
        signature = hmac.digest(self.key, b"history-cursor:" + raw, "sha256")
        return base64.urlsafe_b64encode(raw + signature).decode().rstrip("=")

    def decode(self, cursor: str) -> list[str]:
        try:
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,2048}", cursor):
                raise ValueError
            data = base64.b64decode(
                cursor + "=" * (-len(cursor) % 4), altchars=b"-_", validate=True
            )
            if base64.urlsafe_b64encode(data).decode().rstrip("=") != cursor:
                raise ValueError
            raw, signature = data[:-32], data[-32:]
            if not hmac.compare_digest(
                signature, hmac.digest(self.key, b"history-cursor:" + raw, "sha256")
            ):
                raise ValueError
            body = json.loads(raw)
            if (not isinstance(body, dict) or body.get("v") != 1
                    or body.get("scope") != self.scope):
                raise ValueError
            position = body.get("position")
            if (not isinstance(position, list)
                    or not all(isinstance(item, str) for item in position)):
                raise ValueError
            return position
        except (ValueError, TypeError, binascii.Error, UnicodeError):
            raise self.invalid() from None

    @staticmethod
    def invalid() -> ApiError:
        return ApiError(code="VALIDATION_ERROR", message="Invalid history cursor", status_code=422)


async def ticket_page(
    session: AsyncSession, operator: Operator, filters: HistoryFilters,
    *, limit: int, cursor: str | None,
) -> tuple[list[Ticket], bool, str | None]:
    codec = HistoryCursor("tickets", operator, asdict(filters))
    before = None
    if cursor is not None:
        try:
            stamp, ticket_id = codec.decode(cursor)
            at = datetime.fromisoformat(stamp)
            if at.utcoffset() is None:
                raise ValueError
            before = (at, uuid.UUID(ticket_id))
        except (ValueError, OverflowError):
            raise codec.invalid() from None
    rows = await HistoryRepository().tickets(session, filters, limit=limit + 1, before=before)
    has_more = len(rows) > limit
    rows = rows[:limit]
    next_cursor = codec.encode([rows[-1].created_at.isoformat(), str(rows[-1].id)]) \
        if has_more else None
    return rows, has_more, next_cursor


async def operator_page(
    session: AsyncSession, operator: Operator, *, q: str | None, limit: int, cursor: str | None,
) -> dict[str, Any]:
    q = normalize_search(q)
    codec = HistoryCursor("operators", operator, {"q": q})
    after = None
    if cursor is not None:
        try:
            operator_id, = codec.decode(cursor)
            after = uuid.UUID(operator_id)
        except ValueError:
            raise codec.invalid() from None
    rows = await HistoryRepository().operators(session, q=q, limit=limit + 1, after=after)
    has_more = len(rows) > limit
    rows = rows[:limit]
    return {
        "operators": [{
            "operator_id": str(row.id), "display_name": row.display_name or row.email,
            "email": row.email, "is_active": row.is_active, "is_self": row.id == operator.id,
        } for row in rows],
        "has_more": has_more,
        "next_cursor": codec.encode([str(rows[-1].id)]) if has_more else None,
    }


async def history_detail(session: AsyncSession, ticket: Ticket) -> dict[str, Any]:
    events = await TicketRepository().list_history(session, ticket.id)
    terminal = next((event for event in reversed(events)
                     if event.kind == TicketHistoryKind.STATUS
                     and event.to_status in ("RESOLVED", "CLOSED")), None)
    completion = None
    if terminal is not None:
        snapshot = await session.get(TicketCompletionSnapshot, terminal.id)
        assignee = snapshot.assignee_snapshot if snapshot else None
        completion = {
            "event_id": str(terminal.id),
            "status": snapshot.status if snapshot else terminal.to_status,
            "completed_at": (
                snapshot.completed_at if snapshot else terminal.changed_at
            ).isoformat(),
            "reason": snapshot.reason if snapshot else None,
            "snapshot_source": "recorded" if snapshot else "legacy_unknown",
            "category_path": snapshot.category_path if snapshot else None,
            "assignee": {
                "operator_id": assignee["id"], "display_name": assignee.get("name"),
                "email": assignee.get("email"),
            } if assignee else None,
        }
    periods = list(await session.scalars(select(DialogParticipationPeriod).where(
        DialogParticipationPeriod.conversation_id == ticket.conversation_id,
    ).order_by(DialogParticipationPeriod.joined_at, DialogParticipationPeriod.id)))
    legacy = list(await session.scalars(select(DialogParticipant).where(
        DialogParticipant.conversation_id == ticket.conversation_id,
        ~exists(select(DialogParticipationPeriod.id).where(
            DialogParticipationPeriod.participant_id == DialogParticipant.id,
            DialogParticipationPeriod.joined_at == DialogParticipant.joined_at,
        )),
    )))
    unknown_ids = {row.operator_id for row in legacy} | {
        row.operator_id for row in periods if row.source != "captured"
    }
    operators = {row.id: row for row in await session.scalars(
        select(Operator).where(Operator.id.in_(unknown_ids))
    )} if unknown_ids else {}
    participants = []
    for row in periods:
        captured = row.source == "captured"
        label = row.operator_snapshot or {}
        current = operators.get(row.operator_id)
        participants.append({
            "participation_id": str(row.id), "operator_id": str(row.operator_id),
            "display_name": label.get("name") or label.get("label") if captured
            else current.display_name if current else None,
            "email": label.get("email") if captured else current.email if current else None,
            "invited_by_operator_id": str(row.invited_by_operator_id)
            if row.invited_by_operator_id else None,
            "joined_at": row.joined_at.isoformat(),
            "left_at": row.left_at.isoformat() if row.left_at else None,
            "snapshot_source": "recorded" if captured else "legacy_unknown",
        })
    for participant in legacy:
        current = operators.get(participant.operator_id)
        participants.append({
            "participation_id": str(participant.id), "operator_id": str(participant.operator_id),
            "display_name": current.display_name if current else None,
            "email": current.email if current else None,
            "invited_by_operator_id": str(participant.invited_by_operator_id)
            if participant.invited_by_operator_id else None,
            "joined_at": participant.joined_at.isoformat(),
            "left_at": participant.left_at.isoformat() if participant.left_at else None,
            "snapshot_source": "legacy_unknown",
        })
    participants.sort(key=lambda item: (item["joined_at"], item["participation_id"]))
    rating = await session.get(UserInteractionRating, ticket.id)
    author = await session.get(Operator, rating.author_id) if rating else None
    sla = [event for event in events if event.kind != TicketHistoryKind.STATUS
           or event.sla_deadline is not None or event.sla_outcome is not None]
    last_deadline = next((event.sla_deadline for event in reversed(sla)
                          if event.sla_deadline is not None), None)
    return {
        "completion": completion,
        "historical_participants": participants,
        "interaction_rating": {
            "author_id": str(rating.author_id),
            "author_name": author.display_name if author else None,
            "score": rating.score, "comment": rating.comment,
            "created_at": rating.created_at.isoformat(),
        } if rating else None,
        "sla_summary": {
            "last_deadline": last_deadline.isoformat() if last_deadline else None,
            "deadline_source": "recorded" if last_deadline else "legacy_unknown",
            "recorded_met_events": sum(
                event.sla_deadline is not None and event.sla_outcome == "on_time"
                and event.kind in (TicketHistoryKind.SLA_MET, TicketHistoryKind.SLA_REPLY)
                for event in sla
            ),
            "recorded_breach_events": sum(
                event.sla_deadline is not None and event.sla_outcome == "breached"
                and event.kind == TicketHistoryKind.SLA_BREACHED for event in sla
            ),
            "legacy_events": sum(
                event.sla_deadline is None or event.sla_outcome is None for event in sla
            ),
        },
    }
