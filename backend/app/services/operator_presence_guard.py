import json
import uuid
from typing import Any

from sqlalchemy import select

from app.auth.sessions import OperatorSessions
from app.config import get_settings
from app.models import AuditActorType, Operator, PresenceStatus
from app.services._tx import unit_of_work
from app.services.audit import AuditService

PREFIX = "support_hub:presence_guard:"
IDLE_SECONDS = 1800
WARNING_SECONDS = 900
LEASE_SECONDS = 90

_UPDATE = """
local t = redis.call('TIME')
local now = tonumber(t[1])
local key = KEYS[1]
local sockets = KEYS[2]
local previous = redis.call('ZREVRANGE', sockets, 0, 0, 'WITHSCORES')
local expired_at = #previous > 0 and tonumber(previous[2]) or now - tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', sockets, '-inf', now)
local count = redis.call('ZCARD', sockets)
local mode = ARGV[1]
if mode == 'start' then
  redis.call('HSET', key, 'activity', now, 'disconnected', count == 0 and now or 0, 'warned', 0)
elseif mode == 'bootstrap' then
  if not redis.call('HGET', key, 'activity') then
    redis.call('HSET', key, 'activity', now, 'disconnected', count == 0 and now or 0, 'warned', 0)
  end
elseif mode == 'activity' then
  if redis.call('EXISTS', key) == 0 then return {0, 0, 0, now} end
  local last = tonumber(redis.call('HGET', key, 'activity') or '0')
  if now - last >= 2 then redis.call('HSET', key, 'activity', now, 'warned', 0) end
elseif mode == 'connect' then
  redis.call('ZADD', sockets, now + tonumber(ARGV[3]), ARGV[2])
  redis.call('HSET', key, 'disconnected', 0)
  count = redis.call('ZCARD', sockets)
elseif mode == 'renew' then
  if redis.call('ZSCORE', sockets, ARGV[2]) then
    redis.call('ZADD', sockets, now + tonumber(ARGV[3]), ARGV[2])
    return {0, 0, count, now, 1}
  end
  if count == 0 and redis.call('HGET', key, 'disconnected') == '0' then
    redis.call('HSET', key, 'disconnected', expired_at)
  end
  return {0, 0, count, now, 0}
elseif mode == 'disconnect' then
  local removed = redis.call('ZREM', sockets, ARGV[2])
  count = redis.call('ZCARD', sockets)
  if removed == 1 and count == 0 then redis.call('HSET', key, 'disconnected', now) end
elseif mode == 'unwarn' then
  redis.call('HSET', key, 'warned', 0)
elseif mode == 'others' then
  local members = redis.call('ZRANGE', sockets, 0, -1)
  count = 0
  for _, member in ipairs(members) do
    if string.sub(member, 1, 65) ~= ARGV[2] .. ':' then count = count + 1 end
  end
elseif mode == 'inspect' or mode == 'read' then
  if count == 0 and redis.call('HGET', key, 'disconnected') == '0' then
    redis.call('HSET', key, 'disconnected', expired_at)
  end
  local last = tonumber(redis.call('HGET', key, 'activity') or '0')
  if mode == 'inspect' and last > 0 and now - last >= 1800 and now - last < 2700 then
    if redis.call('HGET', key, 'warned') == '0' then
      redis.call('HSET', key, 'warned', 1)
      redis.call('EXPIRE', key, 172800)
      return {last, tonumber(redis.call('HGET', key, 'disconnected') or '0'), count, now, 1}
    end
  end
end
redis.call('EXPIRE', key, 172800)
redis.call('EXPIRE', sockets, 172800)
return {tonumber(redis.call('HGET', key, 'activity') or '0'),
        tonumber(redis.call('HGET', key, 'disconnected') or '0'), count, now}
"""


def _keys(operator_id: uuid.UUID) -> list[str]:
    base = PREFIX + str(operator_id)
    return [base, base + ":sockets"]


async def state(
    redis: Any, operator_id: uuid.UUID, mode: str, socket: str = ""
) -> tuple[int, int, int, int]:
    result = await redis.eval(_UPDATE, _keys(operator_id), [mode, socket, str(LEASE_SECONDS)])
    return int(result[0]), int(result[1]), int(result[2]), int(result[3])


async def renew_lease(redis: Any, operator_id: uuid.UUID, socket_id: str) -> bool:
    result = await redis.eval(
        _UPDATE, _keys(operator_id), ["renew", socket_id, str(LEASE_SECONDS)]
    )
    return bool(int(result[4]))


def overdue(last: int, disconnected: int, count: int, now: int) -> str | None:
    if last and now - last >= IDLE_SECONDS + WARNING_SECONDS:
        return "idle"
    if count == 0 and disconnected and now - disconnected >= IDLE_SECONDS:
        return "disconnected"
    return None


async def transition_offline(session: Any, redis: Any, operator: Operator, reason: str) -> None:
    from app.api.operator_auth import apply_presence

    await OperatorSessions(redis, get_settings().auth_session_ttl_seconds).revoke_all(operator.id)
    await apply_presence(session, operator, PresenceStatus.OFFLINE)
    await AuditService().log(
        session, actor_type=AuditActorType.OPERATOR,
        action="operator.presence_auto_offline", entity_type="operator",
        entity_id=operator.id, actor_id=operator.id, details={"reason": reason},
    )


async def activity(
    redis: Any, operator: Operator, *, deliberate: bool = True
) -> dict[str, Any]:
    if operator.presence_status != PresenceStatus.ACTIVE:
        return {"active": False, "presence": str(operator.presence_status),
                "idle_seconds": 0, "warning": False}
    last, _, _, now = await state(
        redis, operator.id, "activity" if deliberate else "read"
    )
    if not last:
        raise RuntimeError("ACTIVE presence guard is not initialized")
    idle = max(0, now - last)
    return {"active": True, "presence": "ACTIVE", "warning": idle >= IDLE_SECONDS,
            "idle_seconds": idle}


async def activate(
    redis: Any, operator_id: uuid.UUID, *, only_if_missing: bool = False
) -> None:
    last, _, _, _ = await state(
        redis, operator_id, "bootstrap" if only_if_missing else "start"
    )
    if only_if_missing and not last:
        raise RuntimeError("ACTIVE presence guard is incomplete")


async def sweep(factory: Any, redis: Any) -> int:
    from app.api.operator_auth import publish_presence_changed

    changed = 0
    async with factory() as session:
        ids = (
            await session.scalars(
                select(Operator.id).where(Operator.presence_status == PresenceStatus.ACTIVE)
            )
        ).all()
    for operator_id in ids:
        async with redis.lock(PREFIX + str(operator_id) + ":lock"):
            async with factory() as session:
                async with unit_of_work(session):
                    operator = await session.scalar(
                        select(Operator).where(Operator.id == operator_id).with_for_update()
                        .execution_options(populate_existing=True)
                    )
                    if operator is None or operator.presence_status != PresenceStatus.ACTIVE:
                        continue
                    result = await redis.eval(
                        _UPDATE, _keys(operator_id), ["inspect", "", str(LEASE_SECONDS)]
                    )
                    last, disconnected, count, now = (int(value) for value in result[:4])
                    warning = len(result) == 5
                    if not last:
                        await activate(redis, operator_id, only_if_missing=True)
                        continue
                    reason = overdue(last, disconnected, count, now)
                    if reason is None:
                        if warning:
                            # Owner request (2026-12-11): keep a durable record of
                            # who was shown the 30-minute idle warning ("боец, ты
                            # там уснул?") — Redis state is ephemeral, the audit
                            # register is the history. One entry per warning flip.
                            await AuditService().log(
                                session, actor_type=AuditActorType.OPERATOR,
                                action="operator.idle_warning", entity_type="operator",
                                entity_id=operator_id, actor_id=operator_id,
                                details={"idle_seconds": now - last},
                            )
                            try:
                                await redis.publish_event(json.dumps({
                                    "type": "operator.idle_warning",
                                    "payload": {"operator_id": str(operator_id)},
                                }))
                            except Exception:
                                await state(redis, operator_id, "unwarn")
                                raise
                        continue
                    await transition_offline(session, redis, operator, reason)
                    changed += 1
    if changed:
        await publish_presence_changed(type("Deps", (), {"redis": redis})())
    return changed
