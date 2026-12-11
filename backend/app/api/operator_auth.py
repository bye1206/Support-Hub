"""Operator session endpoint (D-047): the only place domain passwords travel.

HTTP Basic with the corporate login/password is accepted HERE ONLY; LDAP
validates it once (app/auth/ldap.py) and every later REST/WS call uses a
random session token (Redis, TTL). The frontend never stores the password.
Failures are rate-limited per client IP (X-Forwarded-For only when trusted).
"""

import base64
import hmac
import json
import logging
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, Request
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.ldap import (
    LdapAuthenticator,
    LdapAuthFailed,
    LdapIdentity,
    LdapUnavailableError,
)
from app.auth.operators import require_operator
from app.auth.sessions import OperatorSessions
from app.config import get_settings
from app.errors import ApiError
from app.models import (
    AuditActorType,
    Operator,
    OperatorPresenceLog,
    OperatorRole,
    PresenceStatus,
    Ticket,
)
from app.repositories.operators import OperatorRepository
from app.repositories.ratings import TicketRatingRepository
from app.services._tx import unit_of_work
from app.services.audit import AuditService
from app.services.operator_presence_guard import (
    PREFIX,
    activate,
    activity,
    overdue,
    state,
    transition_offline,
)
from app.services.tickets import TicketService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/operator", tags=["operator-auth"])

_ROLE_RANK = {
    OperatorRole.OPERATOR: 0,
    OperatorRole.SUPERVISOR: 1,
    OperatorRole.ADMIN: 2,
}


def _role_rank(role: OperatorRole) -> int:
    return _ROLE_RANK[role]


class PresenceIn(BaseModel):
    status: str = Field(pattern="^(ACTIVE|LUNCH|BREAK|OFFLINE)$")


class ActivityIn(BaseModel):
    activity: bool = False


def _basic_credentials(authorization: str | None) -> tuple[str, str]:
    if not authorization or not authorization.lower().startswith("basic "):
        raise ApiError(
            code="OPERATOR_UNAUTHORIZED",
            message="HTTP Basic credentials are required",
            status_code=401,
        )
    try:
        # UTF-8 on purpose: domain passwords may contain non-Latin letters.
        raw = base64.b64decode(authorization.split(" ", 1)[1]).decode("utf-8")
    except Exception as exc:  # noqa: BLE001 - malformed header
        raise ApiError(
            code="OPERATOR_UNAUTHORIZED",
            message="Malformed Basic credentials",
            status_code=401,
        ) from exc
    login, _, password = raw.partition(":")
    if not login or not password:
        raise ApiError(
            code="OPERATOR_UNAUTHORIZED",
            message="Malformed Basic credentials",
            status_code=401,
        )
    return login, password


async def _resolve_identity(
    authenticator: LdapAuthenticator,
    login: str,
    password: str,
    settings: Any,
) -> LdapIdentity:
    """Dev seam: with LDAP/Keycloak off, the shared dev token acts as the
    "domain password" so the UI keeps ONE login code path everywhere."""
    if (
        not settings.ldap_enabled
        and not settings.keycloak_issuer_url
        and hmac.compare_digest(password, settings.operator_dev_token)
    ):
        return LdapIdentity(
            login=login,
            email=f"{login}@local.test".lower(),
            display_name=login,
            is_operator=True,
            is_admin=True,
            is_supervisor=True,
            source="dev",
        )
    try:
        return await authenticator.check_credentials(login, password)
    except LdapAuthFailed as exc:
        authenticator.rate_limiter.record_failure(login)
        # Owner (2026-11-23): the exact reason (expired password, disabled
        # account, wrong group) must reach the sign-in form — the generic
        # message made failed logins undiagnosable.
        logger.warning("Sign-in failed for %s: %s", login, exc)
        raise ApiError(
            code="OPERATOR_UNAUTHORIZED",
            message=f"Не удалось войти: {exc}",
            status_code=401,
        ) from exc
    except LdapUnavailableError as exc:
        # Fail-closed: AD trouble is an infrastructure failure; details go
        # to the log, the caller gets a neutral 503.
        logger.warning("LDAP unavailable during sign-in: %s", exc)
        raise ApiError(
            code="OPERATOR_AUTH_UNAVAILABLE",
            message="Authentication backend is unavailable",
            status_code=503,
        ) from exc


@router.post("/auth/session", status_code=201)
async def create_session(
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
) -> dict[str, Any]:
    """Exchange corporate login/password (Basic) for a session token."""
    settings = get_settings()
    deps = request.app.state.deps
    authenticator: LdapAuthenticator = deps.ldap or LdapAuthenticator(settings)

    login, password = _basic_credentials(authorization)
    # Rate limit per LOGIN (not per IP): reliable behind nginx without
    # trusting X-Forwarded-For; brute force of one account gets throttled.
    if authenticator.rate_limiter.is_limited(login):
        raise ApiError(
            code="AUTH_RATE_LIMITED",
            message="Too many failed attempts. Try later.",
            status_code=403,
        )
    identity = await _resolve_identity(authenticator, login, password, settings)

    # LDAP groups can only PROMOTE (D-048): admin group -> ADMIN, supervisor
    # group -> SUPERVISOR, otherwise no change below the current role. Roles
    # granted in the admin panel survive every login; demotion happens only
    # in the panel (multiple DNs per group are allowed, ';'-separated).
    role = (
        OperatorRole.ADMIN
        if identity.is_admin
        else OperatorRole.SUPERVISOR
        if identity.is_supervisor
        else OperatorRole.OPERATOR
    )
    async with deps.db.session_factory() as session:
        async with unit_of_work(session):
            repository = OperatorRepository()
            is_new = await repository.get_by_email(session, identity.email) is None
            operator = await repository.get_or_create_by_email(
                session, email=identity.email, display_name=identity.display_name,
            )
    async with deps.redis.lock(PREFIX + str(operator.id) + ":lock"):
        async with deps.db.session_factory() as session:
            async with unit_of_work(session):
                current = await session.scalar(
                    select(Operator).where(Operator.id == operator.id).with_for_update()
                    .execution_options(populate_existing=True)
                )
                if current is None:
                    raise ApiError(
                        code="OPERATOR_UNAUTHORIZED", message="Unknown operator", status_code=401
                    )
                if _role_rank(role) > _role_rank(current.role):
                    current.role = role
                if identity.display_name and current.display_name != identity.display_name:
                    current.display_name = identity.display_name
                if is_new or current.presence_status != PresenceStatus.ACTIVE:
                    await OperatorRepository().set_presence(
                        session, current.id, status=PresenceStatus.OFFLINE
                    )
                await AuditService().log(
                    session, actor_type=AuditActorType.OPERATOR, action="operator.signed_in",
                    entity_type="operator", entity_id=current.id, actor_id=current.id,
                    details={"source": identity.source, "role": str(current.role)},
                )
        sessions = OperatorSessions(deps.redis, settings.auth_session_ttl_seconds)
        token = await sessions.create(current)
    operator = current
    return {
        "session_token": token,
        "operator": {
            "operator_id": str(operator.id),
            "email": operator.email,
            "display_name": operator.display_name or operator.email,
            "role": str(operator.role),
        },
        "expires_in": settings.auth_session_ttl_seconds,
    }


@router.post("/logout")
async def logout(
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
) -> dict[str, bool]:
    """Revoke the session token and set presence OFFLINE (owner request)."""
    deps = request.app.state.deps
    settings = get_settings()
    token = authorization.removeprefix("Bearer ").strip() if authorization else ""
    if not token:
        raise ApiError(
            code="OPERATOR_UNAUTHORIZED",
            message="Session token is required",
            status_code=401,
        )
    operator_sessions = OperatorSessions(deps.redis, settings.auth_session_ttl_seconds)
    record = await operator_sessions.resolve(token)
    if record is None:
        raise ApiError(
            code="OPERATOR_UNAUTHORIZED",
            message="Invalid or expired session",
            status_code=401,
        )
    async with deps.redis.lock(PREFIX + str(record.operator_id) + ":lock"):
        if await operator_sessions.resolve(token) is None:
            raise ApiError(code="OPERATOR_UNAUTHORIZED", message="Invalid session", status_code=401)
        other_count = await operator_sessions.other_count(record.operator_id, token)
        await operator_sessions.revoke(token)
        async with deps.db.session_factory() as session:
            async with unit_of_work(session):
                operator = await session.scalar(
                    select(Operator).where(Operator.id == record.operator_id).with_for_update()
                    .execution_options(populate_existing=True)
                )
                if operator is not None and other_count == 0:
                    await apply_presence(session, operator, PresenceStatus.OFFLINE)
                await AuditService().log(
                    session, actor_type=AuditActorType.OPERATOR,
                    action="operator.signed_out", entity_type="operator",
                    entity_id=record.operator_id, actor_id=record.operator_id,
                )
    await publish_presence_changed(deps)
    return {"ok": True}


async def _validate_locked_token(deps: Any, operator_id: Any, authorization: str | None) -> str:
    token = authorization.removeprefix("Bearer ").strip() if authorization else ""
    settings = get_settings()
    if not token:
        raise ApiError(code="OPERATOR_UNAUTHORIZED", message="Session required", status_code=401)
    record = await OperatorSessions(deps.redis, settings.auth_session_ttl_seconds).resolve(token)
    if record is not None and record.operator_id == operator_id:
        return token
    if (
        not settings.ldap_enabled and not settings.keycloak_issuer_url
        and hmac.compare_digest(token, settings.operator_dev_token)
    ):
        return token
    raise ApiError(code="OPERATOR_UNAUTHORIZED", message="Session required", status_code=401)


@router.post("/auth/activity")
async def record_activity(
    payload: ActivityIn,
    request: Request,
    operator: Annotated[Operator, Depends(require_operator)],
    authorization: Annotated[str | None, Header()] = None,
) -> dict[str, Any]:
    deps = request.app.state.deps
    async with deps.redis.lock(PREFIX + str(operator.id) + ":lock"):
        await _validate_locked_token(deps, operator.id, authorization)
        expired = False
        async with deps.db.session_factory() as session:
            async with unit_of_work(session):
                current = await session.scalar(
                    select(Operator).where(Operator.id == operator.id).with_for_update()
                    .execution_options(populate_existing=True)
                )
                if current is None or not current.is_active:
                    raise ApiError(
                        code="OPERATOR_UNAUTHORIZED", message="Unknown operator", status_code=401
                    )
                if current.presence_status == PresenceStatus.ACTIVE:
                    last, disconnected, count, now = await state(deps.redis, operator.id, "read")
                    reason = overdue(last, disconnected, count, now)
                    if reason is not None:
                        await transition_offline(session, deps.redis, current, reason)
                        expired = True
                    elif not last:
                        try:
                            await activate(deps.redis, operator.id, only_if_missing=True)
                        except RuntimeError as exc:
                            raise ApiError(
                                code="PRESENCE_UNAVAILABLE", message="Presence guard unavailable",
                                status_code=503,
                            ) from exc
                if not expired:
                    result = await activity(deps.redis, current, deliberate=payload.activity)
        if expired:
            await publish_presence_changed(deps)
            raise ApiError(
                code="OPERATOR_UNAUTHORIZED", message="Session expired due to inactivity",
                status_code=401,
            )
        return result


@router.post("/presence")
async def update_presence(
    payload: PresenceIn,
    operator: Annotated[Operator, Depends(require_operator)],
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
) -> dict[str, str]:
    """Switch the operator's own status (ACTIVE/LUNCH/BREAK/OFFLINE).

    Owner rule: leaving ACTIVE releases the operator's active chats back to
    the queue (HIGH priority, auto-routed to free operators)."""
    deps = request.app.state.deps
    async with deps.redis.lock(PREFIX + str(operator.id) + ":lock"):
        await _validate_locked_token(deps, operator.id, authorization)
        expired = False
        async with deps.db.session_factory() as session:
            async with unit_of_work(session):
                current = await session.scalar(
                    select(Operator).where(Operator.id == operator.id).with_for_update()
                    .execution_options(populate_existing=True)
                )
                if current is None:
                    raise ApiError(
                        code="OPERATOR_UNAUTHORIZED", message="Unknown operator", status_code=401
                    )
                if current.presence_status == PresenceStatus.ACTIVE:
                    last, disconnected, count, now = await state(deps.redis, operator.id, "read")
                    reason = overdue(last, disconnected, count, now)
                    if reason:
                        await transition_offline(session, deps.redis, current, reason)
                        expired = True
                    elif not last:
                        try:
                            await activate(deps.redis, operator.id, only_if_missing=True)
                        except RuntimeError as exc:
                            raise ApiError(
                                code="PRESENCE_UNAVAILABLE", message="Presence guard unavailable",
                                status_code=503,
                            ) from exc
                if not expired:
                    await AuditService().log(
                        session, actor_type=AuditActorType.OPERATOR,
                        action="operator.presence_changed", entity_type="operator",
                        entity_id=operator.id, actor_id=operator.id,
                        details={"to": payload.status},
                    )
                    was_active = current.presence_status == PresenceStatus.ACTIVE
                    await apply_presence(session, current, PresenceStatus(payload.status))
                    if payload.status == "ACTIVE" and not was_active:
                        await activate(deps.redis, operator.id)
        await publish_presence_changed(deps)
        if expired:
            raise ApiError(
                code="OPERATOR_UNAUTHORIZED", message="Session expired due to inactivity",
                status_code=401,
            )
    return {"status": payload.status}


async def apply_presence(
    session: AsyncSession, operator: Operator, status: PresenceStatus
) -> None:
    """Switch presence inside the caller's transaction (own or admin change).

    Owner rule: leaving ACTIVE releases the operator's active chats back to
    the queue (HIGH priority, auto-routed to free operators)."""
    was_active = operator.presence_status == PresenceStatus.ACTIVE
    became_active = status == PresenceStatus.ACTIVE and not was_active
    # Owner request (2026-11-20): write the finished interval into
    # the presence log so the stats card can sum ACTIVE/LUNCH/BREAK.
    session.add(
        OperatorPresenceLog(
            operator_id=operator.id,
            status=str(operator.presence_status),
            started_at=operator.presence_since,
            ended_at=datetime.now(UTC),
        )
    )
    await OperatorRepository().set_presence(session, operator.id, status=status)
    if was_active and status != PresenceStatus.ACTIVE:
        await TicketService().release_operator_tickets(session, operator.id)
    elif became_active:
        # Owner bug report (2026-11-23): with every operator offline
        # a new chat lands unassigned and stays there when the only
        # operator goes ACTIVE. Going active now sweeps the queue.
        routed = await TicketService().route_unassigned(session)
        if routed:
            logger.info(
                "Presence ACTIVE sweep: routed %s unassigned ticket(s)",
                routed,
            )


async def publish_presence_changed(deps: Any) -> None:
    try:
        await deps.redis.publish_event(json.dumps({"type": "tickets.changed"}))
    except Exception:  # noqa: BLE001 - redis trouble must not break the API
        pass


@router.get("/team")
async def team_overview(
    operator: Annotated[Operator, Depends(require_operator)],
    request: Request,
) -> dict[str, Any]:
    """Presence + active ticket counts of every active operator (team panel)."""
    deps = request.app.state.deps
    async with deps.db.session_factory() as session:
        operators = await OperatorRepository().team_overview(session)
        load = (
            select(Ticket.assignee_id.label("assignee_id"), func.count().label("load"))
            .where(
                Ticket.assignee_id.is_not(None),
                Ticket.status.not_in(("RESOLVED", "CLOSED")),
            )
            .group_by(Ticket.assignee_id)
            .subquery()
        )
        counts = dict(
            (await session.execute(select(load.c.assignee_id, load.c.load))).all()
        )
        # Owner request (2026-11-20): the golden-crown rating next to the
        # operator's profile in the team panel.
        averages = await TicketRatingRepository().avg_by_operators(
            session, {member.id for member in operators}
        )
    return {
        "team": [
            {
                "operator_id": str(member.id),
                "display_name": member.display_name,
                "email": member.email,
                "presence_status": str(member.presence_status),
                "presence_since": member.presence_since.isoformat(),
                "open_tickets": int(counts.get(member.id, 0)),
                "max_active_tickets": member.max_active_tickets,
                "avg_rating": (
                    round(averages[member.id], 2) if member.id in averages else None
                ),
            }
            for member in operators
        ]
    }
