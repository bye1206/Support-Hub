"""Workspace WebSocket: realtime events for operator clients (docs/06 §7).

Auth (D-047): LDAP session token via `?token=` (the browser WebSocket API
cannot set headers); dev bearer token still works in local mode. Transport:
Redis pub/sub channel `support_hub:events` - events are published by the
outbox dispatcher AFTER commit (at-least-once), clients reconcile missed
updates over REST on reconnect (docs/06 §7).

Keycloak OIDC (Q-09) remains a future option: replace the token check only.
"""

import asyncio
import hashlib
import hmac
import json
import logging
import uuid
from typing import Any, cast

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from redis.exceptions import RedisError
from sqlalchemy import select
from starlette.websockets import WebSocketState

from app.auth.sessions import OperatorSessions
from app.config import get_settings
from app.infra.redis_client import EVENTS_CHANNEL
from app.models import Operator, PresenceStatus
from app.services._tx import unit_of_work
from app.services.operator_presence_guard import (
    PREFIX,
    activate,
    overdue,
    renew_lease,
    state,
    transition_offline,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["ws"])

KEEPALIVE_SECONDS = 20.0
IDENTITY_CACHE_SECONDS = 20.0
PERSONAL_EVENTS = {
    "notifications.changed", "specialist.invited", "specialist.left", "operator.changed",
    "operator.alert", "operator.idle_warning",
}
AUTH_TIMEOUT_SECONDS = 2.0
REDIS_RETRY_DELAYS = (1.0, 2.0, 5.0, 30.0)
REDIS_RETRY_BUDGET_SECONDS = 60.0
WS_CLOSE_GOING_AWAY = 1001


def _role_names(operator: Operator) -> tuple[str, ...]:
    role = operator.role
    return (role.value,) if hasattr(role, "value") else (str(role),)


async def _resolve_identity(
    token: str | None, deps: Any,
) -> tuple[bool, uuid.UUID | None, tuple[str, ...], bool]:
    settings = get_settings()
    if token is None or settings.keycloak_issuer_url:
        return False, None, (), False
    if not settings.ldap_enabled and hmac.compare_digest(token, settings.operator_dev_token):
        return True, None, (), True
    sessions = OperatorSessions(deps.redis, settings.auth_session_ttl_seconds)
    record = await sessions.resolve(token)
    if record is None:
        return False, None, (), False
    async with deps.db.session_factory() as session:
        operator = await session.get(Operator, record.operator_id)
    if operator is None:
        return False, None, (), False
    if not operator.is_active:
        return False, operator.id, _role_names(operator), False
    return True, operator.id, _role_names(operator), True


async def _identity(token: str | None, deps: Any) -> tuple[bool, uuid.UUID | None]:
    try:
        authorized, operator_id, _, _ = await asyncio.wait_for(
            _resolve_identity(token, deps), timeout=AUTH_TIMEOUT_SECONDS,
        )
    except Exception:
        return False, None
    if not authorized:
        return False, None
    return True, operator_id


_IdentityCache = tuple[uuid.UUID | None, tuple[str, ...], bool, float]


def _cached_identity(websocket: WebSocket) -> _IdentityCache | None:
    cached = getattr(websocket, "identity_cache", None)
    if not isinstance(cached, tuple) or len(cached) != 4:
        return None
    return cast(_IdentityCache, cached)


def _store_identity(
    websocket: WebSocket,
    operator_id: uuid.UUID | None,
    roles: tuple[str, ...],
    is_active: bool,
    checked_at: float,
) -> None:
    cast(Any, websocket).identity_cache = (operator_id, roles, is_active, checked_at)


async def _refresh_identity(
    websocket: WebSocket, token: str | None, deps: Any,
) -> tuple[bool, uuid.UUID | None]:
    try:
        authorized, operator_id, roles, is_active = await asyncio.wait_for(
            _resolve_identity(token, deps), timeout=AUTH_TIMEOUT_SECONDS,
        )
    except Exception:
        authorized, operator_id, roles, is_active = False, None, (), False
    _store_identity(
        websocket, operator_id, roles, is_active, asyncio.get_running_loop().time(),
    )
    if not authorized or not is_active:
        return False, None
    return True, operator_id


async def _authorized(token: str | None, deps: Any) -> bool:
    authorized, _ = await _identity(token, deps)
    return authorized


def _socket_open(websocket: WebSocket) -> bool:
    return (
        websocket.client_state == WebSocketState.CONNECTED
        and websocket.application_state == WebSocketState.CONNECTED
    )


async def _close_gone(websocket: WebSocket) -> None:
    try:
        if websocket.application_state == WebSocketState.CONNECTED:
            await websocket.close(code=WS_CLOSE_GOING_AWAY)
    except Exception:
        logger.info("Workspace socket already closed")


async def _register_lease(
    deps: Any, operator_id: uuid.UUID, token: str | None, socket_id: str
) -> bool:
    from app.api.operator_auth import publish_presence_changed

    expired = False
    async with deps.redis.lock(PREFIX + str(operator_id) + ":lock"):
        valid, current_id = await _identity(token, deps)
        if not valid or current_id != operator_id:
            return False
        async with deps.db.session_factory() as session:
            async with unit_of_work(session):
                operator = await session.scalar(
                    select(Operator).where(Operator.id == operator_id).with_for_update()
                    .execution_options(populate_existing=True)
                )
                if operator is None or not operator.is_active:
                    return False
                if operator.presence_status == PresenceStatus.ACTIVE:
                    last, disconnected, count, now = await state(
                        deps.redis, operator_id, "read"
                    )
                    reason = overdue(last, disconnected, count, now)
                    if reason is not None:
                        await transition_offline(session, deps.redis, operator, reason)
                        expired = True
                    elif not last:
                        await activate(deps.redis, operator_id, only_if_missing=True)
            if not expired:
                await state(deps.redis, operator_id, "connect", socket_id)
        if expired:
            await publish_presence_changed(deps)
    return not expired


async def _maintain_lease(
    deps: Any, operator_id: uuid.UUID, token: str | None, socket_id: str
) -> bool:
    async with deps.redis.lock(PREFIX + str(operator_id) + ":lock"):
        valid, current_id = await _identity(token, deps)
        if not valid or current_id != operator_id:
            return False
        last, disconnected, count, now = await state(deps.redis, operator_id, "read")
        if last and not overdue(last, disconnected, count, now):
            if await renew_lease(deps.redis, operator_id, socket_id):
                return True
    return await _register_lease(deps, operator_id, token, socket_id)


async def _resubscribe(deps: Any, pubsub: Any) -> Any:
    fresh = deps.redis.pubsub()
    try:
        await fresh.subscribe(EVENTS_CHANNEL)
    except BaseException:
        try:
            await fresh.aclose()
        except Exception:
            logger.warning("Workspace pubsub close failed")
        raise
    if fresh is not pubsub:
        try:
            await pubsub.aclose()
        except Exception:
            logger.warning("Workspace pubsub close failed")
    return fresh


@router.websocket("/ws")
async def workspace_ws(websocket: WebSocket, token: str | None = Query(default=None)) -> None:
    authorized, operator_id = await _refresh_identity(
        websocket, token, websocket.app.state.deps,
    )
    if not authorized:
        # 1008: policy violation (unauthorized) per RFC 6455.
        await websocket.close(code=1008)
        return
    await websocket.accept()

    deps = websocket.app.state.deps
    socket_id = hashlib.sha256((token or "").encode()).hexdigest() + ":" + uuid.uuid4().hex
    if operator_id is not None:
        try:
            if not await _register_lease(deps, operator_id, token, socket_id):
                await websocket.close(code=1008)
                return
        except Exception:
            await _close_gone(websocket)
            return
    pubsub = deps.redis.pubsub()
    try:
        await pubsub.subscribe(EVENTS_CHANNEL)
        await websocket.send_text(json.dumps({"type": "ready"}))
    except BaseException:
        await pubsub.aclose()
        if operator_id is not None:
            async with deps.redis.lock(PREFIX + str(operator_id) + ":lock"):
                await state(deps.redis, operator_id, "disconnect", socket_id)
        raise
    logger.info("Workspace client connected")
    async def reader() -> None:
        nonlocal pubsub
        loop = asyncio.get_running_loop()
        last_frame = loop.time()
        retry_spent = 0.0
        retry_index = 0
        while True:
            try:
                # Blocks up to KEEPALIVE_SECONDS, None on silence: no busy
                # loop (get_message() default timeout is 0 = non-blocking).
                message = await pubsub.get_message(timeout=KEEPALIVE_SECONDS)
            except asyncio.CancelledError:
                raise
            except (ConnectionError, OSError, TimeoutError, RuntimeError, RedisError):
                if not _socket_open(websocket):
                    await _close_gone(websocket)
                    return
                if retry_spent >= REDIS_RETRY_BUDGET_SECONDS:
                    logger.warning("Workspace pubsub lost; closing client")
                    await _close_gone(websocket)
                    return
                delay = min(
                    REDIS_RETRY_DELAYS[min(retry_index, len(REDIS_RETRY_DELAYS) - 1)],
                    REDIS_RETRY_BUDGET_SECONDS - retry_spent,
                )
                logger.warning("Workspace pubsub lost; retrying in %.0fs", delay)
                await asyncio.sleep(delay)
                retry_spent += delay
                retry_index += 1
                if not _socket_open(websocket):
                    await _close_gone(websocket)
                    return
                try:
                    pubsub = await _resubscribe(deps, pubsub)
                except (ConnectionError, OSError, TimeoutError, RuntimeError, RedisError):
                    continue
                valid, current_id = await _refresh_identity(websocket, token, deps)
                if not valid or current_id != operator_id:
                    await websocket.close(code=1008)
                    return
                if operator_id is not None:
                    try:
                        if not await _maintain_lease(deps, operator_id, token, socket_id):
                            await websocket.close(code=1008)
                            return
                    except Exception:
                        await _close_gone(websocket)
                        return
                last_frame = loop.time()
                continue
            except Exception:
                logger.exception("Workspace reader failed")
                await _close_gone(websocket)
                return
            retry_spent = 0.0
            retry_index = 0
            if message is None:
                if operator_id is not None:
                    try:
                        if not await _maintain_lease(deps, operator_id, token, socket_id):
                            await websocket.close(code=1008)
                            return
                    except Exception:
                        await _close_gone(websocket)
                        return
                # Time-based keepalive: the first read right after
                # subscribe returns None instantly, so only a real
                # silence window produces a ping. Keeps intermediaries
                # from dropping idle connections, doubles as health check.
                now = loop.time()
                if now - last_frame >= KEEPALIVE_SECONDS:
                    await websocket.send_text(json.dumps({"type": "ping"}))
                    last_frame = now
                continue
            payload = message.get("data")
            if not isinstance(payload, (str, bytes)):
                continue
            try:
                if isinstance(payload, bytes):
                    payload = payload.decode()
                event = json.loads(payload)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(event, dict):
                continue
            cached = _cached_identity(websocket)
            if operator_id is not None and (
                cached is None or loop.time() - cached[3] >= IDENTITY_CACHE_SECONDS
            ):
                valid, current_id = await _refresh_identity(websocket, token, deps)
                if not valid or current_id != operator_id:
                    await websocket.close(code=1008)
                    return
            if event.get("type") in PERSONAL_EVENTS:
                if operator_id is None:
                    continue
                target = event.get("payload")
                own = isinstance(target, dict) and target.get("operator_id") == str(operator_id)
                if not own:
                    continue
                if event.get("type") == "operator.changed":
                    valid, current_id = await _refresh_identity(websocket, token, deps)
                    if not valid or current_id != operator_id:
                        await websocket.send_text(payload)
                        await websocket.close(code=1008)
                        return
            await websocket.send_text(payload)

    publisher_task = asyncio.create_task(reader())
    try:
        while True:
            # Client messages (pong etc.) are ignored; a disconnect breaks out.
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    except Exception as exc:  # noqa: BLE001 - socket layer
        logger.info("Workspace connection closed: %s", type(exc).__name__)
    finally:
        publisher_task.cancel()
        try:
            await publisher_task
        except (asyncio.CancelledError, Exception):
            pass
        try:
            await pubsub.unsubscribe(EVENTS_CHANNEL)
        except Exception:
            logger.info("Workspace pubsub unsubscribe failed")
        try:
            await pubsub.aclose()
        except Exception:
            logger.info("Workspace pubsub close failed")
        if operator_id is not None:
            try:
                async with deps.redis.lock(PREFIX + str(operator_id) + ":lock"):
                    await state(deps.redis, operator_id, "disconnect", socket_id)
            except Exception:
                logger.warning("Workspace lease cleanup failed")
        logger.info("Workspace client disconnected")
