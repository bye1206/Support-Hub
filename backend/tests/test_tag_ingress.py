"""Integration tests of the Tag ingress webhook on real PostgreSQL (stage 5).

Token plumbing: get_settings() is lru_cached process-wide, so the token is
injected via environment with an explicit cache reset in the fixture.
"""

import asyncio
from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.config import get_settings
from app.infra.container import Dependencies
from app.infra.db import DatabaseClient
from app.main import create_app
from app.models import (
    Channel,
    Conversation,
    HelpedOffer,
    Message,
    MessageAuthorType,
    OutboxEvent,
    Ticket,
    TicketStatus,
)
from app.services.helped_buttons import (
    record_offer_post,
    register_offer,
    sign_helped_offer,
    sign_rating_offer,
)
from app.services.messages import MessageService
from tests.conftest import TEST_DB_URL
from tests.fakes import FakeProbe

TOKEN = "test-bot-token-123"


@pytest.fixture
def bot_token_env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("BOT_TO_SUPPORT_HUB_TOKEN", TOKEN)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def api_deps():
    db = DatabaseClient(TEST_DB_URL)
    deps = Dependencies(db=db, redis=FakeProbe())  # type: ignore[arg-type]
    yield deps
    asyncio.run(db.close())


@pytest.fixture
def client(bot_token_env, api_deps) -> Iterator[TestClient]:
    # Context manager keeps ONE portal/event loop for all requests: asyncpg
    # connections are event-loop-bound and die with a per-request loop.
    with TestClient(create_app(deps=api_deps)) as test_client:
        yield test_client


def headers(token: str = TOKEN) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def payload(**overrides: object) -> dict:
    base = dict(
        team_id="team-1",
        team_domain="corp",
        channel_id="chan-1",
        channel_name="support-dm",
        timestamp="2026-11-09T12:00:00+03:00",
        user_id="tag-user-9",
        user_name="Anna Smirnova",
        post_id="post-100",
        text="Входящее через API",
        file_ids=["file-1"],
    )
    base.update(overrides)
    return base


def create_helped_offer(client: TestClient, *, post_id: str | None = None) -> tuple[str, str]:
    incoming = client.post(
        "/api/v1/integrations/tag/messages", json=payload(file_ids=[]), headers=headers()
    )
    assert incoming.status_code == 200
    conversation_id = incoming.json()["conversation_id"]
    ticket_id = incoming.json()["ticket_id"]

    async def setup() -> str:
        import uuid

        engine = create_async_engine(TEST_DB_URL)
        factory = async_sessionmaker(engine, expire_on_commit=False)
        try:
            async with factory() as session:
                answer = await MessageService().add_ai_reply(
                    session, conversation_id=uuid.UUID(conversation_id), text="Готовый ответ"
                )
                async with session.begin():
                    await register_offer(
                        session, message_id=answer.message.id,
                        ticket_id=uuid.UUID(ticket_id),
                        conversation_id=uuid.UUID(conversation_id),
                    )
                    if post_id:
                        await record_offer_post(
                            session, message_id=answer.message.id, post_id=post_id
                        )
                return str(answer.message.id)
        finally:
            await engine.dispose()

    return asyncio.run(setup()), ticket_id


def helped_url(message_id: str) -> str:
    return (
        "/api/v1/integrations/tag/helped?signature="
        f"{sign_helped_offer(message_id, TOKEN)}"
    )


def test_helped_yes_resolves_once(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    message_id, ticket_id = create_helped_offer(client, post_id="answer-post")
    edits: list[tuple[str, str]] = []

    async def replace(_self, post: str, text: str) -> None:
        edits.append((post, text))

    async def close(_self) -> None:
        pass

    monkeypatch.setattr("app.api.tag_ingress.TagDirectSender.replace_post_card", replace)
    monkeypatch.setattr("app.api.tag_ingress.TagDirectSender.aclose", close)
    url = helped_url(message_id)
    click = dict(
        context={"message_id": message_id, "choice": "yes"},
        user_id="tag-user-9", channel_id="chan-1", post_id="answer-post",
    )
    assert client.post("/api/v1/integrations/tag/helped", json=click).status_code == 401
    assert client.post(
        "/api/v1/integrations/tag/helped", json=click, headers=headers()
    ).status_code == 401
    assert client.post(
        "/api/v1/integrations/tag/helped?token=" + TOKEN, json=click
    ).status_code == 401
    assert client.post(
        "/api/v1/integrations/tag/helped?signature=wrong", json=click
    ).status_code == 401
    assert client.post(
        "/api/v1/integrations/tag/helped?signature=" + TOKEN, json=click
    ).status_code == 401
    assert client.post(url, json={**click, "post_id": "wrong-post"}).status_code == 200
    assert client.post(
        url, json={k: v for k, v in click.items() if k != "post_id"}
    ).status_code == 200
    assert client.post(url, json={**click, "user_id": "intruder"}).status_code == 200
    assert client.post(url, json={**click, "channel_id": "wrong"}).status_code == 200
    assert edits == []
    assert client.post(url, json=click).status_code == 200
    click["context"]["choice"] = "no"
    assert client.post(url, json=click).status_code == 200
    assert edits == [("answer-post", "Готовый ответ")]

    async def check() -> None:
        import uuid

        engine = create_async_engine(TEST_DB_URL)
        try:
            async with async_sessionmaker(engine)() as session:
                offer = await session.get(HelpedOffer, uuid.UUID(message_id))
                ticket = await session.get(Ticket, uuid.UUID(ticket_id))
                events = list((await session.scalars(select(OutboxEvent).where(
                    OutboxEvent.event_type == "ai.helped_yes"
                ))).all())
                assert offer.choice == "yes"
                assert ticket.status == TicketStatus.RESOLVED
                assert len(events) == 1
                assert events[0].payload["offer_message_id"] == message_id
                card_events = list((await session.scalars(select(OutboxEvent).where(
                    OutboxEvent.event_type == "tag.helped_card_clear"
                ))).all())
                assert len(card_events) == 1
                assert card_events[0].payload["post_id"] == "answer-post"
                assert len((await session.scalars(select(Message).where(
                    Message.author_type == MessageAuthorType.USER
                ))).all()) == 1
        finally:
            await engine.dispose()

    asyncio.run(check())


def test_helped_no_creates_user_message_and_rejects_stale(client: TestClient) -> None:
    message_id, _ = create_helped_offer(client, post_id="answer-post")
    url = helped_url(message_id)
    click = dict(context={"message_id": message_id, "choice": "no"},
                  user_id="tag-user-9", channel_id="chan-1", post_id="answer-post")
    assert client.post(url, json={**click, "user_id": "intruder"}).status_code == 200
    assert client.post(url, json={**click, "channel_id": "wrong"}).status_code == 200
    assert client.post(url, json={**click, "post_id": "untrusted-post"}).status_code == 200
    assert client.post(url, json=click).status_code == 200
    assert client.post(url, json=click).status_code == 200

    async def check() -> None:
        import uuid

        engine = create_async_engine(TEST_DB_URL)
        try:
            async with async_sessionmaker(engine)() as session:
                offer = await session.get(HelpedOffer, uuid.UUID(message_id))
                rows = list((await session.scalars(select(Message).where(
                    Message.external_post_id == f"helped:no:{message_id}"
                ))).all())
                assert offer.choice == "no"
                assert len(rows) == 1
                assert rows[0].text == "Нет"
                assert (await session.scalar(select(OutboxEvent.id).where(
                    OutboxEvent.aggregate_id == rows[0].id,
                    OutboxEvent.event_type == "message.user_received",
                ))) is not None
        finally:
            await engine.dispose()

    asyncio.run(check())


def test_helped_rejects_offer_without_recorded_post(client: TestClient) -> None:
    message_id, ticket_id = create_helped_offer(client)
    click = dict(
        context={"message_id": message_id, "choice": "yes"},
        user_id="tag-user-9", channel_id="chan-1", post_id="answer-post",
    )
    assert client.post(helped_url(message_id), json=click).status_code == 200

    async def check() -> None:
        import uuid

        engine = create_async_engine(TEST_DB_URL)
        try:
            async with async_sessionmaker(engine)() as session:
                offer = await session.get(HelpedOffer, uuid.UUID(message_id))
                ticket = await session.get(Ticket, uuid.UUID(ticket_id))
                assert offer.active
                assert offer.choice is None
                assert ticket.status == TicketStatus.AI_PROCESSING
        finally:
            await engine.dispose()

    asyncio.run(check())


def test_helped_rejects_offer_after_user_reply(client: TestClient) -> None:
    message_id, ticket_id = create_helped_offer(client, post_id="answer-post")
    incoming = client.post(
        "/api/v1/integrations/tag/messages",
        json=payload(text="Новый вопрос", post_id="post-new", file_ids=[]),
        headers=headers(),
    )
    assert incoming.status_code == 200
    click = dict(context={"message_id": message_id, "choice": "yes"},
                  user_id="tag-user-9", channel_id="chan-1", post_id="answer-post")
    assert client.post(helped_url(message_id), json=click).status_code == 200

    async def check() -> None:
        import uuid

        engine = create_async_engine(TEST_DB_URL)
        try:
            async with async_sessionmaker(engine)() as session:
                offer = await session.get(HelpedOffer, uuid.UUID(message_id))
                ticket = await session.get(Ticket, uuid.UUID(ticket_id))
                assert offer.active
                assert offer.choice is None
                assert ticket.status == TicketStatus.AI_PROCESSING
        finally:
            await engine.dispose()

    asyncio.run(check())


def test_missing_token_is_unauthorized(client: TestClient) -> None:
    response = client.post("/api/v1/integrations/tag/messages", json=payload())
    assert response.status_code == 401
    body = response.json()
    assert body["error"]["code"] == "SERVICE_UNAUTHORIZED"
    assert "correlation_id" in body


def test_wrong_token_is_unauthorized(client: TestClient) -> None:
    response = client.post(
        "/api/v1/integrations/tag/messages", json=payload(), headers=headers("nope")
    )
    assert response.status_code == 401


def test_rating_click_accepts_native_signature_and_relay_token(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stage B (2026-12-11): native HMAC-signed clicks work, the orchestrator
    relay token keeps working during the transition, nothing else does."""
    import uuid

    incoming = client.post(
        "/api/v1/integrations/tag/messages", json=payload(file_ids=[]), headers=headers()
    )
    assert incoming.status_code == 200
    ticket_id = incoming.json()["ticket_id"]

    thanks: list[tuple[str, str]] = []

    async def replace(_self, post: str, text: str) -> None:
        thanks.append((post, text))

    async def close(_self) -> None:
        pass

    monkeypatch.setattr("app.api.tag_ingress.TagDirectSender.replace_post_card", replace)
    monkeypatch.setattr("app.api.tag_ingress.TagDirectSender.aclose", close)

    click = {
        "context": {"ticket_id": ticket_id, "score": 5},
        "user_id": "tag-user-9",
        "channel_id": "chan-1",
        "post_id": "post-100",
    }
    url = "/api/v1/integrations/tag/rating?signature=" + sign_rating_offer(ticket_id, TOKEN)
    assert client.post("/api/v1/integrations/tag/rating", json=click).status_code == 401
    assert client.post(
        "/api/v1/integrations/tag/rating?signature=wrong", json=click
    ).status_code == 401
    assert client.post(url, json=click).status_code == 200
    # Transitional: a card published before the switch still clicks via the relay.
    assert client.post(
        "/api/v1/integrations/tag/rating?token=" + TOKEN, json=click
    ).status_code == 200
    # Both clicks replace the card with the thank-you note (best effort).
    note = ("post-100", "Спасибо за оценку 5/5!")
    assert thanks == [note, note]

    async def check() -> None:
        from app.models import TicketRating

        engine = create_async_engine(TEST_DB_URL)
        try:
            async with async_sessionmaker(engine)() as session:
                rating = await session.scalar(
                    select(TicketRating).where(
                        TicketRating.ticket_id == uuid.UUID(ticket_id)
                    )
                )
                assert rating is not None
                assert rating.score == 5
        finally:
            await engine.dispose()

    asyncio.run(check())


def test_happy_path_creates_full_chain(client: TestClient) -> None:
    response = client.post(
        "/api/v1/integrations/tag/messages", json=payload(), headers=headers()
    )
    assert response.status_code == 200
    body = response.json()
    assert body["sequence_no"] == 1
    assert body["deduplicated"] is False
    assert body["conversation_created"] is True
    assert body["ticket_reopened"] is False

    async def check() -> None:
        engine = create_async_engine(TEST_DB_URL)
        factory = async_sessionmaker(engine, expire_on_commit=False)
        try:
            async with factory() as session:
                messages = list((await session.scalars(select(Message))).all())
                tickets = list((await session.scalars(select(Ticket))).all())
                channels = list((await session.scalars(select(Channel))).all())
                conversations = list(
                    (await session.scalars(select(Conversation))).all()
                )
                assert len(messages) == 1
                assert len(tickets) == 1
                assert len(conversations) == 1
                assert tickets[0].status == TicketStatus.AI_PROCESSING  # D-039
                assert messages[0].source_created_at is not None
                assert channels[0].channel_type == "tag"
                assert channels[0].external_channel_id == "chan-1"
        finally:
            await engine.dispose()


def test_duplicate_post_id_is_deduplicated(client: TestClient) -> None:
    first = client.post(
        "/api/v1/integrations/tag/messages", json=payload(), headers=headers()
    )
    second = client.post(
        "/api/v1/integrations/tag/messages", json=payload(), headers=headers()
    )
    assert first.status_code == second.status_code == 200
    assert second.json()["message_id"] == first.json()["message_id"]
    assert second.json()["deduplicated"] is True


def test_invalid_timestamp_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/integrations/tag/messages",
        json=payload(timestamp="не-дата"),
        headers=headers(),
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"


def test_epoch_ms_timestamp_is_normalized(client: TestClient) -> None:
    response = client.post(
        "/api/v1/integrations/tag/messages",
        json=payload(timestamp="1762631600000", post_id="post-epoch"),
        headers=headers(),
    )
    assert response.status_code == 200
    assert response.json()["message_id"]


def test_empty_text_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/integrations/tag/messages", json=payload(text=""), headers=headers()
    )
    assert response.status_code == 422


def test_file_ids_as_comma_separated_string(client: TestClient) -> None:
    """The Tag bot sends a string ("f1,f2"), not a JSON array (owner docs)."""
    response = client.post(
        "/api/v1/integrations/tag/messages",
        json=payload(post_id="post-files", file_ids="f1,f2"),
        headers=headers(),
    )
    assert response.status_code == 200
    assert response.json()["message_id"]
