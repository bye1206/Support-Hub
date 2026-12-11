import hashlib
import hmac
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import exists, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Channel,
    Conversation,
    DialogMode,
    HelpedOffer,
    Message,
    MessageAuthorType,
    Ticket,
    TicketStatus,
    UserIdentity,
)
from app.repositories.outbox import OutboxRepository
from app.services._tx import unit_of_work
from app.services.messages import MessageService
from app.services.tickets import TicketService


def sign_helped_offer(message_id: str | uuid.UUID, secret: str) -> str:
    return hmac.new(secret.encode(), str(message_id).encode(), hashlib.sha256).hexdigest()


def sign_rating_offer(ticket_id: str | uuid.UUID, secret: str) -> str:
    """Native rating-button callback signature (stage B, 2026-12-11).

    Same HMAC scheme as the helped offer: the ticket id is the signed value,
    the bot webhook secret never leaves the server in the button URL.
    """
    return sign_helped_offer(ticket_id, secret)


@dataclass(frozen=True)
class HelpedClickResult:
    accepted: bool = False
    post_id: str | None = None
    answer_text: str | None = None


async def register_offer(
    session: AsyncSession, *, message_id: uuid.UUID, ticket_id: uuid.UUID,
    conversation_id: uuid.UUID,
) -> None:
    message = await session.get(Message, message_id)
    ticket = await session.get(Ticket, ticket_id)
    if (
        message is None or message.conversation_id != conversation_id
        or message.author_type != MessageAuthorType.AI
        or ticket is None or ticket.conversation_id != conversation_id
    ):
        raise ValueError("Helped offer must belong to an AI answer and its ticket")
    await session.execute(
        pg_insert(HelpedOffer)
        .values(message_id=message_id, ticket_id=ticket_id, conversation_id=conversation_id)
        .on_conflict_do_nothing(index_elements=["message_id"])
    )


async def record_offer_post(
    session: AsyncSession, *, message_id: uuid.UUID, post_id: str,
) -> None:
    if not post_id:
        return
    await session.execute(
        update(HelpedOffer)
        .where(HelpedOffer.message_id == message_id, HelpedOffer.post_id.is_(None))
        .values(post_id=post_id)
    )


async def consume_offer(
    session: AsyncSession, *, message_id: uuid.UUID, choice: str,
    external_user_id: str, external_channel_id: str, callback_post_id: str | None = None,
) -> HelpedClickResult:
    if (
        choice not in ("yes", "no") or not external_user_id or not external_channel_id
        or not callback_post_id
    ):
        return HelpedClickResult()
    async with unit_of_work(session):
        offer = await session.get(HelpedOffer, message_id)
        if offer is None:
            return HelpedClickResult()
        conversation = await session.scalar(
            select(Conversation).where(Conversation.id == offer.conversation_id).with_for_update()
        )
        offer = await session.scalar(
            select(HelpedOffer).where(HelpedOffer.message_id == message_id)
            .with_for_update().execution_options(populate_existing=True)
        )
        if (
            offer is None or conversation is None or not offer.active or offer.choice is not None
            or not offer.post_id or offer.post_id != callback_post_id
        ):
            return HelpedClickResult()
        ticket = await session.get(Ticket, offer.ticket_id)
        answer = await session.get(Message, offer.message_id)
        channel = (
            await session.get(Channel, conversation.channel_id)
            if conversation.channel_id else None
        )
        if (
            ticket is None or ticket.conversation_id != conversation.id
            or ticket.user_id != conversation.user_id
            or ticket.status != TicketStatus.AI_PROCESSING
            or conversation.mode != DialogMode.AI_ACTIVE
            or channel is None or channel.channel_type != "tag"
            or channel.external_channel_id != external_channel_id
            or answer is None or answer.author_type != MessageAuthorType.AI
            or answer.conversation_id != conversation.id
        ):
            return HelpedClickResult()
        identity = await session.scalar(
            select(UserIdentity.id).where(
                UserIdentity.channel_type == "tag",
                UserIdentity.external_user_id == external_user_id,
                UserIdentity.user_id == ticket.user_id,
            )
        )
        if identity is None:
            return HelpedClickResult()
        newer_ai = await session.scalar(select(exists().where(
            Message.conversation_id == conversation.id,
            Message.author_type == MessageAuthorType.AI,
            Message.sequence_no > answer.sequence_no,
        )))
        newer_user = await session.scalar(select(exists().where(
            Message.conversation_id == conversation.id,
            Message.author_type == MessageAuthorType.USER,
            Message.sequence_no > answer.sequence_no,
        )))
        if newer_ai or newer_user:
            return HelpedClickResult()
        offer.active = False
        offer.choice = choice
        offer.consumed_at = datetime.now(UTC)
        await session.flush()
        if choice == "yes":
            await TicketService().resolve_followup_confirmation(session, ticket)
            conversation.ai_followup_question_at = None
            conversation.ai_followup_close_at = None
            conversation.ai_followup_question_sent_at = None
            payload: dict[str, str | int] = {
                "conversation_id": str(conversation.id),
                "ticket_id": str(ticket.id),
                "offer_message_id": str(message_id),
            }
            if conversation.ai_chat_id is not None:
                payload["chat_id"] = conversation.ai_chat_id
            await OutboxRepository().register(
                session, event_type="ai.helped_yes", aggregate_type="conversation",
                aggregate_id=conversation.id, idempotency_key=f"ai.helped_yes:{message_id}",
                payload=payload,
            )
        else:
            await MessageService().handle_incoming_user_message(
                session, channel_type="tag", external_user_id=external_user_id,
                text="Нет", external_post_id=f"helped:no:{message_id}",
                channel_id=conversation.channel_id,
            )
        await OutboxRepository().register(
            session,
            event_type="tag.helped_card_clear",
            aggregate_type="message",
            aggregate_id=message_id,
            idempotency_key=f"tag.helped_card_clear:{message_id}",
            payload={"post_id": offer.post_id, "text": answer.text},
        )
        return HelpedClickResult(True, offer.post_id, answer.text)
