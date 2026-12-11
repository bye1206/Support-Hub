"""Routing dispatcher: maps outbox event types to delivery consumers.

- message.outbound -> TagBotClient (stage 5)
- message.user_received -> AI orchestration trigger (stage 6; log-only here)
- anything else -> log (proves the pipeline without discarding events silently)
"""

import logging
from typing import Protocol

import httpx
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import get_settings
from app.integrations.tag import bot_client
from app.integrations.tag.bot_client import TagBotClient
from app.integrations.tag.direct import TagDirectSender
from app.models import OutboxEvent
from app.services.outbox import LoggingOutboxHandler

logger = logging.getLogger(__name__)

BOT_MESSAGES_PATH = bot_client.BOT_MESSAGES_PATH


class _FallbackHandler(Protocol):
    async def __call__(self, event: OutboxEvent) -> None: ...


class _BotSender(Protocol):
    async def send_message(self, payload: dict) -> None: ...


class RoutingOutboxHandler:
    """Dispatch one leased outbox event to its consumer by event_type."""

    def __init__(
        self, bot: _BotSender, fallback: _FallbackHandler, *, owns_bot: bool = False
    ) -> None:
        self._bot = bot
        self._fallback = fallback
        self._owns_bot = owns_bot

    async def aclose(self) -> None:
        if self._owns_bot:
            self._owns_bot = False
            close = getattr(self._bot, "aclose", None)
            if close is not None:
                await close()

    @property
    def indicator_sender(self) -> TagDirectSender | None:
        return self._bot if isinstance(self._bot, TagDirectSender) else None

    async def __call__(self, event: OutboxEvent) -> None:
        if event.event_type == "tag.helped_card_clear":
            sender = self.indicator_sender
            if sender is not None:
                await sender.replace_post_card(
                    event.payload["post_id"], event.payload["text"]
                )
            return
        if event.event_type == "tag.indicator_cleanup":
            sender = self.indicator_sender
            if sender is not None:
                text = event.payload.get("text")
                if text:
                    await sender.replace_processing_indicator(event.payload["post_id"], text)
                else:
                    await sender.remove_processing_indicator(event.payload["post_id"])
            return
        if event.event_type == "message.outbound":
            # Payload keys are produced by MessageService, never client input.
            await self._bot.send_message(event.payload)
            return
        await self._fallback(event)


def build_default_outbox_handler(
    session_factory: async_sessionmaker[AsyncSession] | None = None,
    *,
    http_client: httpx.AsyncClient | None = None,
    fallback: _FallbackHandler | None = None,
) -> RoutingOutboxHandler:
    """Production wiring: real bot client + LoggingOutboxHandler as fallback."""
    settings = get_settings()
    # LoggingOutboxHandler covers stage-6 events (AI trigger) until stage 6.
    if settings.tag_direct_mode:
        # Owner request 2026-11-13: direct Mattermost delivery. The sender
        # resolves message text / external channel from the DB itself.
        from app.integrations.tag.direct import TagDirectSender

        bot: _BotSender = TagDirectSender(
            settings, session_factory=session_factory, http_client=http_client
        )
    else:
        bot = TagBotClient(
            base_url=settings.bot_internal_base_url,
            service_token=(settings.support_hub_to_bot_token or None),
        )
    return RoutingOutboxHandler(
        bot=bot,
        fallback=fallback if fallback is not None else LoggingOutboxHandler(),
        owns_bot=True,
    )
