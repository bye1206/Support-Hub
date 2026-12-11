"""Operator session tokens (D-047): LDAP validates once, the token speaks after.

Storage: Redis key ``support_hub:session:<token>`` -> ``{"operator_id": ...}``,
fixed TTL (``auth_session_ttl_seconds``). The DB row is the source of truth on
every request (role, is_active): a deactivated operator or a role change
applies immediately, the token only proves "this operator logged in via LDAP
recently". Tokens are random 256-bit urlsafe strings; the token itself is the
secret, so Redis access equals operator access (same trust level as the app).
"""

import hashlib
import json
import secrets
import uuid
from dataclasses import dataclass

from app.infra.redis_client import RedisClient
from app.models import Operator

SESSION_PREFIX = "support_hub:session:"
GENERATION_PREFIX = "support_hub:session_generation:"
INDEX_PREFIX = "support_hub:session_index:"

_CREATE = """
local generation = tonumber(redis.call('GET', KEYS[2]) or '0')
local payload = cjson.encode({operator_id=ARGV[1], generation=generation})
redis.call('SET', KEYS[1], payload, 'EX', tonumber(ARGV[2]))
local now = tonumber(redis.call('TIME')[1])
redis.call('ZADD', KEYS[3], now + tonumber(ARGV[2]), ARGV[3])
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[2]) + 60)
return generation
"""
_RESOLVE = """
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
local ok, data = pcall(cjson.decode, raw)
if not ok or type(data) ~= 'table' or not data.operator_id then return nil end
local current = tonumber(redis.call('GET', ARGV[1] .. data.operator_id) or '0')
if tonumber(data.generation or 0) ~= current then return nil end
if data.generation == nil then
  local ttl = redis.call('TTL', KEYS[1])
  if ttl > 0 then
    local now = tonumber(redis.call('TIME')[1])
    redis.call('ZADD', ARGV[2] .. data.operator_id, now + ttl, ARGV[3])
    redis.call('EXPIRE', ARGV[2] .. data.operator_id, tonumber(ARGV[4]) + 60)
  end
end
return raw
"""
_REVOKE = """
local raw = redis.call('GET', KEYS[1])
if raw then
  local ok, data = pcall(cjson.decode, raw)
  if ok and type(data) == 'table' and data.operator_id then
    redis.call('ZREM', ARGV[1] .. data.operator_id, ARGV[2])
  end
end
redis.call('DEL', KEYS[1])
"""
_OTHERS = """
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local count = redis.call('ZCARD', KEYS[1])
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then count = count - 1 end
return count
"""


@dataclass
class SessionRecord:
    operator_id: uuid.UUID
    generation: int = 0


class OperatorSessions:
    def __init__(self, redis: RedisClient, ttl_seconds: int) -> None:
        self._redis = redis
        self._ttl = ttl_seconds

    async def create(self, operator: Operator) -> str:
        token = secrets.token_urlsafe(32)
        await self._redis.eval(
            _CREATE,
            [SESSION_PREFIX + token, GENERATION_PREFIX + str(operator.id),
             INDEX_PREFIX + str(operator.id)],
            [str(operator.id), str(self._ttl), self.fingerprint(token)],
        )
        return token

    async def resolve(self, token: str) -> SessionRecord | None:
        raw = await self._redis.eval(
            _RESOLVE, [SESSION_PREFIX + token],
            [GENERATION_PREFIX, INDEX_PREFIX, self.fingerprint(token), str(self._ttl)],
        )
        if not raw:
            return None
        try:
            data = json.loads(raw)
            operator_id = uuid.UUID(str(data["operator_id"]))
            generation = int(data.get("generation", 0))
            return SessionRecord(operator_id=operator_id, generation=generation)
        except (ValueError, KeyError, TypeError):
            return None

    @staticmethod
    def fingerprint(token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()

    async def other_count(self, operator_id: uuid.UUID, token: str) -> int:
        return int(await self._redis.eval(
            _OTHERS, [INDEX_PREFIX + str(operator_id)], [self.fingerprint(token)]
        ))

    async def revoke_all(self, operator_id: uuid.UUID) -> None:
        await self._redis.eval(
            "redis.call('DEL', KEYS[2]); return redis.call('INCR', KEYS[1])",
            [GENERATION_PREFIX + str(operator_id), INDEX_PREFIX + str(operator_id)],
            [],
        )

    async def revoke(self, token: str) -> None:
        await self._redis.eval(
            _REVOKE, [SESSION_PREFIX + token], [INDEX_PREFIX, self.fingerprint(token)]
        )
