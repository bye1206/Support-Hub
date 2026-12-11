"""Administrative read models and role management (stage 9, D-047)."""

import io
import uuid
from contextlib import suppress
from datetime import UTC, datetime
from typing import Annotated
from urllib.parse import quote

import anyio
from fastapi import APIRouter, Depends, File, Form, Header, Request, Response, UploadFile
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy import delete, desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.operator import _user_login_map
from app.api.operator_auth import (
    _validate_locked_token,
    apply_presence,
    publish_presence_changed,
)
from app.auth.operators import require_operator, require_role
from app.config import get_settings
from app.errors import ApiError
from app.infra.file_storage import FileStorageError, FileTooLargeError, LocalFileStorage
from app.models import (
    AuditActorType,
    AuditLog,
    KbArticle,
    KbArticleLock,
    KbAttachment,
    KbFolder,
    Operator,
    OperatorPresenceLog,
    OperatorRole,
    PresenceStatus,
    Tag,
    Ticket,
    TicketCategory,
    TicketHistoryKind,
    TicketRating,
    TicketStatus,
    TicketStatusHistory,
    TicketTag,
)
from app.repositories.admin_statistics import operator_statistics, rating_summary
from app.repositories.kb import KbRepository
from app.repositories.outbox import OutboxRepository
from app.repositories.ratings import TicketRatingRepository
from app.services._tx import unit_of_work
from app.services.kb_import import (
    KB_IMPORT_MAX_ZIP_BYTES,
    KbImportSource,
    guess_attachment_mime,
    pack_import_bundle,
    replace_attachment_tokens,
    unique_import_title,
)
from app.services.operator_presence_guard import PREFIX, activate
from app.services.periods import MOSCOW, period_bounds

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])


class RoleUpdate(BaseModel):
    role: OperatorRole


class OperatorDeactivation(BaseModel):
    reassign_to: uuid.UUID | None = None


class OperatorLimit(BaseModel):
    max_active_tickets: int = Field(ge=1, le=100)


class OperatorStatusUpdate(BaseModel):
    status: PresenceStatus


async def _operator_changed(
    session: AsyncSession, operator_id: uuid.UUID, reason: str
) -> None:
    await OutboxRepository().register(
        session,
        event_type="operator.changed",
        aggregate_type="operator",
        aggregate_id=operator_id,
        idempotency_key=f"operator.changed:{reason}:{uuid.uuid4()}",
        payload={"operator_id": str(operator_id), "reason": reason},
    )


class CategoryWrite(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    parent_id: uuid.UUID | None = None


class TagWrite(BaseModel):
    name: str = Field(min_length=1, max_length=100)


def _operator_view(operator: Operator, avg_rating: float | None = None) -> dict[str, object]:
    return {
        "operator_id": str(operator.id),
        "email": operator.email,
        "display_name": operator.display_name,
        "role": operator.role.value,
        "is_active": operator.is_active,
        "presence_status": operator.presence_status.value,
        "max_active_tickets": operator.max_active_tickets,
        # Owner (2026-11-20): the golden-crown rating in the Сотрудники tab.
        "avg_rating": round(avg_rating, 2) if avg_rating is not None else None,
        "created_at": operator.created_at.isoformat(),
    }


@router.get("/overview")
async def overview(
    request: Request,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, int]:
    """Return small operational counts without exposing message contents."""
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        ticket_count, active_operators = (await session.execute(select(
            select(func.count()).select_from(Ticket).scalar_subquery(),
            select(func.count()).select_from(Operator)
            .where(Operator.is_active.is_(True)).scalar_subquery(),
        ))).one()
    return {"tickets": ticket_count or 0, "active_operators": active_operators or 0}


@router.get("/operators")
async def list_operators(
    request: Request,
    _actor: Annotated[Operator, Depends(require_role(OperatorRole.ADMIN))],
) -> dict[str, list[dict[str, object]]]:
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        operators = (
            await session.scalars(select(Operator).order_by(Operator.email))
        ).all()
        averages = await TicketRatingRepository().avg_by_operators(
            session, {operator.id for operator in operators}
        )
    return {
        "operators": [
            _operator_view(operator, averages.get(operator.id))
            for operator in operators
        ]
    }


@router.get("/categories")
async def list_categories(
    request: Request,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, list[dict[str, str | bool | None]]]:
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        rows = (
            await session.scalars(
                select(TicketCategory).order_by(TicketCategory.name, TicketCategory.id)
            )
        ).all()
    return {
        "categories": [
            {
                "category_id": str(row.id),
                "name": row.name,
                "parent_id": str(row.parent_id) if row.parent_id else None,
                "is_active": row.is_active,
            }
            for row in rows
        ]
    }


@router.post("/categories", status_code=201)
async def create_category(
    payload: CategoryWrite,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, str | bool | None]:
    name = payload.name.strip()
    if not name:
        raise ApiError("INVALID_CATEGORY", "Category name cannot be blank", status_code=422)
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        if payload.parent_id is not None:
            parent = await session.get(TicketCategory, payload.parent_id)
            if parent is None or not parent.is_active:
                raise ApiError("INVALID_PARENT", "Parent category is unavailable", status_code=422)
            if parent.parent_id is not None:
                # Owner rule: strictly two levels — category -> theme.
                raise ApiError(
                    "CATEGORY_DEPTH",
                    "Only two levels are allowed: a category and its themes",
                    status_code=409,
                )
        duplicate = await session.scalar(
            select(TicketCategory.id).where(
                TicketCategory.parent_id == payload.parent_id,
                func.lower(TicketCategory.name) == name.lower(),
            )
        )
        if duplicate:
            raise ApiError(
                "CATEGORY_EXISTS",
                "A category with this name already exists at this level",
                status_code=409,
            )
        category = TicketCategory(name=name, parent_id=payload.parent_id)
        session.add(category)
        await session.flush()
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="category.created", entity_type="ticket_category",
            entity_id=category.id, details={"name": name},
        ))
        await session.flush()
        result = {"category_id": str(category.id), "name": category.name,
                  "parent_id": str(category.parent_id) if category.parent_id else None,
                  "is_active": category.is_active}
    return result


@router.put("/categories/{category_id}")
async def update_category(
    category_id: uuid.UUID,
    payload: CategoryWrite,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, str | bool | None]:
    name = payload.name.strip()
    if not name:
        raise ApiError("INVALID_CATEGORY", "Category name cannot be blank", status_code=422)
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        category = await session.scalar(
            select(TicketCategory).where(TicketCategory.id == category_id).with_for_update()
        )
        if category is None:
            raise ApiError("CATEGORY_NOT_FOUND", "Category was not found", status_code=404)
        if payload.parent_id == category.id:
            raise ApiError("CATEGORY_CYCLE", "A category cannot be its own parent", status_code=409)
        if payload.parent_id is not None:
            parent = await session.get(TicketCategory, payload.parent_id)
            if parent is None or not parent.is_active:
                raise ApiError("INVALID_PARENT", "Parent category is unavailable", status_code=422)
            if parent.parent_id is not None:
                # Owner rule: strictly two levels — category -> theme.
                raise ApiError(
                    "CATEGORY_DEPTH",
                    "Only two levels are allowed: a category and its themes",
                    status_code=409,
                )
            has_children = await session.scalar(
                select(func.count()).select_from(TicketCategory).where(
                    TicketCategory.parent_id == category.id
                )
            )
            if has_children:
                raise ApiError(
                    "CATEGORY_HAS_CHILDREN",
                    "A category with themes cannot become a theme itself",
                    status_code=409,
                )
            all_categories = (await session.scalars(select(TicketCategory))).all()
            parents = {item.id: item.parent_id for item in all_categories}
            cursor = parent.id
            while cursor is not None:
                if cursor == category.id:
                    raise ApiError(
                        "CATEGORY_CYCLE",
                        "Moving this category would create a cycle",
                        status_code=409,
                    )
                cursor = parents.get(cursor)
        duplicate = await session.scalar(
            select(TicketCategory.id).where(
                TicketCategory.id != category.id,
                TicketCategory.parent_id == payload.parent_id,
                func.lower(TicketCategory.name) == name.lower(),
            )
        )
        if duplicate:
            raise ApiError(
                "CATEGORY_EXISTS",
                "A category with this name already exists at this level",
                status_code=409,
            )
        previous = {
            "name": category.name,
            "parent_id": str(category.parent_id) if category.parent_id else None,
        }
        category.name, category.parent_id = name, payload.parent_id
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="category.updated", entity_type="ticket_category",
            entity_id=category.id, details={"from": previous, "name": name},
        ))
        await session.flush()
        result = {"category_id": str(category.id), "name": category.name,
                  "parent_id": str(category.parent_id) if category.parent_id else None,
                  "is_active": category.is_active}
    return result


@router.post("/categories/{category_id}/deactivate")
async def deactivate_category(
    category_id: uuid.UUID,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, bool]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        category = await session.scalar(
            select(TicketCategory).where(TicketCategory.id == category_id).with_for_update()
        )
        if category is None:
            raise ApiError("CATEGORY_NOT_FOUND", "Category was not found", status_code=404)
        children = await session.scalar(
            select(func.count()).select_from(TicketCategory).where(
                TicketCategory.parent_id == category.id, TicketCategory.is_active.is_(True)
            )
        )
        if children:
            raise ApiError(
                "CATEGORY_HAS_CHILDREN",
                "Deactivate child categories first",
                status_code=409,
            )
        category.is_active = False
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="category.deactivated", entity_type="ticket_category", entity_id=category.id,
        ))
    return {"is_active": False}


@router.post("/categories/{category_id}/activate")
async def activate_category(
    category_id: uuid.UUID,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, bool]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        category = await session.scalar(
            select(TicketCategory).where(TicketCategory.id == category_id).with_for_update()
        )
        if category is None:
            raise ApiError("CATEGORY_NOT_FOUND", "Category was not found", status_code=404)
        if category.parent_id is not None:
            parent = await session.get(TicketCategory, category.parent_id)
            if parent is None or not parent.is_active:
                raise ApiError(
                    "INVALID_PARENT",
                    "Activate the parent category first",
                    status_code=409,
                )
        category.is_active = True
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="category.activated", entity_type="ticket_category", entity_id=category.id,
        ))
    return {"is_active": True}


@router.delete("/categories/{category_id}")
async def delete_category(
    category_id: uuid.UUID,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, bool]:
    """Remove the category. A category already used by tickets is kept for
    the history (D-010: tickets must keep their category) and merely
    deactivated; unused ones are deleted outright, subcategories too."""
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        category = await session.scalar(
            select(TicketCategory).where(TicketCategory.id == category_id).with_for_update()
        )
        if category is None:
            raise ApiError("CATEGORY_NOT_FOUND", "Category was not found", status_code=404)
        children = (
            await session.scalars(
                select(TicketCategory).where(TicketCategory.parent_id == category.id)
            )
        ).all()
        subject_ids = [category.id, *(child.id for child in children)]
        used = await session.scalar(
            select(func.count()).select_from(Ticket).where(
                Ticket.category_id.in_(subject_ids)
            )
        )
        if used:
            for subject in [category, *children]:
                subject.is_active = False
            session.add(AuditLog(
                actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
                action="category.deactivated", entity_type="ticket_category",
                entity_id=category.id,
                details={"reason": "delete_requested_in_use", "tickets": used},
            ))
            return {"deleted": False, "deactivated": True}
        for child in children:
            await session.delete(child)
        await session.delete(category)
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="category.deleted", entity_type="ticket_category",
            entity_id=category.id,
        ))
    return {"deleted": True, "deactivated": False}


@router.get("/tags")
async def list_tags(
    request: Request,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, list[dict[str, str | bool]]]:
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        tags = (await session.scalars(select(Tag).order_by(func.lower(Tag.name)))).all()
    return {
        "tags": [
            {"tag_id": str(tag.id), "name": tag.name, "is_active": tag.is_active}
            for tag in tags
        ]
    }


@router.post("/tags", status_code=201)
async def create_tag(
    payload: TagWrite,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, str | bool]:
    name = payload.name.strip()
    if not name:
        raise ApiError("INVALID_TAG", "Tag name cannot be blank", status_code=422)
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        existing = await session.scalar(
            select(Tag).where(func.lower(Tag.name) == name.lower()).with_for_update()
        )
        if existing:
            if existing.is_active:
                raise ApiError("TAG_EXISTS", "A tag with this name already exists", status_code=409)
            existing.is_active = True
            tag = existing
            action = "tag.reactivated"
        else:
            tag = Tag(name=name)
            session.add(tag)
            action = "tag.created"
        await session.flush()
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action=action, entity_type="tag", entity_id=tag.id, details={"name": name},
        ))
        await session.flush()
        result = {"tag_id": str(tag.id), "name": tag.name, "is_active": tag.is_active}
    return result


@router.put("/tags/{tag_id}")
async def update_tag(
    tag_id: uuid.UUID,
    payload: TagWrite,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, str | bool]:
    name = payload.name.strip()
    if not name:
        raise ApiError("INVALID_TAG", "Tag name cannot be blank", status_code=422)
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        tag = await session.scalar(select(Tag).where(Tag.id == tag_id).with_for_update())
        if tag is None:
            raise ApiError("TAG_NOT_FOUND", "Tag was not found", status_code=404)
        duplicate = await session.scalar(
            select(Tag.id).where(Tag.id != tag.id, func.lower(Tag.name) == name.lower())
        )
        if duplicate:
            raise ApiError("TAG_EXISTS", "A tag with this name already exists", status_code=409)
        previous_name = tag.name
        tag.name = name
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="tag.renamed", entity_type="tag", entity_id=tag.id,
            details={"from": previous_name, "to": name},
        ))
        await session.flush()
        result = {"tag_id": str(tag.id), "name": tag.name, "is_active": tag.is_active}
    return result


@router.delete("/tags/{tag_id}")
async def delete_tag(
    tag_id: uuid.UUID,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
    force: bool = False,
) -> dict[str, bool | int]:
    """Hard delete (owner request, 2026-11-23). An unused tag goes outright;
    a tag still attached to tickets needs ``?force=true`` — its links are
    removed (the tags disappear from those tickets) and the row is deleted.
    Every removal lands in the audit journal."""
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        tag = await session.scalar(
            select(Tag).where(Tag.id == tag_id).with_for_update()
        )
        if tag is None:
            raise ApiError("TAG_NOT_FOUND", "Tag was not found", status_code=404)
        links = await session.scalar(
            select(func.count()).select_from(TicketTag).where(TicketTag.tag_id == tag_id)
        ) or 0
        if links and not force:
            raise ApiError(
                "TAG_IN_USE",
                f"Тег привязан к {links} обращениям — требуется принудительное удаление",
                status_code=409,
            )
        if links:
            await session.execute(delete(TicketTag).where(TicketTag.tag_id == tag_id))
        await session.delete(tag)
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="tag.deleted", entity_type="tag", entity_id=tag_id,
            details={"name": tag.name, "links_removed": links},
        ))
    return {"deleted": True, "links_removed": links}


@router.post("/tags/{tag_id}/deactivate")
async def deactivate_tag(
    tag_id: uuid.UUID,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, bool]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        tag = await session.scalar(select(Tag).where(Tag.id == tag_id).with_for_update())
        if tag is None:
            raise ApiError("TAG_NOT_FOUND", "Tag was not found", status_code=404)
        tag.is_active = False
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="tag.deactivated", entity_type="tag", entity_id=tag.id,
        ))
    return {"is_active": False}


@router.post("/tags/{tag_id}/activate")
async def activate_tag(
    tag_id: uuid.UUID,
    request: Request,
    actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, bool]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        tag = await session.scalar(select(Tag).where(Tag.id == tag_id).with_for_update())
        if tag is None:
            raise ApiError("TAG_NOT_FOUND", "Tag was not found", status_code=404)
        tag.is_active = True
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="tag.activated", entity_type="tag", entity_id=tag.id,
        ))
    return {"is_active": True}


@router.patch("/operators/{operator_id}/role")
async def update_operator_role(
    operator_id: uuid.UUID,
    payload: RoleUpdate,
    request: Request,
    actor: Annotated[Operator, Depends(require_role(OperatorRole.ADMIN))],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        target = await session.scalar(
            select(Operator).where(Operator.id == operator_id).with_for_update()
        )
        if target is None:
            raise ApiError(
                "OPERATOR_NOT_FOUND", "Operator was not found", status_code=404
            )
        if target.id == actor.id and payload.role != OperatorRole.ADMIN:
            remaining_admins = await session.scalar(
                select(func.count())
                .select_from(Operator)
                .where(
                    Operator.is_active.is_(True),
                    Operator.role == OperatorRole.ADMIN,
                    Operator.id != actor.id,
                )
            )
            if not remaining_admins:
                raise ApiError(
                    "LAST_ADMIN",
                    "The last active administrator cannot demote itself",
                    status_code=409,
                )
        previous_role = target.role
        target.role = payload.role
        session.add(
            AuditLog(
                actor_type=AuditActorType.OPERATOR,
                actor_id=actor.id,
                action="operator.role_changed",
                entity_type="operator",
                entity_id=target.id,
                details={"from": previous_role.value, "to": payload.role.value},
            )
        )
        if previous_role != payload.role:
            await _operator_changed(session, target.id, "role")
        await session.flush()
        result = _operator_view(target)
    return result


@router.patch("/operators/{operator_id}/limit")
async def update_operator_limit(
    operator_id: uuid.UUID,
    payload: OperatorLimit,
    request: Request,
    actor: Annotated[Operator, Depends(require_role(OperatorRole.ADMIN))],
) -> dict[str, object]:
    """Set the per-operator auto-assignment capacity (D-031 refinement)."""
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        target = await session.scalar(
            select(Operator).where(Operator.id == operator_id).with_for_update()
        )
        if target is None:
            raise ApiError(
                "OPERATOR_NOT_FOUND", "Operator was not found", status_code=404
            )
        previous = target.max_active_tickets
        target.max_active_tickets = payload.max_active_tickets
        session.add(
            AuditLog(
                actor_type=AuditActorType.OPERATOR,
                actor_id=actor.id,
                action="operator.limit_changed",
                entity_type="operator",
                entity_id=target.id,
                details={"from": previous, "to": payload.max_active_tickets},
            )
        )
        if previous != payload.max_active_tickets:
            await _operator_changed(session, target.id, "limit")
        await session.flush()
        result = _operator_view(target)
    return result


@router.post("/operators/{operator_id}/deactivate")
async def deactivate_operator(
    operator_id: uuid.UUID,
    payload: OperatorDeactivation,
    request: Request,
    actor: Annotated[Operator, Depends(require_role(OperatorRole.ADMIN))],
) -> dict[str, object]:
    """Deactivate only after active assignments have a valid destination."""
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        target = await session.scalar(
            select(Operator).where(Operator.id == operator_id).with_for_update(key_share=True)
        )
        if target is None:
            raise ApiError(
                "OPERATOR_NOT_FOUND", "Operator was not found", status_code=404
            )
        if not target.is_active:
            return _operator_view(target)
        if target.role == OperatorRole.ADMIN:
            admins = await session.scalar(
                select(func.count())
                .select_from(Operator)
                .where(
                    Operator.is_active.is_(True),
                    Operator.role == OperatorRole.ADMIN,
                )
            )
            if admins == 1:
                raise ApiError(
                    "LAST_ADMIN",
                    "The last active administrator cannot be deactivated",
                    status_code=409,
                )
        active_tickets = (
            await session.scalars(
                select(Ticket)
                .where(
                    Ticket.assignee_id == target.id,
                    Ticket.status.not_in(("RESOLVED", "CLOSED")),
                )
                .with_for_update()
            )
        ).all()
        replacement: Operator | None = None
        if active_tickets:
            if payload.reassign_to is None:
                raise ApiError(
                    "ACTIVE_ASSIGNMENTS",
                    "Choose an active operator to receive this operator's open tickets",
                    status_code=409,
                    details={"ticket_count": len(active_tickets)},
                )
            replacement = await session.scalar(
                select(Operator)
                .where(Operator.id == payload.reassign_to)
                .with_for_update(key_share=True)
            )
            if replacement is None or not replacement.is_active or replacement.id == target.id:
                raise ApiError(
                    "INVALID_REASSIGNEE",
                    "The selected replacement must be a different active operator",
                    status_code=422,
                )
            for ticket in active_tickets:
                ticket.assignee_id = replacement.id
                ticket.assigned_at = datetime.now(UTC)
                if ticket.pending_assignee_id == target.id:
                    ticket.pending_assignee_id = None
                ticket.updated_at = datetime.now(UTC)
                session.add(
                    AuditLog(
                        actor_type=AuditActorType.OPERATOR,
                        actor_id=actor.id,
                        action="ticket.reassigned",
                        entity_type="ticket",
                        entity_id=ticket.id,
                        details={
                            "from_operator_id": str(target.id),
                            "to_operator_id": str(replacement.id),
                            "reason": "operator.deactivated",
                        },
                    )
                )
        pending_only = (
            await session.scalars(
                select(Ticket)
                .where(
                    Ticket.pending_assignee_id == target.id,
                    Ticket.status.not_in(("RESOLVED", "CLOSED")),
                )
                .with_for_update()
            )
        ).all()
        for ticket in pending_only:
            ticket.pending_assignee_id = None
            ticket.updated_at = datetime.now(UTC)
        target.is_active = False
        session.add(
            AuditLog(
                actor_type=AuditActorType.OPERATOR,
                actor_id=actor.id,
                action="operator.deactivated",
                entity_type="operator",
                entity_id=target.id,
                details={"reassigned_tickets": len(active_tickets)},
            )
        )
        await _operator_changed(session, target.id, "deactivated")
        await session.flush()
        result = _operator_view(target)
    return result


@router.put("/operators/{operator_id}/status")
async def update_operator_status(
    operator_id: uuid.UUID,
    payload: OperatorStatusUpdate,
    request: Request,
    actor: Annotated[Operator, Depends(require_role(OperatorRole.ADMIN))],
    authorization: Annotated[str | None, Header()] = None,
) -> dict[str, object]:
    """Admin sets an employee's presence; same rules as the own status switch."""
    deps = request.app.state.deps
    async with deps.redis.lock(PREFIX + str(operator_id) + ":lock"):
        await _validate_locked_token(deps, actor.id, authorization)
        async with deps.db.session_factory() as session:
            async with unit_of_work(session):
                target = await session.scalar(
                    select(Operator).where(Operator.id == operator_id).with_for_update()
                )
                if target is None:
                    raise ApiError(
                        "OPERATOR_NOT_FOUND", "Operator was not found", status_code=404
                    )
                if not target.is_active:
                    raise ApiError(
                        "OPERATOR_DEACTIVATED",
                        "This operator profile is deactivated",
                        status_code=409,
                    )
                previous = target.presence_status
                if previous != payload.status:
                    session.add(
                        AuditLog(
                            actor_type=AuditActorType.OPERATOR,
                            actor_id=actor.id,
                            action="operator.presence_changed",
                            entity_type="operator",
                            entity_id=target.id,
                            details={
                                "from": previous.value,
                                "to": payload.status.value,
                                "by_admin": True,
                            },
                        )
                    )
                    await _operator_changed(session, target.id, "presence")
                    await apply_presence(session, target, payload.status)
                    if (
                        payload.status == PresenceStatus.ACTIVE
                        and previous != PresenceStatus.ACTIVE
                    ):
                        await activate(deps.redis, target.id)
            await session.refresh(target)
            result = _operator_view(target)
    if previous != payload.status:
        await publish_presence_changed(deps)
    return result


@router.get("/stats/operators")
async def operator_stats(
    request: Request,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
    date: str = "",
    summary_only: bool = False,
) -> dict[str, list[dict[str, object]]]:
    """Per-operator workload and satisfaction (owner request, 2026-11-20).

    dialogs_total = dialogs RESOLVED/CLOSED while assigned to the operator;
    dialogs_day = the same limited to one day via ?date=YYYY-MM-DD
    (updated_at day); the ratings and free-text reviews come from
    ticket_ratings; sla_breached counts the breach events on the dialogs
    assigned to the operator.
    """
    bounds = period_bounds("day", date) if date else None
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        rows = await operator_statistics(session, bounds, summary_only=summary_only)
    return {"operators": rows}


@router.get("/stats/operator/{operator_id}/presence")
async def operator_stats_presence(
    request: Request,
    operator_id: uuid.UUID,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
    period: str = "all",
    date: str = "",
    month: str = "",
) -> dict[str, float]:
    """How long the operator was ACTIVE / LUNCH / BREAK / OFFLINE (owner
    request, 2026-11-20): closed intervals from the presence log plus the
    still-running interval from operators.presence_since. Seconds; the
    period parameter clips the intervals to a day / month (owner,
    2026-11-20: "за смену или за всё время?")."""
    from datetime import date as date_type
    from datetime import timedelta

    db = request.app.state.deps.db
    async with db.session_factory() as session:
        operator = await session.get(Operator, operator_id)
        if operator is None:
            raise ApiError(
                code="NOT_FOUND", message="Оператор не найден", status_code=404
            )
        rng = _period_range(period, date, month)
        now = datetime.now(UTC)
        rows = await session.execute(
            select(
                OperatorPresenceLog.status,
                OperatorPresenceLog.started_at,
                OperatorPresenceLog.ended_at,
            ).where(OperatorPresenceLog.operator_id == operator_id)
        )
        durations = {"ACTIVE": 0.0, "LUNCH": 0.0, "BREAK": 0.0, "OFFLINE": 0.0}

        def clip(started: datetime, ended: datetime) -> tuple[datetime, datetime]:
            low, high = rng if rng is not None else (started, ended)
            return max(started, low), min(ended, high)

        for status, started, ended in rows:
            lo, hi = clip(started, ended)
            durations[status] = durations.get(status, 0.0) + max(
                0.0, (hi - lo).total_seconds()
            )
        if operator.presence_since is not None:
            lo, hi = clip(operator.presence_since, now)
            durations[str(operator.presence_status)] = durations.get(
                str(operator.presence_status), 0.0
            ) + max(0.0, (hi - lo).total_seconds())
        # Owner (2026-11-20): "в среднем или как?" — the UI shows the sum
        # per period plus an average per working day; days = calendar days
        # covered by the (clipped) intervals.
        days: set[date_type] = set()

        def track(lo: datetime, hi: datetime) -> None:
            day = lo.astimezone(MOSCOW).date()
            last = (hi - timedelta(microseconds=1)).astimezone(MOSCOW).date()
            while day <= last:
                days.add(day)
                day += timedelta(days=1)

        for _status, started, ended in rows:
            lo, hi = clip(started, ended)
            if hi > lo:
                track(lo, hi)
    return {
        **{key: round(value) for key, value in durations.items()},
        "days": len(days),
    }


def _period_range(period: str, date: str, month: str) -> tuple[datetime, datetime] | None:
    return period_bounds(period, date or None, month or None)


@router.get("/stats/operator/{operator_id}")
async def operator_stats_detail(
    request: Request,
    operator_id: uuid.UUID,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
    period: str = "all",
    date: str = "",
    month: str = "",
    summary_only: bool = False,
) -> dict[str, object]:
    """One operator's counters for a card period (owner request, 2026-11-20):
    chats closed, average rating + the rating list, SLA breach events."""
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        operator = await session.get(Operator, operator_id)
        if operator is None:
            raise ApiError(
                code="NOT_FOUND", message="Оператор не найден", status_code=404
            )
        rng = _period_range(period, date, month)
        terminal = [TicketStatus.RESOLVED.value, TicketStatus.CLOSED.value]
        chat_base = select(func.count()).select_from(Ticket).where(
            Ticket.assignee_id == operator.id,
            Ticket.status.in_(terminal),
        )
        if rng is not None:
            chat_base = chat_base.where(Ticket.updated_at >= rng[0])
            chat_base = chat_base.where(Ticket.updated_at < rng[1])
        rating_clauses = [TicketRating.operator_id == operator.id]
        if rng is not None:
            rating_clauses.extend([
                TicketRating.created_at >= rng[0],
                TicketRating.created_at < rng[1],
            ])
        chats, ratings_count, average = (await session.execute(
            select(chat_base.scalar_subquery(), func.count(), func.avg(TicketRating.score))
            .select_from(TicketRating).where(*rating_clauses)
        )).one()
        avg = round(float(average), 2) if average is not None else None
        ratings: list[dict[str, object]] = []
        if not summary_only:
            rating_rows = await session.stream(
                select(TicketRating.score, TicketRating.review_text, TicketRating.created_at)
                .where(*rating_clauses).order_by(desc(TicketRating.created_at))
                .execution_options(yield_per=1000)
            )
            ratings = [
                {"score": score, "review": review, "created_at": created_at.isoformat()}
                async for score, review, created_at in rating_rows
            ]
        sla_query = (
            select(TicketStatusHistory.changed_at)
            .join(Ticket, Ticket.id == TicketStatusHistory.ticket_id)
            .where(
                Ticket.assignee_id == operator.id,
                TicketStatusHistory.kind == TicketHistoryKind.SLA_BREACHED.value,
            )
        )
        if rng is not None:
            sla_query = sla_query.where(
                TicketStatusHistory.changed_at >= rng[0],
                TicketStatusHistory.changed_at < rng[1],
            )
        breach_events: list[str] = []
        if summary_only:
            sla_breached = await session.scalar(
                sla_query.with_only_columns(func.count(), maintain_column_froms=True),
            ) or 0
        else:
            sla_rows = await session.stream_scalars(
                sla_query.order_by(desc(TicketStatusHistory.changed_at))
                .execution_options(yield_per=1000)
            )
            breach_events = [changed_at.isoformat() async for changed_at in sla_rows]
            sla_breached = len(breach_events)
    return {
        "chats": chats,
        "avg_rating": avg,
        "ratings_count": ratings_count,
        "ratings": ratings,
        "sla_breached": sla_breached,
        "breach_events": breach_events,
    }


@router.get("/stats/operator/{operator_id}/dialogs")
async def operator_stats_dialogs(
    request: Request,
    operator_id: uuid.UUID,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
    limit: int = 10,
    date: str = "",
    min_score: int | None = None,
    max_score: int | None = None,
) -> dict[str, list[dict[str, object]]]:
    """The operator's closed dialogs for the mini history table (owner,
    2026-11-20): filters by day and by score range, newest first."""
    bounds = period_bounds("day", date) if date else None
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        query = (
            select(Ticket)
            .outerjoin(TicketRating, TicketRating.ticket_id == Ticket.id)
            .where(
                Ticket.assignee_id == operator_id,
                Ticket.status.in_([TicketStatus.RESOLVED.value, TicketStatus.CLOSED.value]),
            )
        )
        if bounds is not None:
            query = query.where(Ticket.updated_at >= bounds[0], Ticket.updated_at < bounds[1])
        if min_score is not None:
            query = query.where(TicketRating.score >= min_score)
        if max_score is not None:
            query = query.where(TicketRating.score <= max_score)
        rows = (
            await session.execute(
                query.add_columns(
                    TicketRating.score, TicketRating.review_text
                ).order_by(desc(Ticket.updated_at)).limit(min(max(limit, 1), 100))
            )
        ).all()
        user_logins = await _user_login_map(
            session, list({ticket.user_id for ticket, _score, _review in rows}),
        )
    return {
        "dialogs": [
            {
                "ticket_id": str(ticket.id),
                "status": str(getattr(ticket.status, "value", ticket.status)),
                "user_login": user_logins.get(ticket.user_id, ""),
                "created_at": ticket.created_at.isoformat(),
                "updated_at": ticket.updated_at.isoformat(),
                "score": score,
                "review": review,
            }
            for ticket, score, review in rows
        ]
    }


@router.get("/stats/ai")
async def ai_stats(
    request: Request,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
    summary_only: bool = False,
) -> dict[str, object]:
    """AI bot satisfaction and handoff counts (owner request, 2026-11-20)."""
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        ratings_count, avg = await rating_summary(session, TicketRating.target == "AI")
        ratings: list[dict[str, object]] = []
        if not summary_only:
            ai_ratings = await session.stream(
                select(TicketRating.score, TicketRating.review_text, TicketRating.created_at)
                .where(TicketRating.target == "AI")
                .order_by(desc(TicketRating.created_at)).execution_options(yield_per=1000)
            )
            ratings = [
                {"score": score, "review": review, "created_at": created_at.isoformat()}
                async for score, review, created_at in ai_ratings
            ]
        terminal = [TicketStatus.RESOLVED.value, TicketStatus.CLOSED.value]
        closed_total, handed_off, closed_handed_off = (await session.execute(select(
            select(func.count()).select_from(Ticket)
            .where(Ticket.status.in_(terminal)).scalar_subquery(),
            select(func.count(func.distinct(AuditLog.entity_id)))
            .select_from(AuditLog)
            .join(Ticket, Ticket.conversation_id == AuditLog.entity_id)
            .where(
                AuditLog.action == "handoff.accepted",
                AuditLog.entity_type == "conversation",
            ).scalar_subquery(),
            select(func.count(func.distinct(AuditLog.entity_id)))
            .select_from(AuditLog)
            .join(Ticket, Ticket.conversation_id == AuditLog.entity_id)
            .where(
                AuditLog.action == "handoff.accepted",
                AuditLog.entity_type == "conversation",
                Ticket.status.in_(terminal),
            ).scalar_subquery(),
        ))).one()
    return {
        "avg_rating": avg,
        "ratings_count": ratings_count,
        "ratings": ratings,
        "chats_closed": closed_total,
        "chats_no_handoff": max(0, closed_total - closed_handed_off),
        "handoffs": handed_off,
    }


@router.get("/stats/total")
async def total_stats(
    request: Request,
    _actor: Annotated[
        Operator, Depends(require_role(OperatorRole.SUPERVISOR, OperatorRole.ADMIN))
    ],
) -> dict[str, object]:
    """Whole-support totals (owner request, 2026-11-23): a third column
    next to the AI bot — every dialog, not just the AI's share."""
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        terminal = [TicketStatus.RESOLVED.value, TicketStatus.CLOSED.value]
        chats_total, chats_closed = (await session.execute(
            select(func.count(), func.count().filter(Ticket.status.in_(terminal)))
            .select_from(Ticket)
        )).one()
        ratings_count, avg = await rating_summary(session)
    return {
        "chats_total": chats_total,
        "chats_open": max(0, chats_total - chats_closed),
        "chats_closed": chats_closed,
        "avg_rating": avg,
        "ratings_count": ratings_count,
    }


class KbWrite(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1)
    folder_id: uuid.UUID | None = None


class KbPatch(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    body: str | None = Field(default=None, min_length=1)
    is_active: bool | None = None
    folder_id: uuid.UUID | None = None
    expected_updated_at: datetime | None = None


class KbLinkWrite(BaseModel):
    target_id: uuid.UUID


class KbVersionRestore(BaseModel):
    expected_updated_at: datetime | None = None


class KbFolderWrite(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    parent_id: uuid.UUID | None = None


async def _operator_name_map(
    session: AsyncSession, operator_ids: set[uuid.UUID]
) -> dict[uuid.UUID, str]:
    if not operator_ids:
        return {}
    rows = await session.scalars(
        select(Operator).where(Operator.id.in_(operator_ids))
    )
    return {
        operator.id: operator.display_name or operator.email.split("@")[0]
        for operator in rows
    }


def _kb_view(
    article: KbArticle,
    names: dict[uuid.UUID, str],
    attachments: list[KbAttachment],
    *,
    lock: KbArticleLock | None = None,
    links: list[uuid.UUID] | None = None,
    actor_id: uuid.UUID | None = None,
) -> dict[str, object]:
    return {
        "article_id": str(article.id),
        "title": article.title,
        "body": article.body,
        "is_active": article.is_active,
        "created_at": article.created_at.isoformat(),
        "folder_id": str(article.folder_id) if article.folder_id else None,
        "updated_at": article.updated_at.isoformat(),
        # Owner (2026-11-25): attribution — who added, who edited last.
        "created_by": names.get(article.created_by) if article.created_by else None,
        "updated_by": names.get(article.updated_by) if article.updated_by else None,
        "deleted_at": article.deleted_at.isoformat() if article.deleted_at else None,
        "deleted_by": names.get(article.deleted_by) if article.deleted_by else None,
        # Owner (2026-11-26): files on the article.
        "attachments": [
            {
                "attachment_id": str(item.id),
                "file_name": item.file_name,
                "mime_type": item.mime_type,
                "size_bytes": item.size_bytes,
            }
            for item in attachments
        ],
        "lock": _kb_lock_view(lock, names, actor_id),
        "links": [str(target) for target in links or []],
    }


def _kb_lock_view(
    lock: KbArticleLock | None, names: dict[uuid.UUID, str],
    actor_id: uuid.UUID | None = None,
) -> dict[str, object] | None:
    if lock is None:
        return None
    return {
        "operator_id": str(lock.operator_id),
        "operator_name": names.get(lock.operator_id),
        "acquired_at": lock.acquired_at.isoformat(),
        "expires_at": lock.expires_at.isoformat(),
        "held_by_me": actor_id is not None and lock.operator_id == actor_id,
    }


async def _kb_views(
    session: AsyncSession, articles: list[KbArticle], actor: Operator,
) -> list[dict[str, object]]:
    ids = {article.id for article in articles}
    repo = KbRepository()
    locks = await repo.active_locks(session, ids)
    links = await repo.links_from(session, ids)
    operator_ids = {
        operator_id
        for article in articles
        for operator_id in (article.created_by, article.updated_by, article.deleted_by)
        if operator_id
    } | {lock.operator_id for lock in locks.values()}
    names = await _operator_name_map(session, operator_ids)
    attachments = await _kb_attachment_map(session, ids)
    return [
        _kb_view(
            article, names, attachments.get(article.id, []),
            lock=locks.get(article.id), links=links.get(article.id, []), actor_id=actor.id,
        )
        for article in articles
    ]


async def _kb_event(
    session: AsyncSession,
    event_type: str,
    actor: Operator,
    *,
    article_id: uuid.UUID | None = None,
    reason: str | None = None,
    lock: dict[str, object] | None = None,
) -> None:
    await OutboxRepository().register(
        session,
        event_type=event_type,
        aggregate_type="kb_article" if article_id else "kb_folder",
        aggregate_id=article_id,
        idempotency_key=f"{event_type}:{article_id}:{uuid.uuid4()}",
        payload={
            "article_id": str(article_id) if article_id else None,
            "actor_id": str(actor.id),
            "actor_name": actor.display_name or actor.email.split("@")[0],
            "reason": reason,
            "lock": lock,
            "at": datetime.now(UTC).isoformat(),
        },
    )


def _kb_lock_holder_message(lock: KbArticleLock, names: dict[uuid.UUID, str]) -> str:
    holder = names.get(lock.operator_id) or "другой оператор"
    since = lock.acquired_at.astimezone(MOSCOW).strftime("%H:%M")
    return f"Заметку редактирует {holder} · с {since}. Дождитесь окончания правки."


async def _kb_require_editable(
    session: AsyncSession, article_id: uuid.UUID, actor: Operator, *, own_lock: bool,
) -> KbArticleLock | None:
    lock = (await KbRepository().active_locks(session, {article_id})).get(article_id)
    if lock is not None and lock.operator_id != actor.id:
        names = await _operator_name_map(session, {lock.operator_id})
        raise ApiError(
            "KB_LOCKED", _kb_lock_holder_message(lock, names), status_code=409,
            details={"lock": _kb_lock_view(lock, names, actor.id)},
        )
    if own_lock and lock is None:
        raise ApiError(
            "KB_LOCK_REQUIRED",
            "Режим правки истёк или не был начат. Нажмите «Править» и сохраните снова — "
            "черновик сохранён на этой странице.",
            status_code=409,
        )
    return lock


def _kb_check_expected(article: KbArticle, expected: datetime | None) -> None:
    if expected is not None and article.updated_at != expected:
        raise ApiError(
            "KB_CONFLICT",
            "Заметка изменена другим оператором после начала правки. "
            "Обновите заметку и перенесите свои изменения.",
            status_code=409,
            details={"updated_at": article.updated_at.isoformat()},
        )


async def _kb_locked_article(session: AsyncSession, article_id: uuid.UUID) -> KbArticle:
    article = await session.get(KbArticle, article_id, with_for_update=True)
    if article is None or article.deleted_at is not None:
        raise ApiError("KB_NOT_FOUND", "Article was not found", status_code=404)
    return article


async def _kb_attachment_map(
    session: AsyncSession, article_ids: set[uuid.UUID]
) -> dict[uuid.UUID, list[KbAttachment]]:
    if not article_ids:
        return {}
    rows = await session.scalars(
        select(KbAttachment).where(KbAttachment.article_id.in_(article_ids))
    )
    grouped: dict[uuid.UUID, list[KbAttachment]] = {}
    for row in rows:
        grouped.setdefault(row.article_id, []).append(row)
    return grouped


def _folder_view(folder: KbFolder) -> dict[str, object]:
    return {
        "folder_id": str(folder.id),
        "name": folder.name,
        "parent_id": str(folder.parent_id) if folder.parent_id else None,
    }


@router.get("/kb/folders")
async def list_kb_folders(
    request: Request,
    _actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        folders = await KbRepository().list_folders(session)
        result: dict[str, object] = {"folders": [_folder_view(folder) for folder in folders]}
    return result


@router.post("/kb/folders", status_code=201)
async def create_kb_folder(
    payload: KbFolderWrite,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        folder = await KbRepository().create_folder(
            session, name=payload.name, parent_id=payload.parent_id
        )
        await _kb_event(session, "kb.folder.changed", actor, reason="created")
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="kb.folder_created", entity_type="kb_folder", entity_id=folder.id,
            details={"name": folder.name},
        ))
        result = _folder_view(folder)
    return result


@router.put("/kb/folders/{folder_id}")
async def rename_kb_folder(
    folder_id: uuid.UUID,
    payload: KbFolderWrite,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        repo = KbRepository()
        folder = await repo.require_folder(session, folder_id)
        parent_id = (
            payload.parent_id if "parent_id" in payload.model_fields_set else folder.parent_id
        )
        await repo.update_folder(session, folder, name=payload.name, parent_id=parent_id)
        await _kb_event(session, "kb.folder.changed", actor, reason="updated")
        result = _folder_view(folder)
    return result


@router.delete("/kb/folders/{folder_id}", status_code=204)
async def delete_kb_folder(
    folder_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> None:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        repo = KbRepository()
        folder = await repo.require_folder(session, folder_id)
        await repo.delete_folder(session, folder)
        await _kb_event(session, "kb.folder.changed", actor, reason="deleted")


@router.get("/kb")
async def list_kb_articles(
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    """The knowledge base reference (owner request, 2026-11-23, plan 8;
    2026-11-25: readable by every operator — they maintain it too)."""
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        articles = await KbRepository().list_all(session)
        views = await _kb_views(session, articles, actor)
    return {"articles": views}


@router.get("/kb/archive")
async def list_kb_archive(
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    """Owner (2026-11-25): 'Недавно удалённые' — restorable for 14 days."""
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        articles = await KbRepository().list_archive(session)
        views = await _kb_views(session, articles, actor)
    return {"articles": views}


@router.get("/kb/{article_id}")
async def get_kb_article(
    article_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        article = await KbRepository().get(session, article_id)
        if article is None:
            raise ApiError("KB_NOT_FOUND", "Article was not found", status_code=404)
        views = await _kb_views(session, [article], actor)
    return views[0]


@router.post("/kb", status_code=201)
async def create_kb_article(
    payload: KbWrite,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    """Owner (2026-11-25): ANY operator can add articles to the base."""
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        article = await KbRepository().create(
            session, title=payload.title, body=payload.body, author=actor,
            folder_id=payload.folder_id,
        )
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="kb.created", entity_type="kb_article", entity_id=article.id,
            details={"title": article.title},
        ))
        await _kb_event(session, "kb.article.updated", actor, article_id=article.id,
                        reason="created")
        names = await _operator_name_map(
            session, {article.created_by} if article.created_by else set()
        )
    return _kb_view(article, names, [], links=[], actor_id=actor.id)


async def _pack_import_bundle(parts: list[tuple[str, bytes]]) -> bytes:
    return await anyio.to_thread.run_sync(pack_import_bundle, parts)


async def _read_upload(file: UploadFile, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while chunk := await file.read(1024 * 1024):
        total += len(chunk)
        if total > limit:
            raise ApiError(
                "FILE_TOO_LARGE",
                f"Файл больше {KB_IMPORT_MAX_ZIP_BYTES // (1024 * 1024)} МБ",
                status_code=413,
                details={"max_size_bytes": KB_IMPORT_MAX_ZIP_BYTES},
            )
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/kb/import")
async def import_kb_pages(
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
    file: Annotated[UploadFile | None, File()] = None,
    assets: Annotated[list[UploadFile] | None, File()] = None,
    paths: Annotated[list[str] | None, Form()] = None,
    dry_run: Annotated[bool, Form()] = True,
    folder_id: Annotated[uuid.UUID | None, Form()] = None,
) -> dict[str, object]:
    """Owner (2026-12-02): Confluence "Export to HTML" (.zip) or a single
    .html page becomes independent articles with folders and attachments.
    A browser-saved page can be a zip of the html plus its *_files folder,
    or a multipart folder upload (`assets` + matching `paths`).
    dry_run=true only parses and previews, nothing is written."""
    uploads = [
        item for item in [file, *(assets or [])] if item is not None and item.filename
    ]
    if not uploads:
        raise ApiError("EMPTY_FILE", "Файл пустой", status_code=422)
    relative = list(paths or [])
    if relative and len(relative) != len(uploads):
        raise ApiError(
            "IMPORT_UNSUPPORTED",
            "Число путей не совпадает с числом файлов папки",
            status_code=422,
        )
    parts: list[tuple[str, bytes]] = []
    total = 0
    for index, upload in enumerate(uploads):
        payload = await _read_upload(upload, KB_IMPORT_MAX_ZIP_BYTES - total)
        total += len(payload)
        if total > KB_IMPORT_MAX_ZIP_BYTES:
            raise ApiError(
                "FILE_TOO_LARGE",
                f"Файл больше {KB_IMPORT_MAX_ZIP_BYTES // (1024 * 1024)} МБ",
                status_code=413,
                details={"max_size_bytes": KB_IMPORT_MAX_ZIP_BYTES},
            )
        fallback = upload.filename or ""
        raw_name = (relative[index] if relative else fallback).replace("\\", "/").strip()
        if relative and not raw_name:
            raise ApiError(
                "IMPORT_UNSUPPORTED", "У файла папки нет относительного пути", status_code=422,
            )
        parts.append((raw_name, payload))
    if len(parts) == 1 and not relative:
        name = parts[0][0]
        data = parts[0][1]
        if not name.lower().endswith((".html", ".htm", ".zip", ".pdf", ".docx")):
            raise ApiError(
                "IMPORT_UNSUPPORTED",
                "Поддерживаются файлы .html, .htm, .zip, .pdf и .docx",
                status_code=422,
            )
        if not data:
            raise ApiError("EMPTY_FILE", "Файл пустой", status_code=422)
        folder_bundle = False
    else:
        html_parts = [
            item for item in parts
            if item[0].lower().endswith((".html", ".htm")) and item[1]
        ]
        if not html_parts:
            raise ApiError(
                "IMPORT_UNSUPPORTED",
                "В выбранной папке нет HTML-страницы",
                status_code=422,
            )
        display = html_parts[0][0].rsplit("/", 1)[-1] or "страница.html"
        name = display if len(html_parts) == 1 else "saved-page.zip"
        data = await _pack_import_bundle(parts)
        folder_bundle = True
    source = KbImportSource(data, "saved-page.zip" if folder_bundle else name)
    plan = await anyio.to_thread.run_sync(source.build_plan)
    if dry_run:
        return {
            "dry_run": True,
            "total": len(plan.pages),
            "warnings": plan.warnings,
            "pages": [
                {
                    "title": page.title,
                    "folder_path": " / ".join(page.folder_path),
                    "attachments": len(page.attachments),
                    "warnings": page.warnings,
                }
                for page in plan.pages
            ],
        }
    db = request.app.state.deps.db
    storage = LocalFileStorage()
    limit_mb = get_settings().max_kb_attachment_mb
    max_attachment_bytes = limit_mb * 1024 * 1024
    is_zip = name.lower().endswith(".zip") and not folder_bundle
    stored_keys: list[str] = []
    root_folder_id: uuid.UUID | None = None
    try:
        async with db.session_factory() as session, session.begin():
            repo = KbRepository()
            if folder_id is not None:
                await repo.require_folder(session, folder_id)
            folder_cache: dict[tuple[str, ...], uuid.UUID | None] = {(): folder_id}
            if is_zip:
                stem = name.rsplit(".", 1)[0] if "." in name else name
                root = await repo.create_folder(
                    session, name=(f"Импорт {stem}").strip()[:120] or "Импорт",
                    parent_id=folder_id,
                )
                root_folder_id = root.id
                folder_cache = {(): root.id}
            used_titles = set((await session.scalars(
                select(func.lower(KbArticle.title)).where(KbArticle.deleted_at.is_(None))
            )).all())

            async def ensure_folder(path: tuple[str, ...]) -> uuid.UUID | None:
                if path in folder_cache:
                    return folder_cache[path]
                parent = await ensure_folder(path[:-1])
                folder = await repo.create_folder(
                    session, name=path[-1][:120] or "Папка", parent_id=parent,
                )
                folder_cache[path] = folder.id
                return folder.id

            warnings = list(plan.warnings)
            created = 0
            skipped = 0
            for page in plan.pages:
                title = unique_import_title(page.title, used_titles)
                body = page.body
                page_warnings = list(page.warnings)
                stored: list[tuple[uuid.UUID, str, str, int, str]] = []
                replacements: dict[int, str] = {}
                for index, item in enumerate(page.attachments):
                    payload = await anyio.to_thread.run_sync(
                        source.read_attachment, item.source_path, max_attachment_bytes,
                    )
                    if not payload:
                        page_warnings.append(
                            f"Вложение «{item.file_name}» пропущено: файл пустой "
                            f"или больше {limit_mb} МБ."
                        )
                        replacements[index] = item.file_name.replace(" ", "_")
                        continue
                    try:
                        key, size = await storage.save_stream(
                            io.BytesIO(payload), max_bytes=max_attachment_bytes,
                        )
                    except FileStorageError as exc:
                        raise ApiError(
                            code="STORAGE_ERROR", message=str(exc), status_code=500,
                        ) from exc
                    stored_keys.append(key)
                    attachment_id = uuid.uuid4()
                    stored.append((
                        attachment_id, item.file_name[:255],
                        guess_attachment_mime(item.file_name), size, key,
                    ))
                    replacements[index] = f"attachment:{attachment_id}"
                body, _ = replace_attachment_tokens(body, replacements)
                body = body.strip()
                if not body:
                    skipped += 1
                    page_warnings.append(
                        f"Страница «{page.title}» пропущена: после очистки не осталось содержимого."
                    )
                    warnings.extend(page_warnings)
                    for entry in stored:
                        await storage.delete(entry[4])
                        stored_keys.remove(entry[4])
                    continue
                page_folder = await ensure_folder(tuple(
                    part.strip()[:120] or "Папка" for part in page.folder_path
                ))
                article = await repo.create(
                    session, title=title, body=body, author=actor, folder_id=page_folder,
                )
                for attachment_id, attachment_name, mime, size, key in stored:
                    session.add(KbAttachment(
                        id=attachment_id, article_id=article.id,
                        file_name=attachment_name, mime_type=mime, size_bytes=size,
                        storage_key=key, created_by=actor.id,
                    ))
                created += 1
                session.add(AuditLog(
                    actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
                    action="kb.created", entity_type="kb_article", entity_id=article.id,
                    details={"title": article.title, "imported_from": name},
                ))
                await _kb_event(session, "kb.article.updated", actor, article_id=article.id,
                                reason="imported")
                warnings.extend(page_warnings)
            if root_folder_id is not None:
                await _kb_event(session, "kb.folder.changed", actor, reason="imported")
                session.add(AuditLog(
                    actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
                    action="kb.imported", entity_type="kb_folder", entity_id=root_folder_id,
                    details={"file": name, "created": created, "skipped": skipped},
                ))
    except BaseException:
        for key in stored_keys:
            with suppress(FileStorageError, OSError):
                await storage.delete(key)
        raise
    return {
        "dry_run": False,
        "created": created,
        "skipped": skipped,
        "warnings": warnings,
        "folder_id": str(root_folder_id) if root_folder_id else None,
    }


@router.put("/kb/{article_id}")
async def update_kb_article(
    article_id: uuid.UUID,
    payload: KbPatch,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    """Text edits require the caller's live edit lock and, when sent, the
    `expected_updated_at` the editor started from (optimistic check).
    Folder-only moves and activity toggles are allowed without a lock
    unless somebody else holds it."""
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        repo = KbRepository()
        article = await _kb_locked_article(session, article_id)
        content_edit = payload.title is not None or payload.body is not None
        await _kb_require_editable(session, article_id, actor, own_lock=content_edit)
        _kb_check_expected(article, payload.expected_updated_at)
        previous = (article.title, article.body, article.folder_id)
        title = payload.title.strip() if payload.title is not None else article.title
        body = payload.body.strip() if payload.body is not None else article.body
        if not title or not body:
            raise ApiError("INVALID_ARTICLE", "Title and body are required", status_code=422)
        folder_id = article.folder_id
        if "folder_id" in payload.model_fields_set:
            if payload.folder_id is not None:
                await repo.require_folder(session, payload.folder_id)
            folder_id = payload.folder_id
        if (title, body) != previous[:2]:
            await repo.push_version(session, article)
        article.title, article.body, article.folder_id = title, body, folder_id
        if payload.is_active is not None:
            article.is_active = payload.is_active
        article.updated_by = actor.id
        article.updated_at = datetime.now(UTC)
        await session.flush()
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="kb.updated", entity_type="kb_article", entity_id=article.id,
            details={"title": article.title},
        ))
        await _kb_event(session, "kb.article.updated", actor, article_id=article.id,
                        reason="updated")
        views = await _kb_views(session, [article], actor)
    return views[0]


@router.post("/kb/{article_id}/lock")
async def lock_kb_article(
    article_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    """Acquire or renew (heartbeat) the edit lock: 10 minutes of inactivity."""
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        await _kb_locked_article(session, article_id)
        lock, acquired = await KbRepository().acquire_lock(session, article_id, actor.id)
        if lock is None:
            await _kb_require_editable(session, article_id, actor, own_lock=False)
            raise ApiError("KB_LOCKED", "Заметку редактирует другой оператор", status_code=409)
        names = await _operator_name_map(session, {actor.id})
        view = _kb_lock_view(lock, names, actor.id)
        if acquired and view is not None:
            await _kb_event(session, "kb.article.locked", actor, article_id=article_id,
                            lock={k: v for k, v in view.items() if k != "held_by_me"})
    assert view is not None
    return view


@router.delete("/kb/{article_id}/lock", status_code=204)
async def unlock_kb_article(
    article_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> None:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        released = await KbRepository().release_lock(session, article_id, actor.id)
        if released:
            await _kb_event(session, "kb.article.unlocked", actor, article_id=article_id)


@router.get("/kb/{article_id}/versions")
async def list_kb_versions(
    article_id: uuid.UUID,
    request: Request,
    _actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        article = await KbRepository().get(session, article_id)
        if article is None:
            raise ApiError("KB_NOT_FOUND", "Article was not found", status_code=404)
        versions = await KbRepository().list_versions(session, article_id)
        names = await _operator_name_map(
            session, {v.author_id for v in versions if v.author_id}
        )
    return {
        "versions": [
            {
                "version_id": str(version.id),
                "title": version.title,
                "body": version.body,
                "folder_id": str(version.folder_id) if version.folder_id else None,
                "author_name": names.get(version.author_id) if version.author_id else None,
                "created_at": version.created_at.isoformat(),
            }
            for version in versions
        ]
    }


@router.post("/kb/{article_id}/versions/{version_id}/restore")
async def restore_kb_version(
    article_id: uuid.UUID,
    version_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
    payload: KbVersionRestore | None = None,
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        repo = KbRepository()
        article = await _kb_locked_article(session, article_id)
        await _kb_require_editable(session, article_id, actor, own_lock=False)
        _kb_check_expected(article, payload.expected_updated_at if payload else None)
        version = await repo.get_version(session, article_id, version_id)
        duplicate = await session.scalar(
            select(KbArticle.id).where(
                KbArticle.id != article_id,
                KbArticle.deleted_at.is_(None),
                func.lower(KbArticle.title) == version.title.lower(),
            )
        )
        if duplicate is not None:
            raise ApiError(
                "KB_TITLE_TAKEN",
                "Заметка с названием этой версии уже существует. Переименуйте её и повторите.",
                status_code=409,
            )
        title, body, folder_id = version.title, version.body, version.folder_id
        if folder_id is not None and await session.get(KbFolder, folder_id) is None:
            folder_id = article.folder_id
        restored_at = version.created_at
        await session.delete(version)
        await session.flush()
        await repo.push_version(session, article)
        article.title, article.body, article.folder_id = title, body, folder_id
        article.updated_by = actor.id
        article.updated_at = datetime.now(UTC)
        await session.flush()
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="kb.version_restored", entity_type="kb_article", entity_id=article.id,
            details={"title": article.title, "version_created_at": restored_at.isoformat()},
        ))
        await _kb_event(session, "kb.article.updated", actor, article_id=article.id,
                        reason="version_restored")
        views = await _kb_views(session, [article], actor)
    return views[0]


@router.post("/kb/{article_id}/links", status_code=201)
async def add_kb_link(
    article_id: uuid.UUID,
    payload: KbLinkWrite,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        repo = KbRepository()
        source = await repo.get(session, article_id)
        target = await repo.get(session, payload.target_id)
        if source is None or source.deleted_at is not None:
            raise ApiError("KB_NOT_FOUND", "Article was not found", status_code=404)
        if target is None or target.deleted_at is not None:
            raise ApiError("KB_NOT_FOUND", "Заметка назначения не найдена", status_code=404)
        created = await repo.add_link(session, source, target, actor)
        if created:
            session.add(AuditLog(
                actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
                action="kb.link_added", entity_type="kb_article", entity_id=source.id,
                details={"title": source.title, "target_id": str(target.id)},
            ))
            await _kb_event(session, "kb.article.updated", actor, article_id=source.id,
                            reason="link_added")
        links = await repo.links_from(session, {source.id})
    return {
        "article_id": str(article_id),
        "links": [str(item) for item in links.get(source.id, [])],
        "created": created,
    }


@router.delete("/kb/{article_id}/links/{target_id}")
async def remove_kb_link(
    article_id: uuid.UUID,
    target_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        repo = KbRepository()
        source = await repo.get(session, article_id)
        if source is None:
            raise ApiError("KB_NOT_FOUND", "Article was not found", status_code=404)
        removed = await repo.remove_link(session, article_id, target_id)
        if not removed:
            raise ApiError(
                "KB_LINK_NOT_FOUND",
                "Такой отдельной связи нет. Если ссылка написана в тексте заметки, "
                "удалите её в редакторе.",
                status_code=404,
            )
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="kb.link_removed", entity_type="kb_article", entity_id=article_id,
            details={"title": source.title, "target_id": str(target_id)},
        ))
        await _kb_event(session, "kb.article.updated", actor, article_id=article_id,
                        reason="link_removed")
        links = await repo.links_from(session, {article_id})
    return {"article_id": str(article_id), "links": [str(i) for i in links.get(article_id, [])]}


@router.delete("/kb/{article_id}", status_code=204)
async def delete_kb_article(
    article_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> None:
    """Owner (2026-11-25): soft delete — the article sits in the archive
    for 14 days, then the worker purges it. Anyone can delete; restoring
    is always possible from 'Недавно удалённые'."""
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        article = await KbRepository().get(session, article_id)
        if article is None or article.deleted_at is not None:
            raise ApiError("KB_NOT_FOUND", "Article was not found", status_code=404)
        await _kb_require_editable(session, article_id, actor, own_lock=False)
        await KbRepository().soft_delete(session, article, actor)
        await KbRepository().drop_lock(session, article_id)
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="kb.deleted", entity_type="kb_article", entity_id=article_id,
            details={"title": article.title},
        ))
        await _kb_event(session, "kb.article.deleted", actor, article_id=article_id)


@router.post("/kb/{article_id}/restore")
async def restore_kb_article(
    article_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        article = await KbRepository().get(session, article_id)
        if article is None or article.deleted_at is None:
            raise ApiError("KB_NOT_FOUND", "Article is not in the archive", status_code=404)
        await KbRepository().restore(session, article)
        session.add(AuditLog(
            actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
            action="kb.restored", entity_type="kb_article", entity_id=article_id,
            details={"title": article.title},
        ))
        await _kb_event(session, "kb.article.restored", actor, article_id=article_id)
        views = await _kb_views(session, [article], actor)
    return views[0]


@router.post("/kb/{article_id}/attachments")
async def upload_kb_attachment(
    article_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
    file: Annotated[UploadFile, File(...)],
) -> dict[str, object]:
    """Owner (2026-11-26): files on KB articles — standalone chips and
    inline images via `attachment:<id>` markers in the body."""
    limit_mb = get_settings().max_kb_attachment_mb
    max_bytes = limit_mb * 1024 * 1024

    def too_large() -> ApiError:
        return ApiError(
            code="FILE_TOO_LARGE",
            message=f"Размер файла превышает {limit_mb} МиБ",
            status_code=413,
            details={"max_size_bytes": max_bytes},
        )

    if file.size is not None and file.size > max_bytes:
        raise too_large()
    if file.size == 0:
        raise ApiError(code="EMPTY_FILE", message="Файл пустой", status_code=422)
    deps = request.app.state.deps
    storage = LocalFileStorage()
    storage_key: str | None = None
    try:
        async with deps.db.session_factory() as session, session.begin():
            article = await KbRepository().get(session, article_id)
            if article is None or article.deleted_at is not None:
                raise ApiError("KB_NOT_FOUND", "Article was not found", status_code=404)
            try:
                storage_key, size_bytes = await storage.save_stream(file.file, max_bytes=max_bytes)
            except FileTooLargeError as exc:
                raise too_large() from exc
            except FileStorageError as exc:
                raise ApiError(
                    code="STORAGE_ERROR", message=str(exc), status_code=500
                ) from exc
            if not size_bytes:
                raise ApiError(code="EMPTY_FILE", message="Файл пустой", status_code=422)
            attachment = KbAttachment(
                article_id=article.id,
                file_name=(file.filename or "file")[:255],
                mime_type=(file.content_type or "application/octet-stream")[:100],
                size_bytes=size_bytes,
                storage_key=storage_key,
                created_by=actor.id,
            )
            session.add(attachment)
            await session.flush()
            session.add(AuditLog(
                actor_type=AuditActorType.OPERATOR, actor_id=actor.id,
                action="kb.attachment_added", entity_type="kb_article",
                entity_id=article.id,
                details={"file_name": attachment.file_name},
            ))
            await _kb_event(session, "kb.article.updated", actor, article_id=article.id,
                            reason="attachment_added")
    except BaseException:
        if storage_key is not None:
            with suppress(FileStorageError, OSError):
                await storage.delete(storage_key)
        raise
    return {
        "attachment_id": str(attachment.id),
        "file_name": attachment.file_name,
        "mime_type": attachment.mime_type,
        "size_bytes": attachment.size_bytes,
    }


@router.get("/kb/attachments/{attachment_id}/file")
async def download_kb_attachment(
    attachment_id: uuid.UUID,
    request: Request,
    _actor: Annotated[Operator, Depends(require_operator)],
) -> Response:
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        attachment = await session.get(KbAttachment, attachment_id)
        if attachment is None:
            raise ApiError("NOT_FOUND", "Attachment not found", status_code=404)
        try:
            content = await LocalFileStorage().open(attachment.storage_key)
        except FileStorageError as exc:
            raise ApiError(
                code="STORAGE_ERROR", message="Файл не найден", status_code=404
            ) from exc
    quoted = quote(attachment.file_name)
    return Response(
        content=content,
        media_type=attachment.mime_type,
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quoted}"
        },
    )


@router.delete("/kb/attachments/{attachment_id}", status_code=204)
async def delete_kb_attachment(
    attachment_id: uuid.UUID,
    request: Request,
    actor: Annotated[Operator, Depends(require_operator)],
) -> None:
    db = request.app.state.deps.db
    async with db.session_factory() as session, session.begin():
        await KbRepository().delete_attachment(session, attachment_id)


@router.get("/kb/{article_id}/history")
async def kb_article_history(
    article_id: uuid.UUID,
    request: Request,
    _actor: Annotated[Operator, Depends(require_operator)],
) -> dict[str, object]:
    """Owner (2026-11-26): the KB article's life story — who created,
    edited, deleted and restored it, and when (from the audit log)."""
    db = request.app.state.deps.db
    async with db.session_factory() as session:
        rows = await session.scalars(
            select(AuditLog)
            .where(
                AuditLog.entity_type == "kb_article",
                AuditLog.entity_id == article_id,
            )
            .order_by(AuditLog.created_at)
        )
        events = list(rows)
        names = await _operator_name_map(
            session, {event.actor_id for event in events if event.actor_id}
        )
    action_labels = {
        "kb.created": "Создана",
        "kb.updated": "Изменена",
        "kb.deleted": "Удалена",
        "kb.restored": "Восстановлена",
        "kb.version_restored": "Восстановлена версия",
    }
    return {
        "events": [
            {
                "action": action_labels.get(event.action, event.action),
                "actor_name": names.get(event.actor_id) if event.actor_id else None,
                "created_at": event.created_at.isoformat(),
                "title": (event.details or {}).get("title"),
            }
            for event in events
        ],
    }
