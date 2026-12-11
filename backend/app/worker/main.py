"""ARQ worker settings: `python -m app.worker` runs it against the live Redis."""

import logging
from typing import Any

import httpx
from arq import cron, func
from arq.connections import RedisSettings

from app.config import get_settings
from app.worker.tasks import (
    _ai_gateway,
    _outbox_handler,
    _session_factory,
    check_sla_breaches,
    cleanup_files,
    expire_sessions,
    process_ai_followups,
    process_ai_runs,
    process_outbox,
    purge_kb_archive,
    refresh_ad_info_backfill,
    send_helped_yes_stats,
    sweep_operator_presence,
)

logger = logging.getLogger(__name__)


def _redis_settings() -> RedisSettings:
    settings = get_settings()
    return RedisSettings.from_dsn(settings.redis_url)


async def _startup(ctx: dict[str, Any]) -> None:
    """Start the Tag direct WebSocket listener HERE, in the single worker
    process (2026-11-17). It used to live in the API lifespan — with several
    uvicorn workers every process would listen and double-process DMs."""
    try:
        settings = get_settings()
        factory = _session_factory(ctx)
        if settings.tag_direct_mode and ctx.get("tag_http_client") is None:
            ctx["tag_http_client"] = httpx.AsyncClient(
                base_url=settings.mattermost_base_url.rstrip("/"),
                timeout=5.0,
                headers={"Authorization": f"Bearer {settings.mattermost_bot_token}"},
            )
            ctx["_owns_tag_http_client"] = True
        _outbox_handler(ctx)
        _ai_gateway(ctx)
        if not settings.tag_direct_mode or ctx.get("tag_listener") is not None:
            return
        from app.integrations.tag.direct import (
            TagDirectListener,
            fetch_bot_user_id,
            ingest_direct_message,
        )

        try:
            me = await fetch_bot_user_id(settings, http_client=ctx["tag_http_client"])
        except Exception:
            logger.exception("Tag direct: /users/me failed; listener not started")
            return
        if me is None:
            return
        listener = TagDirectListener(
            settings,
            factory,
            lambda fields: ingest_direct_message(factory, fields),
            me_user_id=me,
            http_client=ctx["tag_http_client"],
        )
        ctx["tag_listener"] = listener
        ctx["_owns_tag_listener"] = True
        listener.start()
        logger.info("Tag direct listener started in worker (bot user %s)", me)
    except BaseException:
        try:
            await _shutdown(ctx)
        except BaseException as exc:
            logger.error("Worker startup cleanup failed: %s", type(exc).__name__)
        raise


async def _shutdown(ctx: dict[str, Any]) -> None:
    failure: BaseException | None = None
    closed: set[int] = set()
    for key, method in (
        ("tag_listener", "stop"),
        ("outbox_handler", "aclose"),
        ("ai_gateway", "aclose"),
        ("tag_http_client", "aclose"),
        ("upload_reservations", "close"),
        ("db_engine", "dispose"),
    ):
        if not ctx.pop(f"_owns_{key}", False):
            continue
        resource = ctx.pop(key, None)
        if resource is None or id(resource) in closed:
            continue
        closed.add(id(resource))
        try:
            await getattr(resource, method)()
        except BaseException as exc:
            logger.error("Worker resource cleanup failed: %s (%s)", key, type(exc).__name__)
            if failure is None:
                failure = exc
    if ctx.pop("_owns_session_factory", False):
        ctx.pop("session_factory", None)
    if failure is not None:
        raise failure


class WorkerSettings:
    # process_ai_runs: the gateway answers in 30-60 s per dialog (contract §5),
    # one task may process up to `limit` dialogs -> generous per-task timeout;
    # max_tries=1: gateway POSTs are NOT idempotent (D-043), no auto-retries.
    functions = [
        process_outbox,
        expire_sessions,
        func(process_ai_runs, timeout=1800, max_tries=1),
        func(send_helped_yes_stats, timeout=180, max_tries=1),
        process_ai_followups,
        sweep_operator_presence,
        func(cleanup_files, timeout=60, max_tries=1),
    ]
    redis_settings = _redis_settings()

    # Session expiry runs every minute; expiry is idempotent (P-05).
    cron_jobs = [
        cron(process_ai_runs, second={15, 45}, run_at_startup=False,
             timeout=1800, max_tries=1),
        cron(expire_sessions, minute=set(range(60)), run_at_startup=False),
        cron(sweep_operator_presence, minute=set(range(60)), run_at_startup=False),
        # Owner request (2026-11-19): the 15-minute reply SLA — the breach
        # sweep runs every minute (idempotent: one flag per ticket).
        cron(check_sla_breaches, minute=set(range(60)), run_at_startup=False),
        # Owner request (2026-12-08): the follow-up "15+10" — the sweep runs
        # every minute; conditions are re-checked per dialog in-transaction.
        cron(process_ai_followups, minute=set(range(60)), run_at_startup=False),
        # Outbox dispatch loop: nothing else enqueues process_outbox, so the
        # worker must poll by itself. Every 2 s keeps reply latency near-
        # instant (owner 2026-11-18: queue/chat updates must feel live);
        # processing is at-least-once and idempotent by idempotency_key.
        cron(process_outbox, second=set(range(0, 60, 2)), run_at_startup=True),
        # Owner report (2026-11-20): prefetch AD cards for new users so the
        # queue shows the full profile without a manual "Обновить из AD".
        cron(refresh_ad_info_backfill, minute=set(range(0, 60, 5))),
        # Owner rule (2026-11-25): the KB archive keeps deleted articles
        # for 14 days; the daily sweep purges what is older.
        cron(purge_kb_archive, hour=3, minute=17),
        cron(cleanup_files, minute=47, run_at_startup=False, timeout=60, max_tries=1),
    ]

    on_startup: Any = _startup
    on_shutdown: Any = _shutdown
    max_jobs = 10
    job_timeout = 60


if __name__ == "__main__":
    from arq.worker import run_worker

    # arq exposes run_worker for its own WorkerSettingsBase subclassing; our
    # script-class matches the runtime contract but not the stub.
    run_worker(WorkerSettings)  # type: ignore[arg-type]