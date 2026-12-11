"""ARQ worker tasks.

Tasks accept an optional `session_factory` in the arq context so tests can
inject a test-DB factory; production builds one from the app settings.
"""

import logging
import uuid
from datetime import UTC, datetime
from typing import Any

import httpx
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import get_settings
from app.domain.exceptions import StateConflict, TransitionNotAllowed
from app.infra.db import UPLOAD_RESERVATION_FACTORY, UploadReservationDatabase
from app.infra.redis_client import EVENTS_CHANNEL, RedisClient
from app.integrations.tag.dispatch import RoutingOutboxHandler, build_default_outbox_handler
from app.models import Conversation, HelpedOffer, OutboxEvent
from app.repositories.conversations import ConversationRepository
from app.services.ai_runs import AiRunService, build_gateway_from_settings
from app.services.file_cleanup import cleanup_local_attachments
from app.services.operator_presence_guard import sweep
from app.services.outbox import OutboxService, resolve_all_for_source
from app.services.sessions import SessionService
from app.services.tickets import TicketService

logger = logging.getLogger(__name__)

_FACTORY_KEY = "session_factory"
_HANDLER_KEY = "outbox_handler"
_GATEWAY_KEY = "ai_gateway"


def _session_factory(ctx: dict[str, Any]) -> async_sessionmaker[AsyncSession]:
    factory = ctx.get(_FACTORY_KEY)
    if factory is not None:
        return factory
    engine = ctx.get("db_engine")
    if engine is None:
        engine = create_async_engine(
            get_settings().database_url,
            pool_pre_ping=True,
            pool_size=5,
            max_overflow=5,
        )
        ctx["db_engine"] = engine
        ctx["_owns_db_engine"] = True
    factory = async_sessionmaker(engine, expire_on_commit=False)
    ctx[_FACTORY_KEY] = factory
    ctx["_owns_session_factory"] = True
    reservations = ctx.get("upload_reservations")
    if reservations is None:
        reservations = UploadReservationDatabase(engine.url)
        ctx["upload_reservations"] = reservations
        ctx["_owns_upload_reservations"] = True
    factory.configure(info={UPLOAD_RESERVATION_FACTORY: reservations.session_factory})
    return factory


def _outbox_handler(ctx: dict[str, Any]) -> RoutingOutboxHandler:
    handler = ctx.get(_HANDLER_KEY)
    if handler is not None:
        return handler

    async def fallback(event: OutboxEvent) -> None:
        if event.event_type == "notification.delivery_resolved":
            async with _session_factory(ctx)() as session, session.begin():
                await resolve_all_for_source(session, uuid.UUID(event.payload["source_event_id"]))
            return
        if event.event_type == "stats.dialog_event":
            await _deliver_stats_push(ctx, event)
            return
        if event.event_type in {
            "message.created", "specialist.left", "note.created", "notifications.changed",
            "operator.changed", "operator.alert",
        } or (
            event.event_type == "tickets.changed"
            and (event.payload or {}).get("reason") == "interaction_rating.created"
        ):
            import asyncio
            import json

            redis = ctx.get("redis")
            if redis is None:
                raise RuntimeError("Workspace event publisher unavailable")
            await asyncio.wait_for(
                redis.publish(
                    EVENTS_CHANNEL,
                    json.dumps({
                        "type": event.event_type,
                        "payload": event.payload,
                        "event_id": str(event.id),
                    }),
                ),
                timeout=1.0,
            )
            return
        if event.event_type == "ai.helped_yes":
            redis = ctx.get("redis")
            if redis is None:
                raise RuntimeError("AI statistics queue unavailable")
            await redis.enqueue_job(
                "send_helped_yes_stats", event.payload["offer_message_id"]
            )
            return
        if event.event_type == "message.user_received":
            redis = ctx.get("redis")
            message_id = (event.payload or {}).get("message_id")
            if redis is not None and message_id is not None:
                # Re-enqueue is harmless: run registration dedups by
                # (input_message_id, attempt_no).
                await redis.enqueue_job("process_ai_runs", str(message_id))
        # Realtime fan-out to workspace clients (stage 7): published after
        # commit, at-least-once; clients reconcile over REST on reconnect.
        redis_any = ctx.get("redis")
        if redis_any is not None:
            import json

            try:
                await redis_any.publish(
                    EVENTS_CHANNEL,
                    json.dumps(
                        {
                            "type": event.event_type,
                            "payload": event.payload or {},
                            "event_id": str(event.id),
                        }
                    ),
                )
            except Exception:  # noqa: BLE001 - notification, never critical
                logger.warning("WS event publish failed for %s", event.id)
        logger.info(
            "Outbox event dispatched: type=%s key=%s aggregate=%s/%s",
            event.event_type,
            event.idempotency_key,
            event.aggregate_type,
            event.aggregate_id,
        )

    handler = build_default_outbox_handler(
        session_factory=_session_factory(ctx),
        http_client=ctx.get("tag_http_client"),
        fallback=fallback,
    )
    ctx[_HANDLER_KEY] = handler
    ctx["_owns_outbox_handler"] = True
    return handler


def _ai_gateway(ctx: dict[str, Any]) -> Any:
    gateway = ctx.get(_GATEWAY_KEY)
    if gateway is not None:
        return gateway
    gateway = build_gateway_from_settings()
    ctx[_GATEWAY_KEY] = gateway
    ctx["_owns_ai_gateway"] = True
    return gateway


async def _deliver_stats_push(ctx: dict[str, Any], event: OutboxEvent) -> None:
    """Orchestrator push delivery (tech doc v1.1 §6, 2026-12-11): POST the
    full dialog snapshot to the dashboard endpoint. 2xx = delivered;
    anything else (including an unconfigured endpoint) raises so the event
    stays in the outbox and is retried with a growing pause - nothing is
    silently dropped."""
    settings = get_settings()
    if not settings.stats_push_url or not settings.stats_push_token:
        raise RuntimeError(
            "Stats push not configured (STATS_PUSH_URL/STATS_PUSH_TOKEN); "
            f"event {event.id} kept in the outbox queue"
        )
    item = (event.payload or {}).get("item")
    if not item:
        logger.error("Stats push event %s has no snapshot payload", event.id)
        return
    # Corp endpoints (e.g. rag-dash.corp.tander.ru) chain to the corporate
    # root CA, absent from the httpx/certifi bundle: verify against the
    # configured PEM (system bundle or corp CA file) when provided.
    verify: bool | str = settings.stats_push_ca_file or True
    async with httpx.AsyncClient(timeout=10.0, verify=verify) as client:
        response = await client.post(
            settings.stats_push_url,
            json=item,
            headers={"Authorization": f"Bearer {settings.stats_push_token}"},
        )
    if not 200 <= response.status_code < 300:
        raise RuntimeError(
            f"Stats push failed: HTTP {response.status_code}: {response.text[:200]}"
        )


async def process_outbox(ctx: dict[str, Any], batch_size: int = 10) -> int:
    """Lease and dispatch pending outbox events (at-least-once)."""
    factory = _session_factory(ctx)
    async with factory() as session:
        dispatched = await OutboxService(handler=_outbox_handler(ctx)).process_batch(
            session, batch_size=batch_size
        )
    if dispatched:
        logger.info("Outbox batch dispatched: %s", dispatched)
    return dispatched


async def process_ai_runs(
    ctx: dict[str, Any], message_id: str | None = None, limit: int = 10
) -> int:
    """Stage 6: register (dedup) the run for the ingested message, then run
    every pending dialog against the gateway (synchronous, no retries)."""
    service = AiRunService(
        gateway=_ai_gateway(ctx), indicator_sender=_outbox_handler(ctx).indicator_sender
    )
    factory = _session_factory(ctx)
    if message_id is not None:
        await service.ensure_run_for_message(factory, uuid.UUID(message_id))
    else:
        await service.recover_stale_runs(factory, limit=limit)
    processed = await service.process_pending(factory, limit=limit)
    if processed:
        await _publish_tickets_changed(ctx)
    return processed


async def send_helped_yes_stats(ctx: dict[str, Any], offer_message_id: str) -> None:
    offer_id = uuid.UUID(offer_message_id)
    async with _session_factory(ctx)() as session:
        claimed = await session.scalar(
            update(HelpedOffer)
            .where(
                HelpedOffer.message_id == offer_id,
                HelpedOffer.choice == "yes",
                HelpedOffer.stats_started_at.is_(None),
            )
            .values(stats_started_at=datetime.now(UTC))
            .returning(HelpedOffer.conversation_id)
        )
        if claimed is None:
            await session.commit()
            return
        conversation = await session.get(Conversation, claimed)
        chat_id = conversation.ai_chat_id if conversation is not None else None
        user_id = conversation.user_id if conversation is not None else None
        await session.commit()
    if chat_id is None or user_id is None:
        logger.warning("Helped YES has no gateway chat: offer=%s", offer_id)
        return
    try:
        await _ai_gateway(ctx).send_message(
            chat_id=chat_id, query="__helped_yes__", x_user_id=str(user_id)
        )
    except Exception:
        logger.exception("Helped YES statistics failed (no retry): offer=%s", offer_id)


async def _publish_tickets_changed(ctx: dict[str, Any]) -> None:
    """Owner (2026-12-08, bug report): an applied AI answer changes the queue
    (operator handoff -> assignment, resolved, row time), but the worker path
    only produced PERSONAL notification events — the "вам назначен"
    notification arrived instantly while the operator's queue waited for the
    next 15 s poll. One broadcast per processed batch keeps the queue in the
    same instant rhythm as the notifications; a missed publish is harmless
    (the poll reconciles)."""
    import asyncio
    import json

    redis = ctx.get("redis")
    if redis is None:
        return
    try:
        await asyncio.wait_for(
            redis.publish(EVENTS_CHANNEL, json.dumps({"type": "tickets.changed"})),
            timeout=1.0,
        )
    except Exception:  # noqa: BLE001 - a missed refresh is not critical
        logger.warning("tickets.changed publish failed after AI run")


async def sweep_operator_presence(ctx: dict[str, Any]) -> int:
    redis = RedisClient(get_settings().redis_url)
    try:
        return await sweep(_session_factory(ctx), redis)
    finally:
        await redis.close()


async def expire_sessions(ctx: dict[str, Any]) -> int:
    """P-05: mark sessions whose 3 hours are over, then close the tickets
    whose dialogs no longer have a live session (owner rule 2026-11-17:
    the timeout closes the ticket, the user gets a farewell note in Tag)."""
    factory = _session_factory(ctx)
    async with factory() as session:
        expired = await SessionService().expire_due(session)
        await session.commit()
    closed = await TicketService().close_timed_out(factory)
    if expired or closed:
        logger.info("Sessions expired: %s; tickets timeout-closed: %s", expired, closed)
    return expired


async def process_ai_followups(ctx: dict[str, Any]) -> int:
    """Owner request (2026-12-08): the AI-stage follow-up "15+10" — after 15
    minutes of user silence the dialog gets the "решена?" prompt, after 10
    more minutes it auto-closes (RESOLVED + rating card). Deadlines live in
    the DB (conversations), so restarts lose nothing (the orchestrator's
    lesson — their in-memory timers died on restarts)."""
    factory = _session_factory(ctx)
    now = datetime.now(UTC)
    async with factory() as session:
        due_ids = await ConversationRepository().list_followup_due_ids(session, now=now)
        await session.commit()
    processed = 0
    for conversation_id in due_ids:
        async with factory() as session:
            try:
                if await TicketService().process_followup_due(
                    session, conversation_id, now=now
                ):
                    processed += 1
            except (StateConflict, TransitionNotAllowed) as exc:
                logger.warning("AI follow-up skipped for %s: %s", conversation_id, exc)
    if processed:
        await _publish_tickets_changed(ctx)
    return processed


async def check_sla_breaches(ctx: dict[str, Any]) -> int:
    """Owner request (2026-11-19): flag OPEN tickets whose 15-minute
    operator-reply deadline has passed. The history gets a breach row and
    the workspace refreshes over WS (the SLA card turns red)."""
    breached = await TicketService().breach_overdue_slas(_session_factory(ctx))
    if breached:
        logger.info("SLA breached: %s", breached)
    return breached


async def cleanup_files(ctx: dict[str, Any], dry_run: bool | None = None) -> dict[str, int]:
    settings = get_settings()
    counts = await cleanup_local_attachments(
        _session_factory(ctx),
        dry_run=not settings.file_cleanup_enabled if dry_run is None else dry_run,
        settings=settings,
    )
    logger.info("File cleanup counts: %s", counts)
    return counts


async def purge_kb_archive(ctx: dict[str, Any]) -> int:
    """Owner rule (2026-11-25): a knowledge-base article deleted by an
    operator sits in 'Недавно удалённые' for 14 days, then disappears
    for good. This daily sweep does the disappearing."""
    from app.repositories.kb import KbRepository

    async with _session_factory(ctx)() as session:
        purged = await KbRepository().purge_expired(session)
        await session.commit()
    if purged:
        logger.info("KB archive purged: %s article(s)", purged)
    return purged


async def refresh_ad_info_backfill(ctx: dict[str, Any], batch_size: int = 5) -> int:
    """Owner report (2026-11-20): a brand-new user sits in the queue with
    only the Tag name — AD data appears only after an operator opens the
    card manually. This sweep prefetches AD cards for users that have none
    yet (newest first), so the queue is complete without manual clicks.
    Failures are logged with the reason and retried on the next tick."""
    from sqlalchemy import desc, select

    from app.models import User
    from app.services.ad_info import AdInfoService

    settings = get_settings()
    if not settings.ldap_service_user_dn or not settings.ldap_service_password:
        return 0
    factory = _session_factory(ctx)
    refreshed = 0
    async with factory() as session:
        ids = (
            await session.scalars(
                select(User.id)
                .where(User.ad_synced_at.is_(None))
                .order_by(desc(User.created_at))
                .limit(batch_size)
            )
        ).all()
        for user_id in ids:
            try:
                info = await AdInfoService().get_for_user(session, user_id)
            except LookupError:
                continue
            if info.get("available"):
                refreshed += 1
    if refreshed:
        logger.info("AD backfill: refreshed %s user card(s)", refreshed)
    return refreshed
