import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock

import httpx
import pytest

from app.integrations.tag import direct, dispatch
from app.worker import main, tasks


@pytest.fixture(autouse=True)
def clean_tables_between_tests():
    yield


@pytest.fixture
def resources(monkeypatch):
    settings = SimpleNamespace(
        database_url="postgresql+asyncpg://unused/test",
        tag_direct_mode=True,
        mattermost_base_url="https://tag.example.test",
        mattermost_bot_token="test-token",
        ldap_service_user_dn="",
        ldap_service_password="",
        bot_internal_base_url="https://bot.example.test",
        support_hub_to_bot_token="",
        file_cleanup_enabled=False,
        file_cleanup_pending_grace_days=7,
        file_cleanup_batch_size=100,
        file_cleanup_retry_seconds=300,
    )
    for module in (main, tasks, dispatch):
        monkeypatch.setattr(module, "get_settings", lambda: settings)
    engine = SimpleNamespace(dispose=AsyncMock(), url=settings.database_url)
    reservations = SimpleNamespace(close=AsyncMock(), session_factory=Mock())
    create_reservations = Mock(return_value=reservations)
    monkeypatch.setattr(tasks, "UploadReservationDatabase", create_reservations)
    session = MagicMock()
    session.__aenter__ = AsyncMock(return_value=session)
    session.__aexit__ = AsyncMock(return_value=None)
    session.commit = AsyncMock()
    session.get = AsyncMock(return_value=None)
    factory = Mock(return_value=session)
    create_engine = Mock(return_value=engine)
    create_factory = Mock(return_value=factory)
    monkeypatch.setattr(tasks, "create_async_engine", create_engine)
    monkeypatch.setattr(tasks, "async_sessionmaker", create_factory)
    client = SimpleNamespace(aclose=AsyncMock(), get=AsyncMock())
    create_client = Mock(return_value=client)
    monkeypatch.setattr(httpx, "AsyncClient", create_client)
    gateway = SimpleNamespace(aclose=AsyncMock())
    create_gateway = Mock(return_value=gateway)
    monkeypatch.setattr(tasks, "build_gateway_from_settings", create_gateway)
    listener = SimpleNamespace(start=Mock(), stop=AsyncMock())
    create_listener = Mock(return_value=listener)
    monkeypatch.setattr(direct, "TagDirectListener", create_listener)
    fetch_me = AsyncMock(return_value="bot")
    monkeypatch.setattr(direct, "fetch_bot_user_id", fetch_me)
    return SimpleNamespace(
        settings=settings, engine=engine, session=session, factory=factory,
        create_engine=create_engine, create_factory=create_factory,
        client=client, create_client=create_client, gateway=gateway,
        create_gateway=create_gateway, listener=listener,
        create_listener=create_listener, fetch_me=fetch_me,
        reservations=reservations, create_reservations=create_reservations,
    )


@pytest.mark.anyio
@pytest.mark.parametrize("direct_mode", [True, False])
async def test_repeated_tasks_reuse_startup_resources(resources, monkeypatch, direct_mode):
    from app.repositories.kb import KbRepository

    resources.settings.tag_direct_mode = direct_mode
    redis = SimpleNamespace(aclose=AsyncMock())
    ctx = {"redis": redis}
    outbox_service = Mock(return_value=SimpleNamespace(process_batch=AsyncMock(return_value=0)))
    ai_service = Mock(return_value=SimpleNamespace(
        process_pending=AsyncMock(return_value=0),
        recover_stale_runs=AsyncMock(return_value=0),
    ))
    ticket_service = SimpleNamespace(
        close_timed_out=AsyncMock(return_value=0),
        breach_overdue_slas=AsyncMock(return_value=0),
    )
    monkeypatch.setattr(tasks, "OutboxService", outbox_service)
    monkeypatch.setattr(tasks, "AiRunService", ai_service)
    monkeypatch.setattr(tasks, "TicketService", lambda: ticket_service)
    monkeypatch.setattr(
        tasks, "SessionService", lambda: SimpleNamespace(expire_due=AsyncMock(return_value=0))
    )
    monkeypatch.setattr(KbRepository, "purge_expired", AsyncMock(return_value=0))
    cleanup = AsyncMock(return_value={"pending": 0})
    monkeypatch.setattr(tasks, "cleanup_local_attachments", cleanup)
    await main._startup(ctx)
    handler = ctx["outbox_handler"]
    await main._startup(ctx)
    for _ in range(3):
        assert await tasks.process_outbox(ctx) == 0
        assert await tasks.process_ai_runs(ctx) == 0
        assert await tasks.expire_sessions(ctx) == 0
        assert await tasks.check_sla_breaches(ctx) == 0
        assert await tasks.purge_kb_archive(ctx) == 0
        assert await tasks.refresh_ad_info_backfill(ctx) == 0
        assert await tasks.cleanup_files(ctx) == {"pending": 0}
        assert tasks._session_factory(ctx) is resources.factory
        assert tasks._outbox_handler(ctx) is handler
        assert tasks._ai_gateway(ctx) is resources.gateway
    resources.create_engine.assert_called_once()
    resources.create_factory.assert_called_once_with(resources.engine, expire_on_commit=False)
    resources.create_reservations.assert_called_once_with(resources.engine.url)
    resources.factory.configure.assert_called_once_with(info={
        "upload_reservation_factory": resources.reservations.session_factory,
    })
    resources.create_client.assert_called_once()
    resources.create_gateway.assert_called_once()
    assert cleanup.await_count == 3
    assert all(call.args[0] is resources.factory for call in cleanup.await_args_list)
    assert resources.session.__aenter__.await_count == 9
    assert resources.session.__aexit__.await_count == 9
    assert all(call.kwargs["handler"] is handler for call in outbox_service.call_args_list)
    assert all(call.kwargs["gateway"] is resources.gateway for call in ai_service.call_args_list)
    assert all(
        call.args[0] is resources.factory
        for call in ai_service.return_value.process_pending.call_args_list
    )
    assert ai_service.return_value.recover_stale_runs.await_count == 3
    if direct_mode:
        assert handler._bot._session_factory is resources.factory
        assert handler._bot._fallback_engine is None
        assert handler._bot._client is resources.client
        resources.create_listener.assert_called_once()
        assert resources.create_listener.call_args.args[1] is resources.factory
        assert resources.create_listener.call_args.kwargs["http_client"] is resources.client
        resources.fetch_me.assert_awaited_once_with(
            resources.settings, http_client=resources.client
        )
    await main._shutdown(ctx)
    await main._shutdown(ctx)
    resources.engine.dispose.assert_awaited_once()
    resources.client.aclose.assert_awaited_once()
    resources.gateway.aclose.assert_awaited_once()
    assert resources.listener.stop.await_count == int(direct_mode)
    redis.aclose.assert_not_awaited()
    resources.reservations.close.assert_awaited_once()
    assert ctx == {"redis": redis}


@pytest.mark.anyio
async def test_lazy_helpers_cache_resources_and_borrow_factory(resources):
    ctx = {"session_factory": resources.factory}
    handler = tasks._outbox_handler(ctx)
    gateway = tasks._ai_gateway(ctx)
    for _ in range(5):
        assert tasks._session_factory(ctx) is resources.factory
        assert tasks._outbox_handler(ctx) is handler
        assert tasks._ai_gateway(ctx) is gateway
    resources.create_engine.assert_not_called()
    resources.create_factory.assert_not_called()
    resources.create_client.assert_called_once()
    resources.create_gateway.assert_called_once()
    assert handler._bot._session_factory is resources.factory
    await main._shutdown(ctx)
    resources.client.aclose.assert_awaited_once()
    resources.gateway.aclose.assert_awaited_once()
    resources.engine.dispose.assert_not_awaited()
    assert ctx == {"session_factory": resources.factory}


@pytest.mark.anyio
@pytest.mark.parametrize("stage", [
    "factory", "reservations", "factory_configure", "http", "handler", "gateway", "listener",
])
async def test_partial_startup_failure_cleans_created_resources(resources, monkeypatch, stage):
    failure = RuntimeError(stage)
    if stage == "factory":
        resources.create_factory.side_effect = failure
    elif stage == "reservations":
        resources.create_reservations.side_effect = failure
    elif stage == "factory_configure":
        resources.factory.configure.side_effect = failure
    elif stage == "http":
        resources.create_client.side_effect = failure
    elif stage == "handler":
        monkeypatch.setattr(tasks, "build_default_outbox_handler", Mock(side_effect=failure))
    elif stage == "gateway":
        resources.create_gateway.side_effect = failure
    else:
        resources.listener.start.side_effect = failure
    ctx = {}
    with pytest.raises(RuntimeError) as caught:
        await main._startup(ctx)
    assert caught.value is failure
    await main._shutdown(ctx)
    resources.engine.dispose.assert_awaited_once()
    assert resources.client.aclose.await_count == int(stage in {"handler", "gateway", "listener"})
    assert resources.gateway.aclose.await_count == int(stage == "listener")
    assert resources.listener.stop.await_count == int(stage == "listener")
    assert resources.reservations.close.await_count == int(stage not in {"factory", "reservations"})
    assert ctx == {}


@pytest.mark.anyio
async def test_startup_cancellation_cleans_resources(resources):
    resources.fetch_me.side_effect = asyncio.CancelledError()
    ctx = {}
    with pytest.raises(asyncio.CancelledError):
        await main._startup(ctx)
    resources.reservations.close.assert_awaited_once()
    resources.engine.dispose.assert_awaited_once()
    resources.client.aclose.assert_awaited_once()
    resources.gateway.aclose.assert_awaited_once()
    assert ctx == {}


@pytest.mark.anyio
async def test_optional_listener_lookup_failure_keeps_resources_until_shutdown(resources):
    resources.fetch_me.side_effect = httpx.ConnectError("unavailable")
    ctx = {}
    await main._startup(ctx)
    assert ctx["session_factory"] is resources.factory
    assert ctx["ai_gateway"] is resources.gateway
    resources.engine.dispose.assert_not_awaited()
    resources.create_listener.assert_not_called()
    await main._shutdown(ctx)
    resources.engine.dispose.assert_awaited_once()
    resources.client.aclose.assert_awaited_once()
    resources.gateway.aclose.assert_awaited_once()


@pytest.mark.anyio
async def test_startup_failure_is_not_masked_by_cleanup_failure(resources):
    resources.create_gateway.side_effect = ValueError("startup")
    resources.client.aclose.side_effect = RuntimeError("cleanup")
    ctx = {}
    with pytest.raises(ValueError, match="startup"):
        await main._startup(ctx)
    resources.engine.dispose.assert_awaited_once()
    resources.client.aclose.assert_awaited_once()
    await main._shutdown(ctx)
    assert ctx == {}


@pytest.mark.anyio
@pytest.mark.parametrize("failing_key", [
    "tag_listener", "outbox_handler", "ai_gateway", "tag_http_client",
    "upload_reservations", "db_engine",
])
async def test_shutdown_attempts_every_owned_resource_once(failing_key):
    ctx = {}
    order = []
    closers = []
    failure = RuntimeError(failing_key)
    for key, method in (
        ("tag_listener", "stop"), ("outbox_handler", "aclose"),
        ("ai_gateway", "aclose"), ("tag_http_client", "aclose"),
        ("upload_reservations", "close"), ("db_engine", "dispose"),
    ):
        async def close(key=key):
            order.append(key)
            if key == failing_key:
                raise failure

        closer = AsyncMock(side_effect=close)
        closers.append(closer)
        ctx[key] = SimpleNamespace(**{method: closer})
        ctx[f"_owns_{key}"] = True
    with pytest.raises(RuntimeError) as caught:
        await main._shutdown(ctx)
    assert caught.value is failure
    assert order == [
        "tag_listener", "outbox_handler", "ai_gateway", "tag_http_client",
        "upload_reservations", "db_engine",
    ]
    await main._shutdown(ctx)
    for closer in closers:
        closer.assert_awaited_once()
    assert ctx == {}


@pytest.mark.anyio
async def test_injected_resources_and_arq_redis_remain_untouched(resources):
    handler = SimpleNamespace(aclose=AsyncMock())
    redis = SimpleNamespace(aclose=AsyncMock(), close=AsyncMock())
    ctx = {
        "db_engine": resources.engine, "session_factory": resources.factory,
        "outbox_handler": handler, "ai_gateway": resources.gateway,
        "tag_http_client": resources.client, "tag_listener": resources.listener, "redis": redis,
    }
    original = ctx.copy()
    await main._startup(ctx)
    await main._shutdown(ctx)
    await main._shutdown(ctx)
    assert ctx == original
    resources.create_engine.assert_not_called()
    resources.create_factory.assert_not_called()
    resources.create_client.assert_not_called()
    resources.create_gateway.assert_not_called()
    resources.create_listener.assert_not_called()
    resources.listener.start.assert_not_called()
    resources.listener.stop.assert_not_awaited()
    resources.client.aclose.assert_not_awaited()
    resources.gateway.aclose.assert_not_awaited()
    resources.engine.dispose.assert_not_awaited()
    handler.aclose.assert_not_awaited()
    redis.aclose.assert_not_awaited()
    redis.close.assert_not_awaited()


@pytest.mark.anyio
async def test_borrowed_engine_builds_one_factory_without_disposal(resources):
    ctx = {"db_engine": resources.engine}
    for _ in range(3):
        assert tasks._session_factory(ctx) is resources.factory
    resources.create_factory.assert_called_once_with(resources.engine, expire_on_commit=False)
    resources.create_engine.assert_not_called()
    await main._shutdown(ctx)
    resources.engine.dispose.assert_not_awaited()
    assert ctx == {"db_engine": resources.engine}


@pytest.mark.anyio
async def test_routing_handler_does_not_close_borrowed_sender():
    bot = SimpleNamespace(aclose=AsyncMock())
    borrowed = dispatch.RoutingOutboxHandler(bot=bot, fallback=AsyncMock())
    await borrowed.aclose()
    bot.aclose.assert_not_awaited()
    owned = dispatch.RoutingOutboxHandler(bot=bot, fallback=AsyncMock(), owns_bot=True)
    await owned.aclose()
    await owned.aclose()
    bot.aclose.assert_awaited_once()


@pytest.mark.anyio
async def test_task_exception_releases_session_but_keeps_shared_resources(resources, monkeypatch):
    batch = AsyncMock(side_effect=[RuntimeError("batch"), 0])
    monkeypatch.setattr(tasks, "OutboxService", Mock(
        return_value=SimpleNamespace(process_batch=batch)
    ))
    ctx = {}
    await main._startup(ctx)
    with pytest.raises(RuntimeError, match="batch"):
        await tasks.process_outbox(ctx)
    resources.session.__aexit__.assert_awaited_once()
    resources.engine.dispose.assert_not_awaited()
    resources.client.aclose.assert_not_awaited()
    resources.gateway.aclose.assert_not_awaited()
    assert await tasks.process_outbox(ctx) == 0
    assert resources.session.__aexit__.await_count == 2
    resources.create_engine.assert_called_once()
    await main._shutdown(ctx)
    resources.engine.dispose.assert_awaited_once()
    resources.client.aclose.assert_awaited_once()


@pytest.mark.anyio
async def test_owned_sender_and_listener_borrow_injected_http_and_factory(resources):
    ctx = {"session_factory": resources.factory, "tag_http_client": resources.client}
    await main._startup(ctx)
    sender = ctx["outbox_handler"]._bot
    assert sender._client is resources.client
    assert sender._session_factory is resources.factory
    await main._shutdown(ctx)
    resources.listener.stop.assert_awaited_once()
    resources.gateway.aclose.assert_awaited_once()
    resources.client.aclose.assert_not_awaited()
    resources.engine.dispose.assert_not_awaited()
    resources.create_engine.assert_not_called()
    resources.create_client.assert_not_called()
    assert sender._closed
    assert ctx == {"session_factory": resources.factory, "tag_http_client": resources.client}


@pytest.mark.anyio
async def test_partial_startup_failure_preserves_borrowed_resources(resources):
    ctx = {"session_factory": resources.factory, "tag_http_client": resources.client}
    resources.create_gateway.side_effect = RuntimeError("gateway")
    with pytest.raises(RuntimeError, match="gateway"):
        await main._startup(ctx)
    resources.client.aclose.assert_not_awaited()
    resources.engine.dispose.assert_not_awaited()
    resources.create_engine.assert_not_called()
    assert ctx == {"session_factory": resources.factory, "tag_http_client": resources.client}


@pytest.mark.anyio
@pytest.mark.parametrize("enabled,dry_run,expected", [
    (False, None, True), (True, None, False),
    (False, True, True), (True, True, True),
    (False, False, False), (True, False, False),
])
async def test_cleanup_routes_flags_and_reuses_borrowed_factory(
    resources, monkeypatch, enabled, dry_run, expected,
):
    resources.settings.file_cleanup_enabled = enabled
    counts = {"files_deleted": 0, "busy": 0, "disabled": int(not enabled)}
    cleanup = AsyncMock(return_value=counts)
    monkeypatch.setattr(tasks, "cleanup_local_attachments", cleanup)
    ctx = {"session_factory": resources.factory}
    for _ in range(3):
        assert await tasks.cleanup_files(ctx, dry_run=dry_run) is counts
    assert cleanup.await_count == 3
    for call in cleanup.await_args_list:
        assert call.args == (resources.factory,)
        assert call.kwargs == {"dry_run": expected, "settings": resources.settings}
    assert ctx == {"session_factory": resources.factory}
    resources.create_engine.assert_not_called()
    resources.create_factory.assert_not_called()
    resources.create_client.assert_not_called()
    resources.create_gateway.assert_not_called()
    await main._shutdown(ctx)
    resources.engine.dispose.assert_not_awaited()
    assert ctx == {"session_factory": resources.factory}


@pytest.mark.anyio
@pytest.mark.parametrize("dry_run", [None, True, False])
async def test_disabled_cleanup_never_touches_storage(resources, monkeypatch, dry_run):
    from app.services import file_cleanup

    inventory_counts = {"pending": 2, "due": 3}
    repository = SimpleNamespace(
        inventory=AsyncMock(return_value=inventory_counts),
        collect_pending=AsyncMock(), due=AsyncMock(),
    )
    monkeypatch.setattr(file_cleanup, "FileCleanupRepository", lambda: repository)
    storage = Mock(side_effect=AssertionError("Storage must not be created"))
    monkeypatch.setattr(file_cleanup, "LocalFileStorage", storage)
    kb_repository = Mock(side_effect=AssertionError("KB must not be purged"))
    monkeypatch.setattr(file_cleanup, "KbRepository", kb_repository)
    ctx = {"session_factory": resources.factory}
    counts = await tasks.cleanup_files(ctx, dry_run=dry_run)
    if dry_run is False:
        assert counts["disabled"] == 1
        assert counts["files_deleted"] == 0
        resources.factory.assert_not_called()
        repository.inventory.assert_not_awaited()
    else:
        assert counts is inventory_counts
        repository.inventory.assert_awaited_once()
        assert repository.inventory.await_args.args == (resources.session,)
        assert repository.inventory.await_args.kwargs["grace_days"] == 7
        resources.session.__aenter__.assert_awaited_once()
        resources.session.__aexit__.assert_awaited_once()
    repository.collect_pending.assert_not_awaited()
    repository.due.assert_not_awaited()
    storage.assert_not_called()
    kb_repository.assert_not_called()
    resources.session.commit.assert_not_awaited()
    resources.create_engine.assert_not_called()
    assert ctx == {"session_factory": resources.factory}


@pytest.mark.anyio
async def test_cleanup_busy_returns_counts_and_logs_only_counts(resources, monkeypatch, caplog):
    monkeypatch.setattr(tasks.logger, "disabled", False)
    counts = {"files_deleted": 0, "failed": 0, "busy": 1, "disabled": 0}
    cleanup = AsyncMock(return_value=counts)
    monkeypatch.setattr(tasks, "cleanup_local_attachments", cleanup)
    ctx = {"session_factory": resources.factory}
    with caplog.at_level("INFO", logger=tasks.__name__):
        assert await tasks.cleanup_files(ctx, dry_run=False) is counts
    assert len(caplog.records) == 1
    assert caplog.records[0].getMessage() == f"File cleanup counts: {counts}"
    cleanup.assert_awaited_once_with(
        resources.factory, dry_run=False, settings=resources.settings
    )


@pytest.mark.anyio
async def test_cleanup_unexpected_error_propagates_without_closing_borrowed_resources(
    resources, monkeypatch, caplog,
):
    monkeypatch.setattr(tasks.logger, "disabled", False)
    failure = RuntimeError("unexpected cleanup failure")
    cleanup = AsyncMock(side_effect=failure)
    monkeypatch.setattr(tasks, "cleanup_local_attachments", cleanup)
    ctx = {"session_factory": resources.factory}
    with caplog.at_level("INFO", logger=tasks.__name__):
        with pytest.raises(RuntimeError) as caught:
            await tasks.cleanup_files(ctx)
    assert caught.value is failure
    assert caplog.records == []
    assert ctx == {"session_factory": resources.factory}
    resources.engine.dispose.assert_not_awaited()
    resources.create_engine.assert_not_called()


def test_ai_recovery_cron_is_periodic_without_gateway_retries():
    jobs = [job for job in main.WorkerSettings.cron_jobs
            if job.coroutine is tasks.process_ai_runs]
    assert len(jobs) == 1
    assert jobs[0].second == {15, 45}
    assert jobs[0].minute is None
    assert jobs[0].max_tries == 1
    assert jobs[0].timeout_s == 1800


def test_cleanup_registration_is_bounded_hourly_and_preserves_kb_schedule():
    functions = [
        function for function in main.WorkerSettings.functions
        if getattr(function, "coroutine", None) is tasks.cleanup_files
    ]
    assert len(functions) == 1
    assert functions[0].name == "cleanup_files"
    assert functions[0].timeout_s == 60
    assert functions[0].max_tries == 1
    jobs = [job for job in main.WorkerSettings.cron_jobs if job.coroutine is tasks.cleanup_files]
    assert len(jobs) == 1
    job = jobs[0]
    assert job.hour is None
    assert job.minute == 47
    assert job.second == 0
    assert job.run_at_startup is False
    assert job.unique is True
    assert job.timeout_s == 60
    assert job.max_tries == 1
    kb_jobs = [
        job for job in main.WorkerSettings.cron_jobs if job.coroutine is tasks.purge_kb_archive
    ]
    assert len(kb_jobs) == 1
    assert kb_jobs[0].hour == 3
    assert kb_jobs[0].minute == 17


@pytest.mark.anyio
async def test_worker_borrows_reservation_pool_without_closing_it(resources):
    ctx = {"upload_reservations": resources.reservations}
    factory = tasks._session_factory(ctx)
    factory.configure.assert_called_once_with(info={
        "upload_reservation_factory": resources.reservations.session_factory,
    })
    resources.create_reservations.assert_not_called()
    await main._shutdown(ctx)
    resources.reservations.close.assert_not_awaited()
    resources.engine.dispose.assert_awaited_once()
    assert ctx == {"upload_reservations": resources.reservations}
