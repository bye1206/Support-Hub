import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from app.auth.operators import require_operator
from app.models import Operator
from app.services.notifications import NotificationService

router = APIRouter(prefix="/api/v1/operator/notifications", tags=["operator"])


class StatusBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[uuid.UUID] = Field(max_length=200)


class ReadAllBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    through: str = Field(strict=True, pattern=r"^(0|[1-9][0-9]{0,18})$", max_length=19)


class ClearBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


@router.get("")
async def list_notifications(
    request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
    unread_only: bool = False,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: Annotated[str | None, Query(max_length=2048)] = None,
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session, session.begin():
        return await NotificationService().page(
            session, operator, unread_only=unread_only, limit=limit, cursor=cursor,
        )


@router.get("/unread-count")
async def unread_count(
    request: Request, operator: Annotated[Operator, Depends(require_operator)],
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session, session.begin():
        return await NotificationService().unread_count(session, operator.id)


@router.post("/status")
async def notification_status(
    body: StatusBody, request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session:
        return await NotificationService().status(
            session, recipient_id=operator.id, ids=body.ids,
        )


@router.post("/read-all")
async def read_all(
    body: ReadAllBody, request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session, session.begin():
        return await NotificationService().read_all(
            session, recipient_id=operator.id, through=body.through,
        )


@router.post("/clear")
async def clear_notifications(
    request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
    body: ClearBody | None = None,
) -> dict[str, Any]:
    del body
    async with request.app.state.deps.db.session_factory() as session, session.begin():
        return await NotificationService().clear_read(session, recipient_id=operator.id)


@router.delete("/{notification_id}", status_code=200)
async def delete_notification(
    notification_id: uuid.UUID, request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session, session.begin():
        return await NotificationService().delete(
            session, recipient_id=operator.id, notification_id=notification_id,
        )


@router.post("/{notification_id}/read")
async def read_notification(
    notification_id: uuid.UUID, request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
) -> dict[str, Any]:
    async with request.app.state.deps.db.session_factory() as session, session.begin():
        return await NotificationService().read(
            session, recipient_id=operator.id, notification_id=notification_id,
        )
