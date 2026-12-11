"""Rating flow tests (owner request, 2026-11-19).

Closure stamps the attribution target; after the farewell a bare digit
becomes the score, a low score collects a free-text review with the next
message.
"""

import asyncio
import json
import uuid
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import select

from app.api import admin, operator, operator_auth, tag_ingress
from app.auth.operators import require_operator
from app.infra.redis_client import EVENTS_CHANNEL
from app.integrations.tag.direct import ingest_direct_message
from app.models import (
    AuditLog,
    Message,
    MessageAuthorType,
    Operator,
    OperatorRole,
    OutboxEvent,
    TicketRating,
    TicketStatus,
)
from app.repositories.ratings import TicketRatingRepository
from app.services.messages import MessageService
from app.services.ratings import (
    ASK_REVIEW_TEXT,
    ASK_REVIEW_TEXTS,
    REVIEW_THANKS_TEXT,
    RatingService,
    ask_review_text,
)
from app.services.tickets import TicketService
from app.worker import tasks

INGRESS = dict(
    channel_type="tag",
    external_user_id="tag-user-rate",
    external_user_name="Rater",
)


def ingress_kwargs(**overrides: object) -> dict:
    kwargs = dict(INGRESS)
    kwargs.update(overrides)
    return kwargs


async def _resolved_ticket(session, *, operator_id: uuid.UUID | None = None):
    if operator_id is not None:
        from app.models import Operator

        session.add(
            Operator(
                id=operator_id,
                email=f"rate-{uuid.uuid4().hex[:8]}@corp.test",
                display_name="Rate Op",
                is_active=True,
            )
        )
        await session.flush()
    service = TicketService()
    messages = MessageService()
    result = await messages.handle_incoming_user_message(
        session,
        **ingress_kwargs(
            text="здравствуйте",
            external_post_id=f"post-{uuid.uuid4().hex[:8]}",
        ),
    )
    await messages.handle_incoming_user_message(
        session,
        **ingress_kwargs(text="Нужна помощь", external_post_id=None),
    )
    await service.assign(
        session, result.ticket.id, assignee_id=operator_id, actor_id=operator_id
    )
    return await service.resolve(session, result.ticket.id, actor_id=operator_id)


@pytest.mark.anyio
async def test_resolve_stamps_operator_rating_target(session_factory) -> None:
    operator_id = uuid.uuid4()
    async with session_factory() as session:
        ticket = await _resolved_ticket(session, operator_id=operator_id)
        assert ticket.status == TicketStatus.RESOLVED
        assert ticket.rating_target == "OPERATOR"
        assert ticket.rating_operator_id == operator_id
        note = await session.scalar(
            select(Message.text)
            .where(Message.conversation_id == ticket.conversation_id)
            .order_by(Message.sequence_no.desc())
            .limit(1)
        )
        assert note is not None and "Оцените, пожалуйста, работу поддержки от 1 до 5" in note


@pytest.mark.anyio
async def test_digit_reply_becomes_score_for_operator(session_factory) -> None:
    operator_id = uuid.uuid4()
    service = MessageService()
    async with session_factory() as session:
        ticket = await _resolved_ticket(session, operator_id=operator_id)

    async with session_factory() as session:
        result = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="5")
        )
    assert result.message.author_type == MessageAuthorType.SYSTEM
    assert result.message.text == ASK_REVIEW_TEXTS[5]

    async with session_factory() as check:
        rating = await TicketRatingRepository().for_ticket(check, ticket.id)
        assert rating is not None
        assert rating.score == 5
        assert rating.target == "OPERATOR"
        assert rating.operator_id == operator_id
        assert rating.review_text is None


@pytest.mark.anyio
async def test_low_score_asks_review_then_saves_text(session_factory) -> None:
    service = MessageService()
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)

    async with session_factory() as session:
        result = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="2")
        )
    assert result.message.text == ASK_REVIEW_TEXT

    async with session_factory() as session:
        review = await service.handle_incoming_user_message(
            session,
            **ingress_kwargs(text="Долго ждал ответа оператора"),
        )
    assert "Спасибо за ваш отзыв" in review.message.text

    async with session_factory() as check:
        rating = await check.scalar(
            select(TicketRating).where(TicketRating.ticket_id == ticket.id)
        )
        assert rating.score == 2
        assert rating.review_text == "Долго ждал ответа оператора"
        assert rating.reviewed_at is not None
        logged = await check.scalar(
            select(AuditLog).where(AuditLog.action == "rating.review")
        )
        assert logged is not None


@pytest.mark.anyio
async def test_free_text_after_closure_starts_new_ticket(session_factory) -> None:
    """With no pending review a free text is a new dialog, not a score."""
    service = MessageService()
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)

    async with session_factory() as session:
        result = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="Новая проблема!")
        )
    assert result.conversation.id != ticket.conversation_id
    assert result.conversation_created is True
    # No rating row appeared.
    async with session_factory() as check:
        assert (
            await check.scalar(
                select(TicketRating).where(TicketRating.ticket_id == ticket.id)
            )
            is None
        )


@pytest.mark.anyio
async def test_stale_pending_review_does_not_consume_message(
    session_factory,
) -> None:
    """Owner (2026-12-08): the review is awaited for one hour (config);
    an older pending rating no longer swallows the user's next message —
    a new dialog starts instead."""
    service = MessageService()
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)

    async with session_factory() as session:
        await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="5")
        )

    async with session_factory() as session:
        rating = await session.scalar(
            select(TicketRating).where(TicketRating.ticket_id == ticket.id)
        )
        assert rating is not None
        rating.created_at = rating.created_at - timedelta(hours=2)
        await session.commit()

    async with session_factory() as session:
        result = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="Новая проблема через неделю!")
        )
    assert result.conversation_created is True
    assert result.conversation.id != ticket.conversation_id

    async with session_factory() as check:
        rating = await check.scalar(
            select(TicketRating).where(TicketRating.ticket_id == ticket.id)
        )
        assert rating.review_text is None


@pytest.fixture
async def ratings_client(session_factory, monkeypatch):
    app = FastAPI()
    app.state.deps = SimpleNamespace(db=SimpleNamespace(session_factory=session_factory))
    app.include_router(tag_ingress.router)
    app.include_router(operator.router)
    app.include_router(operator_auth.router)
    app.include_router(admin.router)
    monkeypatch.setattr(
        tag_ingress,
        "get_settings",
        lambda: SimpleNamespace(bot_webhook_token="test-rating-token"),
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        yield app, client


async def _rating_events(session_factory):
    async with session_factory() as session:
        return list(
            (await session.scalars(
                select(OutboxEvent)
                .where(OutboxEvent.event_type == "tickets.changed")
                .order_by(OutboxEvent.created_at)
            )).all()
        )


def _worker_context(session_factory, monkeypatch, publish):
    bot = SimpleNamespace(send_message=AsyncMock())
    monkeypatch.setattr(
        tasks, "build_default_outbox_handler",
        lambda **kwargs: tasks.RoutingOutboxHandler(bot=bot, fallback=kwargs["fallback"]),
    )
    return {
        "session_factory": session_factory,
        "redis": SimpleNamespace(publish=publish, enqueue_job=AsyncMock()),
    }


@pytest.mark.anyio
@pytest.mark.parametrize("score", [1, 2, 3, 4, 5])
@pytest.mark.parametrize("entry", ["button", "text"])
async def test_rating_ingress_notifies_and_refreshes_api_payloads(
    session_factory, ratings_client, monkeypatch, score, entry
) -> None:
    app, client = ratings_client
    operator_id = uuid.uuid4()
    async with session_factory() as session:
        ticket = await _resolved_ticket(session, operator_id=operator_id)
        rated_operator = await session.get(Operator, operator_id)
    app.dependency_overrides[require_operator] = lambda: rated_operator
    assert (await client.get("/api/v1/operator/me")).json()["avg_rating"] is None

    headers = {"Authorization": "Bearer test-rating-token"}
    if entry == "button":
        response = await client.post(
            "/api/v1/integrations/tag/rating",
            headers=headers,
            json={"context": {"ticket_id": str(ticket.id), "score": score}},
        )
    else:
        response = await client.post(
            "/api/v1/integrations/tag/messages",
            headers=headers,
            json={
                "team_id": "ratings-team",
                "channel_id": "ratings-channel",
                "user_id": INGRESS["external_user_id"],
                "post_id": "rating-score",
                "text": str(score),
            },
        )
    assert response.status_code == 200
    events = await _rating_events(session_factory)
    assert len(events) == 1
    event = events[0]
    assert event.payload == {
        "ticket_id": str(ticket.id),
        "conversation_id": str(ticket.conversation_id),
        "operator_id": str(operator_id),
        "rating_id": event.payload["rating_id"],
        "reason": "rating.created",
    }
    assert event.idempotency_key == f"rating.created:{event.payload['rating_id']}"
    assert (await client.get("/api/v1/operator/me")).json()["avg_rating"] == score
    team = (await client.get("/api/v1/operator/team")).json()["team"]
    assert next(row for row in team if row["operator_id"] == str(operator_id))[
        "avg_rating"
    ] == score

    observer = Operator(id=uuid.uuid4(), role=OperatorRole.ADMIN)
    app.dependency_overrides[require_operator] = lambda: observer
    colleagues = (await client.get("/api/v1/operator/colleagues")).json()["colleagues"]
    assert next(row for row in colleagues if row["operator_id"] == str(operator_id))[
        "avg_rating"
    ] == score
    stats = await client.get(f"/api/v1/admin/stats/operator/{operator_id}")
    assert stats.status_code == 200
    assert stats.json()["avg_rating"] == score
    assert stats.json()["ratings_count"] == 1
    assert (await client.get("/api/v1/admin/stats/total")).json()["avg_rating"] == score

    response = await client.post(
        "/api/v1/integrations/tag/messages",
        headers=headers,
        json={
            "team_id": "ratings-team",
            "channel_id": "ratings-channel",
            "user_id": INGRESS["external_user_id"],
            "post_id": "rating-review",
            "text": "Долго ждал ответа",
        },
    )
    assert response.status_code == 200
    events = await _rating_events(session_factory)
    assert len(events) == 2
    assert {row.payload["reason"] for row in events} == {
        "rating.created", "rating.review"
    }
    assert all("Долго ждал ответа" not in json.dumps(row.payload) for row in events)
    stats = await client.get(f"/api/v1/admin/stats/operator/{operator_id}")
    assert stats.json()["ratings"][0]["review"] == "Долго ждал ответа"
    dialogs = await client.get(f"/api/v1/admin/stats/operator/{operator_id}/dialogs")
    assert dialogs.json()["dialogs"][0]["review"] == "Долго ждал ответа"

    published = []

    async def publish(channel, value):
        assert channel == EVENTS_CHANNEL
        envelope = json.loads(value)
        if envelope["type"] == "tickets.changed":
            async with session_factory() as check:
                rating = await TicketRatingRepository().for_ticket(check, ticket.id)
                assert rating is not None and rating.score == score
                assert await TicketRatingRepository().avg_by_operators(
                    check, {operator_id}
                ) == {operator_id: score}
            published.append(envelope)

    ctx = _worker_context(session_factory, monkeypatch, publish)
    await tasks.process_outbox(ctx, batch_size=100)
    assert {row["event_id"] for row in published} == {str(row.id) for row in events}
    assert len(published) == len(events)
    await tasks.process_outbox(ctx, batch_size=100)
    assert len(published) == len(events)


@pytest.mark.anyio
@pytest.mark.parametrize("score", [2, 5])
async def test_duplicate_rating_buttons_emit_once(
    session_factory, ratings_client, score
) -> None:
    _, client = ratings_client
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)

    async def click(value):
        return await client.post(
            "/api/v1/integrations/tag/rating",
            headers={"Authorization": "Bearer test-rating-token"},
            json={"context": {"ticket_id": str(ticket.id), "score": value}},
        )

    first, duplicate = await asyncio.gather(click(score), click(score))
    assert first.status_code == duplicate.status_code == 200
    assert (await click(1)).status_code == 200
    assert len(await _rating_events(session_factory)) == 1
    async with session_factory() as check:
        rating = await TicketRatingRepository().for_ticket(check, ticket.id)
        assert rating.score == score
        audits = (await check.scalars(
            select(AuditLog).where(AuditLog.action == "rating.created")
        )).all()
        assert len(audits) == 1
        requests = (await check.scalars(
            select(Message).where(Message.text == ask_review_text(score))
        )).all()
        assert len(requests) == 1


@pytest.mark.anyio
@pytest.mark.parametrize("review", [False, True])
async def test_rating_notifications_are_invisible_until_commit_and_rollback_safe(
    session_factory, monkeypatch, review
) -> None:
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)
    if review:
        async with session_factory() as session, session.begin():
            await RatingService().capture_score(session, ticket, 2)

    published = AsyncMock()
    ctx = _worker_context(session_factory, monkeypatch, published)
    await tasks.process_outbox(ctx, batch_size=100)
    published.reset_mock()
    before = len(await _rating_events(session_factory))
    with pytest.raises(RuntimeError, match="rollback"):
        async with session_factory() as session, session.begin():
            if review:
                await RatingService().capture_review_text(session, ticket.user_id, "Отзыв")
            else:
                await RatingService().capture_score(session, ticket, 5, send_note=False)
            assert len(await _rating_events(session_factory)) == before
            assert await tasks.process_outbox(ctx, batch_size=100) == 0
            published.assert_not_called()
            raise RuntimeError("rollback")

    assert len(await _rating_events(session_factory)) == before
    assert await tasks.process_outbox(ctx, batch_size=100) == 0
    published.assert_not_called()
    async with session_factory() as check:
        rating = await TicketRatingRepository().for_ticket(check, ticket.id)
        if review:
            assert rating is not None and rating.review_text is None
        else:
            assert rating is None


@pytest.mark.anyio
async def test_concurrent_reviews_emit_once(session_factory) -> None:
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)
    async with session_factory() as session, session.begin():
        await RatingService().capture_score(session, ticket, 2)

    async def review():
        async with session_factory() as session, session.begin():
            return await RatingService().capture_review_text(session, ticket.user_id, "Отзыв")

    replies = await asyncio.gather(review(), review())
    assert sum(reply is not None for reply in replies) == 1
    events = await _rating_events(session_factory)
    assert len(events) == 2
    assert sum(row.payload["reason"] == "rating.review" for row in events) == 1


@pytest.mark.anyio
@pytest.mark.parametrize("score", [2, 5])
async def test_direct_tag_rating_uses_same_notifications(session_factory, score) -> None:
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)
    fields = {
        "channel_id": "direct-ratings-channel",
        "user_id": INGRESS["external_user_id"],
        "post_id": "direct-score",
        "text": str(score),
    }
    await ingest_direct_message(session_factory, fields)
    events = await _rating_events(session_factory)
    assert len(events) == 1
    assert events[0].payload["reason"] == "rating.created"
    assert events[0].payload["ticket_id"] == str(ticket.id)
    await ingest_direct_message(
        session_factory, {**fields, "post_id": "direct-review", "text": "Отзыв"}
    )
    events = await _rating_events(session_factory)
    assert len(events) == 2
    assert {row.payload["reason"] for row in events} == {"rating.created", "rating.review"}


@pytest.mark.anyio
@pytest.mark.parametrize("score", [1, 2, 3, 4, 5])
async def test_every_score_asks_warm_review_consumed_once(session_factory, score) -> None:
    service = MessageService()
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)
    async with session_factory() as session:
        result = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text=str(score))
        )
    assert result.message.author_type == MessageAuthorType.SYSTEM
    assert result.message.text == ask_review_text(score)
    async with session_factory() as session:
        review = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="Всё понравилось")
        )
    assert review.message.text == REVIEW_THANKS_TEXT
    assert review.conversation.id == ticket.conversation_id
    async with session_factory() as session:
        follow_up = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="Новый вопрос")
        )
    assert follow_up.message.author_type == MessageAuthorType.USER
    assert follow_up.conversation.id != ticket.conversation_id
    async with session_factory() as check:
        rating = await TicketRatingRepository().for_ticket(check, ticket.id)
        assert rating.score == score and rating.review_text == "Всё понравилось"
        reviews = (await check.scalars(
            select(AuditLog).where(AuditLog.action == "rating.review")
        )).all()
        assert len(reviews) == 1


def test_review_prompts_per_score() -> None:
    assert ask_review_text(5) == (
        "Спасибо за высокую оценку! Расскажите, что особенно понравилось — "
        "это поможет нам становиться лучше."
    )
    assert ask_review_text(4).startswith("Спасибо! Что можно было сделать ещё лучше?")
    for score in (1, 2, 3):
        assert ask_review_text(score) == (
            "Нам жаль, что что-то пошло не так. Расскажите, пожалуйста, что случилось — "
            "мы обязательно разберёмся."
        )


@pytest.mark.anyio
async def test_button_high_score_still_asks_review(session_factory, ratings_client) -> None:
    _, client = ratings_client
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)
    response = await client.post(
        "/api/v1/integrations/tag/rating",
        headers={"Authorization": "Bearer test-rating-token"},
        json={"context": {"ticket_id": str(ticket.id), "score": 5}},
    )
    assert response.status_code == 200
    async with session_factory() as check:
        prompts = (await check.scalars(
            select(Message).where(Message.text == ASK_REVIEW_TEXTS[5])
        )).all()
        assert len(prompts) == 1


@pytest.mark.anyio
async def test_legacy_high_score_without_review_request_is_not_consumed(
    session_factory,
) -> None:
    service = MessageService()
    async with session_factory() as session:
        ticket = await _resolved_ticket(session)
        await TicketRatingRepository().create(
            session, ticket_id=ticket.id, score=5, target=ticket.rating_target,
            operator_id=ticket.rating_operator_id,
        )
        await session.commit()
    async with session_factory() as session:
        result = await service.handle_incoming_user_message(
            session, **ingress_kwargs(text="Новая проблема")
        )
    assert result.message.author_type == MessageAuthorType.USER
    assert result.conversation.id != ticket.conversation_id
    async with session_factory() as check:
        rating = await TicketRatingRepository().for_ticket(check, ticket.id)
        assert rating.review_text is None


@pytest.mark.anyio
async def test_rating_card_buttons_carry_labels_and_native_signature(monkeypatch) -> None:
    from app.config import get_settings
    from app.integrations.tag.direct import TagDirectSender
    from app.services.helped_buttons import sign_rating_offer

    monkeypatch.setenv("TAG_DIRECT_MODE", "false")
    monkeypatch.setenv("MATTERMOST_BASE_URL", "https://tag.example.test")
    monkeypatch.setenv("MATTERMOST_BOT_TOKEN", "mm-token")
    monkeypatch.setenv("BOT_WEBHOOK_TOKEN", "rating-test-secret")
    monkeypatch.setenv("TAG_HELPED_BUTTON_BASE_URL", "https://hub.example.test")
    get_settings.cache_clear()
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["body"] = json.loads(request.content)
        return httpx.Response(201, json={"id": "post-1"})

    monkeypatch.setattr(
        TagDirectSender, "_resolve", AsyncMock(return_value=("chan", "Пока", []))
    )
    sender = TagDirectSender(get_settings(), transport=httpx.MockTransport(handler))
    try:
        await sender.send_message({
            "message_id": "m1", "conversation_id": "c1", "ticket_id": "t1",
            "rating_request": True,
        })
    finally:
        await sender.aclose()
        get_settings.cache_clear()
    attachment = captured["body"]["props"]["attachments"][0]
    actions = attachment["actions"]
    assert [action["name"] for action in actions] == [
        "1 😞 ", "2 😞 ", "3 😐 ", "4 😊 ", "5 😊",
    ]
    assert [action["id"] for action in actions] == [f"rate_{n}" for n in (1, 2, 3, 4, 5)]
    assert [action["integration"]["context"] for action in actions] == [
        {"ticket_id": "t1", "score": n} for n in (1, 2, 3, 4, 5)
    ]
    # Stage B: native callback URL with an HMAC signature; no secret in the link.
    expected_url = (
        "https://hub.example.test/api/v1/integrations/tag/rating?signature="
        + sign_rating_offer("t1", "rating-test-secret")
    )
    assert all(action["integration"]["url"] == expected_url for action in actions)
    assert "rating-test-secret" not in expected_url
