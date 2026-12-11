import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.operator import _ticket_view, _user_login_map, _user_name_map
from app.auth.operators import require_operator
from app.errors import ApiError
from app.models import Operator, Ticket, TicketRating, TicketStatus
from app.repositories.history import HistoryFilters, HistoryRepository
from app.repositories.messages import MessageRepository
from app.repositories.participants import ParticipantRepository
from app.repositories.tags import TagRepository
from app.services.export import build_tickets_rows, build_tickets_xlsx
from app.services.history_read import normalize_filters, operator_page, ticket_page

router = APIRouter(prefix="/api/v1/operator/history", tags=["operator"])


async def history_filters(
    operator: Annotated[Operator, Depends(require_operator)],
    user_id: uuid.UUID | None = None,
    exclude_ticket_id: uuid.UUID | None = None,
    status: TicketStatus | None = None,
    assignee: str | None = None,
    category: uuid.UUID | None = None,
    tag: Annotated[str | None, Query(max_length=200)] = None,
    created_from: datetime | None = None,
    created_to: datetime | None = None,
    user: Annotated[str | None, Query(max_length=500)] = None,
    q: Annotated[str | None, Query(max_length=100)] = None,
    text: Annotated[str | None, Query(max_length=10000)] = None,
) -> HistoryFilters:
    assignee_id = None
    if assignee == "me":
        assignee_id = operator.id
    elif assignee is not None and assignee != "unassigned":
        try:
            assignee_id = uuid.UUID(assignee)
        except ValueError:
            raise ApiError(
                code="VALIDATION_ERROR", message="Bad assignee filter", status_code=422
            ) from None
    return normalize_filters(HistoryFilters(
        user_id=user_id, exclude_ticket_id=exclude_ticket_id, status=status,
        assignee_id=assignee_id, unassigned_only=assignee == "unassigned", category_id=category,
        tag=tag, created_from=created_from, created_to=created_to, user=user, q=q, text=text,
    ))


async def history_ticket_views(
    session: AsyncSession, tickets: list[Ticket], operator: Operator,
) -> list[dict[str, Any]]:
    ids = [ticket.id for ticket in tickets]
    user_ids = [ticket.user_id for ticket in tickets]
    conversation_ids = [ticket.conversation_id for ticket in tickets]
    tags = await TagRepository().map_for_tickets(session, ids)
    names = await _user_name_map(session, user_ids)
    logins = await _user_login_map(session, user_ids)
    unread = await MessageRepository().unread_counts(session, conversation_ids)
    participants = await ParticipantRepository().active_operators(session, conversation_ids)
    assignee_ids = {ticket.assignee_id for ticket in tickets if ticket.assignee_id}
    assignees = {row.id: row.display_name or row.email.split("@")[0]
                 for row in await session.scalars(
                     select(Operator).where(Operator.id.in_(assignee_ids))
                 )} if assignee_ids else {}
    ratings = {
        ticket_id: score
        for ticket_id, score in (await session.execute(
            select(TicketRating.ticket_id, TicketRating.score).where(
                TicketRating.ticket_id.in_(ids)
            )
        )).all()
    } if ids else {}
    return [_ticket_view(
        ticket, tags=tags.get(ticket.id, []), user_name=names.get(ticket.user_id),
        user_login=logins.get(ticket.user_id),
        assignee_name=assignees.get(ticket.assignee_id) if ticket.assignee_id else None,
        unread_from_user=unread.get(ticket.conversation_id, 0), user_rating=ratings.get(ticket.id),
        specialists=[op.display_name or op.email.split("@")[0]
                     for op in participants.get(ticket.conversation_id, [])],
        is_specialist=operator.id in {op.id for op in participants.get(ticket.conversation_id, [])},
    ) for ticket in tickets]


@router.get("/tickets")
async def list_history_tickets(
    request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
    filters: Annotated[HistoryFilters, Depends(history_filters)],
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: Annotated[str | None, Query(max_length=2048)] = None,
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session:
        rows, has_more, next_cursor = await ticket_page(
            session, operator, filters, limit=limit, cursor=cursor,
        )
        tickets = await history_ticket_views(session, rows, operator)
    return {"tickets": tickets, "limit": limit, "has_more": has_more, "next_cursor": next_cursor}


@router.get("/operators")
async def list_history_operators(
    request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
    q: Annotated[str | None, Query(max_length=500)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 100,
    cursor: Annotated[str | None, Query(max_length=2048)] = None,
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session:
        return await operator_page(session, operator, q=q, limit=limit, cursor=cursor)


async def _export_tickets(
    session: AsyncSession, filters: HistoryFilters, limit: int,
) -> list[Ticket]:
    tickets = await HistoryRepository().tickets(session, filters, limit=limit + 1)
    if len(tickets) > limit:
        raise ApiError(
            code="EXPORT_LIMIT_EXCEEDED", message="Narrow filters or increase limit (max 5000)",
            status_code=422,
        )
    return tickets


@router.get("/tickets/export.json")
async def export_history_tickets_json(
    request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
    filters: Annotated[HistoryFilters, Depends(history_filters)],
    limit: Annotated[int, Query(ge=1, le=5000)] = 5000,
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session:
        tickets = await _export_tickets(session, filters, limit)
        columns, rows, images = await build_tickets_rows(session, tickets=tickets)
    return {
        "columns": columns, "rows": rows, "images": images,
        "count": len(rows), "truncated": False,
    }


@router.get("/tickets/export.xlsx")
async def export_history_tickets(
    request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
    filters: Annotated[HistoryFilters, Depends(history_filters)],
    limit: Annotated[int, Query(ge=1, le=5000)] = 5000,
) -> Response:
    async with request.app.state.deps.db.session_factory() as session:
        tickets = await _export_tickets(session, filters, limit)
        content, filename, media_type = await build_tickets_xlsx(session, tickets=tickets)
    return Response(content=content, media_type=media_type, headers={
        "Content-Disposition": f'attachment; filename="{filename}"',
        "X-Export-Count": str(len(tickets)), "X-Export-Truncated": "false",
    })
