import asyncio
import json
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.auth.sessions import SESSION_PREFIX, OperatorSessions
from app.models import PresenceStatus
from app.services import operator_presence_guard as guard
from app.services.operator_presence_guard import (
    IDLE_SECONDS,
    LEASE_SECONDS,
    WARNING_SECONDS,
    activity,
    overdue,
    renew_lease,
    state,
)


class FakeRedis:
    def __init__(self):
        self.now = 100000
        self.values = {}
        self.guards = {}
        self.sockets = {}
        self.index = {}
        self.locks = {}
        self.publish_event = AsyncMock()

    def lock(self, key):
        lock = self.locks.setdefault(key, asyncio.Lock())
        return lock

    async def set_string(self, key, value, ttl_seconds):
        self.values[key] = value

    async def get_string(self, key):
        return self.values.get(key)

    async def delete_key(self, key):
        self.values.pop(key, None)

    async def eval(self, script, keys, args):
        if "cjson.encode" in script:
            operator_id, ttl, fingerprint = args
            generation = int(self.values.get(keys[1], "0"))
            self.values[keys[0]] = json.dumps({
                "operator_id": operator_id, "generation": generation
            })
            self.index.setdefault(keys[2], {})[fingerprint] = self.now + int(ttl)
            return generation
        if "pcall(cjson.decode" in script and "ZREM" not in script:
            raw = self.values.get(keys[0])
            if not raw:
                return None
            data = json.loads(raw)
            if data.get("generation", 0) != int(
                self.values.get(args[0] + data["operator_id"], "0")
            ):
                return None
            if "generation" not in data:
                self.index.setdefault(args[1] + data["operator_id"], {})[
                    args[2]
                ] = self.now + int(args[3])
            return raw
        if "pcall(cjson.decode" in script:
            raw = self.values.pop(keys[0], None)
            if raw:
                data = json.loads(raw)
                self.index.get(args[0] + data["operator_id"], {}).pop(args[1], None)
            return None
        if "ZREMRANGEBYSCORE" in script and len(keys) == 1:
            indexed = self.index.get(keys[0], {})
            for fingerprint, expires in list(indexed.items()):
                if expires <= self.now:
                    indexed.pop(fingerprint)
            return sum(fingerprint != args[0] for fingerprint in indexed)
        if not args:
            self.index.pop(keys[1], None)
            self.values[keys[0]] = str(int(self.values.get(keys[0], "0")) + 1)
            return int(self.values[keys[0]])
        key, sockets_key = keys
        guard = self.guards.setdefault(key, {"activity": 0, "disconnected": 0, "warned": 0})
        sockets = self.sockets.setdefault(sockets_key, {})
        expired_at = max(sockets.values(), default=self.now - LEASE_SECONDS)
        for socket, expires in list(sockets.items()):
            if expires <= self.now:
                del sockets[socket]
        mode, socket, lease = args
        if mode == "start" or (mode == "bootstrap" and not guard["activity"]):
            guard.update(activity=self.now, disconnected=0 if sockets else self.now, warned=0)
        elif mode == "activity":
            if not guard["activity"]:
                return [0, 0, 0, self.now]
            if self.now - guard["activity"] >= 2:
                guard.update(activity=self.now, warned=0)
        elif mode == "connect":
            sockets[socket] = self.now + int(lease)
            guard["disconnected"] = 0
        elif mode == "renew":
            if socket in sockets:
                sockets[socket] = self.now + int(lease)
                return [0, 0, len(sockets), self.now, 1]
            if not sockets and not guard["disconnected"]:
                guard["disconnected"] = expired_at
            return [0, 0, len(sockets), self.now, 0]
        elif mode == "disconnect":
            removed = sockets.pop(socket, None)
            if removed is not None and not sockets:
                guard["disconnected"] = self.now
        elif mode == "others":
            return [guard["activity"], guard["disconnected"], sum(
                not name.startswith(socket + ":") for name in sockets
            ), self.now]
        elif mode in ("inspect", "read") and not sockets and not guard["disconnected"]:
            guard["disconnected"] = expired_at
        result = [guard["activity"], guard["disconnected"], len(sockets), self.now]
        if (
            mode == "inspect"
            and IDLE_SECONDS <= self.now - guard["activity"] < IDLE_SECONDS + WARNING_SECONDS
            and not guard["warned"]
        ):
            guard["warned"] = 1
            result.append(1)
        return result


@pytest.mark.anyio
async def test_multiple_browsers_and_reconnect_fence():
    redis = FakeRedis()
    operator_id = uuid.uuid4()
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "first")
    await state(redis, operator_id, "connect", "second")
    await state(redis, operator_id, "disconnect", "first")
    assert (await state(redis, operator_id, "inspect"))[1:3] == (0, 1)
    assert (await state(redis, operator_id, "others", "first"))[2] == 1
    redis.now += LEASE_SECONDS + 1
    disconnected = await state(redis, operator_id, "inspect")
    assert disconnected[1] == redis.now - 1
    assert disconnected[2] == 0
    await state(redis, operator_id, "connect", "reconnected")
    assert (await state(redis, operator_id, "inspect"))[1:3] == (0, 1)
    await state(redis, operator_id, "disconnect", "first")
    assert (await state(redis, operator_id, "inspect"))[1] == 0


@pytest.mark.anyio
async def test_deliberate_activity_resets_warning_and_idle_globally():
    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(id=operator_id, presence_status=PresenceStatus.ACTIVE)
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "browser-a")
    await state(redis, operator_id, "connect", "browser-b")
    redis.now += IDLE_SECONDS
    keys = [f"{guard.PREFIX}{operator_id}",
            f"{guard.PREFIX}{operator_id}:sockets"]
    assert len(await redis.eval("", keys, ["inspect", "", str(LEASE_SECONDS)])) == 5
    assert (await activity(redis, operator, deliberate=False))["warning"] is True
    assert (await activity(redis, operator))["idle_seconds"] == 0
    assert (await state(redis, operator_id, "inspect"))[0] == redis.now
    redis.now += WARNING_SECONDS
    assert (await state(redis, operator_id, "inspect"))[0] == redis.now - WARNING_SECONDS
    operator.presence_status = PresenceStatus.LUNCH
    assert (await activity(redis, operator))["presence"] == "LUNCH"
    assert (await state(redis, operator_id, "inspect"))[0] == redis.now - WARNING_SECONDS


@pytest.mark.anyio
async def test_generation_revokes_all_and_legacy_tokens():
    redis = FakeRedis()
    operator_id = uuid.uuid4()
    sessions = OperatorSessions(redis, 86400)
    tokens = [await sessions.create(SimpleNamespace(id=operator_id)) for _ in range(2)]
    for token in tokens:
        assert await sessions.resolve(token)
    legacy = "legacy"
    await redis.set_string(
        SESSION_PREFIX + legacy, json.dumps({"operator_id": str(operator_id)}), 43200
    )
    assert await sessions.resolve(legacy)
    assert await sessions.other_count(operator_id, tokens[0]) == 2
    await sessions.revoke(tokens[0])
    assert await sessions.other_count(operator_id, tokens[1]) == 1
    assert await sessions.resolve(tokens[0]) is None
    await sessions.revoke_all(operator_id)
    for token in [*tokens, legacy]:
        assert await sessions.resolve(token) is None
    assert await sessions.resolve(await sessions.create(SimpleNamespace(id=operator_id)))


@pytest.mark.anyio
async def test_overdue_rejects_deliberate_activity_until_guarded_transition():
    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(id=operator_id, presence_status=PresenceStatus.ACTIVE)
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "one")
    redis.now += IDLE_SECONDS + WARNING_SECONDS
    last, disconnected, count, now = await state(redis, operator_id, "read")
    assert overdue(last, disconnected, count, now) == "idle"
    assert (await activity(redis, operator, deliberate=False))["warning"] is True
    assert (await state(redis, operator_id, "read"))[0] == last
    assert overdue(0, redis.now - IDLE_SECONDS, 0, redis.now) == "disconnected"
    assert overdue(redis.now, 0, 1, redis.now) is None


@pytest.mark.anyio
async def test_lease_expiration_and_late_close_cannot_renew_or_remove_new_socket():
    redis = FakeRedis()
    operator_id = uuid.uuid4()
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "old")
    redis.now += LEASE_SECONDS + 1
    assert not await renew_lease(redis, operator_id, "old")
    await state(redis, operator_id, "connect", "new")
    await state(redis, operator_id, "disconnect", "old")
    assert (await state(redis, operator_id, "inspect"))[1:3] == (0, 1)
    assert await renew_lease(redis, operator_id, "new")


@pytest.mark.anyio
async def test_failed_database_transition_leaves_revoked_sessions_for_retry(monkeypatch):
    redis = FakeRedis()
    operator_id = uuid.uuid4()
    sessions = OperatorSessions(redis, 86400)
    token = await sessions.create(SimpleNamespace(id=operator_id))
    fail = AsyncMock(side_effect=RuntimeError("database unavailable"))
    monkeypatch.setattr("app.api.operator_auth.apply_presence", fail)
    with pytest.raises(RuntimeError, match="database unavailable"):
        await guard.transition_offline(
            SimpleNamespace(), redis, SimpleNamespace(id=operator_id), "idle"
        )
    assert await sessions.resolve(token) is None
    fail.assert_awaited_once()


@pytest.mark.anyio
async def test_maintain_lease_rechecks_token_before_reregister(monkeypatch):
    from app.api import ws

    redis = FakeRedis()
    operator_id = uuid.uuid4()
    await state(redis, operator_id, "start")
    redis.now += LEASE_SECONDS + 1
    identity = AsyncMock(return_value=(False, None))
    monkeypatch.setattr(ws, "_identity", identity)
    operator = SimpleNamespace(id=operator_id, is_active=True,
                               presence_status=PresenceStatus.ACTIVE)

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalar(self, query):
            return operator

        async def commit(self):
            return None

        async def rollback(self):
            raise AssertionError("unexpected rollback")

    deps = SimpleNamespace(redis=redis, db=SimpleNamespace(session_factory=Session))
    assert not await ws._maintain_lease(deps, operator_id, "invalid", "old")
    assert (await state(redis, operator_id, "inspect"))[2] == 0
    identity.return_value = (True, operator_id)
    assert await ws._maintain_lease(deps, operator_id, "valid", "old")
    assert (await state(redis, operator_id, "inspect"))[2] == 1
    identity.return_value = (False, None)
    assert not await ws._maintain_lease(deps, operator_id, "invalid", "old")
    assert (await state(redis, operator_id, "inspect"))[2] == 1


@pytest.mark.anyio
@pytest.mark.parametrize("deliberate", [True, False])
async def test_activity_endpoint_revokes_before_any_overdue_refresh(monkeypatch, deliberate):
    from app.api import operator_auth

    redis = FakeRedis()
    operator_id = uuid.uuid4()
    sessions = OperatorSessions(redis, 86400)
    token = await sessions.create(SimpleNamespace(id=operator_id))
    operator = SimpleNamespace(
        id=operator_id, presence_status=PresenceStatus.ACTIVE, is_active=True
    )
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "socket")
    redis.now += IDLE_SECONDS + WARNING_SECONDS
    commits = []

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalar(self, query):
            return operator

        async def commit(self):
            commits.append(True)

        async def rollback(self):
            raise AssertionError("unexpected rollback")

    async def transition(session, store, current, reason):
        assert reason == "idle"
        await sessions.revoke_all(current.id)
        current.presence_status = PresenceStatus.OFFLINE

    settings = SimpleNamespace(
        auth_session_ttl_seconds=86400, ldap_enabled=True,
        keycloak_issuer_url="", operator_dev_token="dev",
    )
    monkeypatch.setattr(operator_auth, "get_settings", lambda: settings)
    monkeypatch.setattr(operator_auth, "transition_offline", transition)
    monkeypatch.setattr(operator_auth, "publish_presence_changed", AsyncMock())
    deps = SimpleNamespace(redis=redis, db=SimpleNamespace(session_factory=Session))
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(deps=deps)))
    with pytest.raises(operator_auth.ApiError) as caught:
        await operator_auth.record_activity(
            operator_auth.ActivityIn(activity=deliberate), request, operator,
            authorization=f"Bearer {token}",
        )
    assert caught.value.status_code == 401
    assert commits == [True]
    assert await sessions.resolve(token) is None
    assert (await state(redis, operator_id, "read"))[0] == redis.now - (
        IDLE_SECONDS + WARNING_SECONDS
    )


@pytest.mark.anyio
async def test_presence_endpoint_rechecks_revoked_session_inside_lock(monkeypatch):
    from app.api import operator_auth

    redis = FakeRedis()
    operator_id = uuid.uuid4()
    sessions = OperatorSessions(redis, 86400)
    token = await sessions.create(SimpleNamespace(id=operator_id))
    await sessions.revoke_all(operator_id)
    operator = SimpleNamespace(id=operator_id)
    settings = SimpleNamespace(
        auth_session_ttl_seconds=86400, ldap_enabled=True,
        keycloak_issuer_url="", operator_dev_token="dev",
    )
    monkeypatch.setattr(operator_auth, "get_settings", lambda: settings)
    deps = SimpleNamespace(
        redis=redis, db=SimpleNamespace(session_factory=AsyncMock(
            side_effect=AssertionError("revoked token must not touch DB")
        )),
    )
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(deps=deps)))
    with pytest.raises(operator_auth.ApiError) as caught:
        await operator_auth.update_presence(
            operator_auth.PresenceIn(status="ACTIVE"), operator, request,
            authorization=f"Bearer {token}",
        )
    assert caught.value.status_code == 401


@pytest.mark.anyio
async def test_worker_retries_after_database_failure_with_revoked_sessions(monkeypatch):
    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(id=operator_id, presence_status=PresenceStatus.ACTIVE)
    sessions = OperatorSessions(redis, 86400)
    token = await sessions.create(operator)
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "socket")
    redis.now += IDLE_SECONDS + WARNING_SECONDS
    attempts = []

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalars(self, query):
            return SimpleNamespace(all=lambda: [operator_id])

        async def scalar(self, query):
            return operator

        async def commit(self):
            return None

        async def rollback(self):
            return None

    async def transition(session, store, current, reason):
        assert reason == "idle"
        await sessions.revoke_all(current.id)
        attempts.append(reason)
        if len(attempts) == 1:
            raise RuntimeError("database unavailable")
        current.presence_status = PresenceStatus.OFFLINE

    monkeypatch.setattr(guard, "transition_offline", transition)
    factory = Session
    with pytest.raises(RuntimeError, match="database unavailable"):
        await guard.sweep(factory, redis)
    assert operator.presence_status == PresenceStatus.ACTIVE
    assert await sessions.resolve(token) is None
    assert await guard.sweep(factory, redis) == 1
    assert operator.presence_status == PresenceStatus.OFFLINE
    assert attempts == ["idle", "idle"]


@pytest.mark.anyio
@pytest.mark.parametrize("case", ["disconnected", "lease_expired", "idle"])
async def test_ws_registration_transitions_overdue_before_lease(monkeypatch, case):
    from app.api import ws

    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(id=operator_id, is_active=True,
                               presence_status=PresenceStatus.ACTIVE)
    sessions = OperatorSessions(redis, 86400)
    token = await sessions.create(operator)
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "old")
    if case == "disconnected":
        await state(redis, operator_id, "disconnect", "old")
        redis.now += IDLE_SECONDS
    elif case == "lease_expired":
        redis.now += IDLE_SECONDS + LEASE_SECONDS + 1
    else:
        redis.now += IDLE_SECONDS + WARNING_SECONDS
    reason = "disconnected" if case == "lease_expired" else case
    before = await state(redis, operator_id, "read")
    assert overdue(*before) == reason
    commits = []
    reasons = []

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalar(self, query):
            return operator

        async def commit(self):
            commits.append(True)

        async def rollback(self):
            raise AssertionError("unexpected rollback")

    async def transition(session, store, target, cause):
        reasons.append(cause)
        await sessions.revoke_all(target.id)
        target.presence_status = PresenceStatus.OFFLINE

    monkeypatch.setattr(ws, "_identity", AsyncMock(return_value=(True, operator_id)))
    monkeypatch.setattr(ws, "transition_offline", transition)
    monkeypatch.setattr("app.api.operator_auth.publish_presence_changed", AsyncMock())
    deps = SimpleNamespace(redis=redis, db=SimpleNamespace(session_factory=Session))
    assert not await ws._register_lease(deps, operator_id, token, "new")
    assert commits == [True]
    assert reasons == [reason]
    assert await sessions.resolve(token) is None
    assert "new" not in redis.sockets[f"{guard.PREFIX}{operator_id}:sockets"]
    assert (await state(redis, operator_id, "read"))[0] == before[0]


@pytest.mark.anyio
async def test_ws_registration_within_grace_preserves_idle_and_avoids_transition(monkeypatch):
    from app.api import ws

    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(id=operator_id, is_active=True,
                               presence_status=PresenceStatus.ACTIVE)
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "old")
    await state(redis, operator_id, "disconnect", "old")
    redis.now += IDLE_SECONDS - 1
    last = (await state(redis, operator_id, "read"))[0]

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalar(self, query):
            return operator

        async def commit(self):
            return None

        async def rollback(self):
            raise AssertionError("unexpected rollback")

    monkeypatch.setattr(ws, "_identity", AsyncMock(return_value=(True, operator_id)))
    transition = AsyncMock(side_effect=AssertionError("not overdue"))
    monkeypatch.setattr(ws, "transition_offline", transition)
    deps = SimpleNamespace(redis=redis, db=SimpleNamespace(session_factory=Session))
    assert await ws._register_lease(deps, operator_id, "valid", "new")
    assert (await state(redis, operator_id, "read"))[0] == last
    assert (await state(redis, operator_id, "read"))[1:3] == (0, 1)
    transition.assert_not_awaited()


@pytest.mark.anyio
async def test_existing_active_without_guard_bootstraps_on_ws_connect(monkeypatch):
    from app.api import ws

    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(
        id=operator_id, is_active=True, presence_status=PresenceStatus.ACTIVE
    )

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalar(self, query):
            return operator

        async def commit(self):
            return None

        async def rollback(self):
            raise AssertionError("unexpected rollback")

    monkeypatch.setattr(ws, "_identity", AsyncMock(return_value=(True, operator_id)))
    deps = SimpleNamespace(redis=redis, db=SimpleNamespace(session_factory=Session))
    assert await ws._register_lease(deps, operator_id, "valid", "socket")
    assert (await state(redis, operator_id, "read")) == (redis.now, 0, 1, redis.now)
    redis.now += IDLE_SECONDS
    await guard.activate(redis, operator_id, only_if_missing=True)
    assert (await state(redis, operator_id, "read"))[0] == redis.now - IDLE_SECONDS
    redis.now += WARNING_SECONDS
    await guard.activate(redis, operator_id, only_if_missing=True)
    assert overdue(*(await state(redis, operator_id, "read"))) == "idle"


@pytest.mark.anyio
@pytest.mark.parametrize("deliberate", [False, True])
async def test_existing_active_without_guard_bootstraps_on_activity(monkeypatch, deliberate):
    from app.api import operator_auth

    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(
        id=operator_id, is_active=True, presence_status=PresenceStatus.ACTIVE
    )
    token = await OperatorSessions(redis, 86400).create(operator)

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalar(self, query):
            return operator

        async def commit(self):
            return None

        async def rollback(self):
            raise AssertionError("unexpected rollback")

    settings = SimpleNamespace(
        auth_session_ttl_seconds=86400, ldap_enabled=True,
        keycloak_issuer_url="", operator_dev_token="dev",
    )
    monkeypatch.setattr(operator_auth, "get_settings", lambda: settings)
    deps = SimpleNamespace(redis=redis, db=SimpleNamespace(session_factory=Session))
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(deps=deps)))
    result = await operator_auth.record_activity(
        operator_auth.ActivityIn(activity=deliberate), request, operator,
        authorization=f"Bearer {token}",
    )
    assert result == {"active": True, "presence": "ACTIVE", "warning": False,
                      "idle_seconds": 0}
    assert (await state(redis, operator_id, "read"))[0] == redis.now
    assert await OperatorSessions(redis, 86400).resolve(token)


@pytest.mark.anyio
async def test_ws_bootstrap_db_failure_does_not_create_guard_or_socket(monkeypatch):
    from app.api import ws

    redis = FakeRedis()
    operator_id = uuid.uuid4()

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalar(self, query):
            raise ConnectionError("db unavailable")

        async def rollback(self):
            return None

    monkeypatch.setattr(ws, "_identity", AsyncMock(return_value=(True, operator_id)))
    deps = SimpleNamespace(redis=redis, db=SimpleNamespace(session_factory=Session))
    with pytest.raises(ConnectionError, match="db unavailable"):
        await ws._register_lease(deps, operator_id, "valid", "socket")
    last, _, count, _ = await state(redis, operator_id, "read")
    assert (last, count) == (0, 0)


@pytest.mark.anyio
async def test_ws_bootstrap_redis_failure_does_not_register_socket(monkeypatch):
    from app.api import ws

    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(
        id=operator_id, is_active=True, presence_status=PresenceStatus.ACTIVE
    )
    original_eval = redis.eval

    async def fail_bootstrap(script, keys, args):
        if args and args[0] == "bootstrap":
            raise ConnectionError("redis unavailable")
        return await original_eval(script, keys, args)

    redis.eval = fail_bootstrap

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalar(self, query):
            return operator

        async def rollback(self):
            return None

    monkeypatch.setattr(ws, "_identity", AsyncMock(return_value=(True, operator_id)))
    deps = SimpleNamespace(redis=redis, db=SimpleNamespace(session_factory=Session))
    with pytest.raises(ConnectionError, match="redis unavailable"):
        await ws._register_lease(deps, operator_id, "valid", "socket")
    last, _, count, _ = await state(redis, operator_id, "read")
    assert (last, count) == (0, 0)

@pytest.mark.anyio
async def test_sweep_logs_idle_warning_flip_to_audit(monkeypatch):
    """Owner request (2026-12-11): the 30-minute idle warning ("����, �� ���
    �����?") must leave a durable audit record � Redis state is ephemeral."""
    redis = FakeRedis()
    operator_id = uuid.uuid4()
    operator = SimpleNamespace(id=operator_id, presence_status=PresenceStatus.ACTIVE)
    await state(redis, operator_id, "start")
    await state(redis, operator_id, "connect", "socket")
    redis.now += IDLE_SECONDS + 60

    added = []

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def scalars(self, query):
            return SimpleNamespace(all=lambda: [operator_id])

        async def scalar(self, query):
            return operator

        def add(self, obj):
            added.append(obj)

        async def flush(self):
            return None

        async def commit(self):
            return None

        async def rollback(self):
            raise AssertionError("unexpected rollback")

    assert await guard.sweep(Session, redis) == 0
    assert [row.action for row in added] == ["operator.idle_warning"]
    assert added[0].entity_id == operator_id
    assert added[0].actor_id == operator_id
    assert added[0].details == {"idle_seconds": IDLE_SECONDS + 60}
    assert redis.publish_event.await_count == 1

    # Second sweep does not re-warn and does not log again.
    assert await guard.sweep(Session, redis) == 0
    assert len(added) == 1
    assert redis.publish_event.await_count == 1
