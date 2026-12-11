"""Attachment flows (owner request 2026-11-19).

Covered: composer upload -> reply link -> download; attachment-only
replies; attachment-only inbound messages (webhook, base64); file shows
up in the ticket card; auth on download.
"""

import base64
import json
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, select

from app.config import get_settings
from app.infra.container import Dependencies
from app.infra.db import DatabaseClient
from app.integrations.tag.bot_client import TagBotClient
from app.integrations.tag.direct import TagDirectSender
from app.integrations.tag.dispatch import RoutingOutboxHandler
from app.integrations.tag.schemas import TagMessageIn  # noqa: F401 (schema contract)
from app.main import create_app
from app.models import (
    Conversation,
    Message,
    MessageAttachment,
    MessageDeliveryState,
    Notification,
    OutboxEvent,
    OutboxStatus,
)
from app.repositories.channels import ChannelRepository
from app.services.outbox import LoggingOutboxHandler, OutboxService, resolve_all_for_source
from tests.conftest import TEST_DB_URL
from tests.fakes import FakeProbe
from tests.test_ai_runs import _seed_user_message
from tests.test_operator_api import TOKEN, _first_ticket_id, headers


@pytest.fixture
def operator_env(monkeypatch: pytest.MonkeyPatch, tmp_path):
    monkeypatch.setenv("OPERATOR_DEV_TOKEN", TOKEN)
    monkeypatch.setenv("TAG_DIRECT_MODE", "false")
    monkeypatch.setenv("FILES_DIR", str(tmp_path))
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


class FakeRedis(FakeProbe):
    def __init__(self) -> None:
        super().__init__()
        self.publish_event = AsyncMock()


@pytest.fixture
def api_deps():
    db = DatabaseClient(TEST_DB_URL)
    deps = Dependencies(db=db, redis=FakeRedis())  # type: ignore[arg-type]
    yield deps
    import asyncio

    asyncio.run(db.close())


@pytest.fixture
def client(operator_env, api_deps) -> Iterator[TestClient]:
    with TestClient(create_app(deps=api_deps)) as test_client:
        yield test_client


@pytest.fixture
def seed(session_factory):
    """Seed a user message through the real ingress flow."""

    async def _seed(text: str = "Не работает VPN") -> tuple[uuid.UUID, uuid.UUID]:
        return await _seed_user_message(session_factory, text=text)

    return _seed



@pytest.mark.anyio
async def test_upload_reply_and_download_roundtrip(client: TestClient, seed) -> None:
    _, _ = await seed()
    ticket_id = _first_ticket_id(client)

    uploaded = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/attachments",
        files={"file": ("report.txt", b"hello attachment", "text/plain")},
        headers=headers(),
    )
    assert uploaded.status_code == 200
    attachment = uploaded.json()
    assert attachment["file_name"] == "report.txt"
    assert attachment["size_bytes"] == len(b"hello attachment")

    replied = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        json={
            "text": "Смотрите вложение",
            "attachment_ids": [attachment["id"]],
        },
        headers=headers(),
    )
    assert replied.status_code == 200

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.status_code == 200
    messages = card.json()["messages"]
    last = messages[-1]
    assert last["author_type"] == "OPERATOR"
    assert last["attachments"] == [
        {
            "id": attachment["id"],
            "file_name": "report.txt",
            "mime_type": "text/plain",
            "size_bytes": len(b"hello attachment"),
        }
    ]

    downloaded = client.get(
        f"/api/v1/operator/attachments/{attachment['id']}/file",
        headers=headers(),
    )
    assert downloaded.status_code == 200
    assert downloaded.content == b"hello attachment"



@pytest.mark.anyio
@pytest.mark.parametrize("text", ["Смотрите оба скриншота", ""])
@pytest.mark.parametrize("source", ["manual", "kb"])
async def test_multiple_pending_uploads_reply(
    client: TestClient, seed, session_factory, api_deps, text: str, source: str,
) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)
    attachment_ids = []
    article_id = None
    if source == "kb":
        article = client.post(
            "/api/v1/admin/kb", json={"title": "Steps", "body": "Two screenshots"},
            headers=headers(),
        )
        assert article.status_code == 201
        article_id = article.json()["article_id"]
    for content in (b"first image", b"second image"):
        if article_id:
            kb_upload = client.post(
                f"/api/v1/admin/kb/{article_id}/attachments",
                files={"file": ("screenshot.png", content, "image/png")}, headers=headers(),
            )
            assert kb_upload.status_code == 200
            kb_file = client.get(
                f"/api/v1/admin/kb/attachments/{kb_upload.json()['attachment_id']}/file",
                headers=headers(),
            )
            assert kb_file.status_code == 200
            assert kb_file.content == content
            content = kb_file.content
        response = client.post(
            f"/api/v1/operator/tickets/{ticket_id}/attachments",
            files={"file": ("screenshot.png", content, "image/png")},
            headers=headers(),
        )
        assert response.status_code == 200
        attachment_ids.append(response.json()["id"])
    assert len(set(attachment_ids)) == 2
    async with session_factory() as session:
        pending = list(await session.scalars(select(MessageAttachment)))
        assert len(pending) == 2
        assert all(a.message_id is None for a in pending)
        assert len({a.storage_key for a in pending}) == 2
    api_deps.redis.publish_event.reset_mock()
    response = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        json={"text": text, "attachment_ids": attachment_ids[::-1]},
        headers=headers(),
    )
    assert response.status_code == 200
    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers()).json()
    reply = card["messages"][-1]
    assert reply["text"] == text
    assert [a["id"] for a in reply["attachments"]] == attachment_ids[::-1]
    for attachment_id, content in zip(
        attachment_ids, (b"first image", b"second image"), strict=True,
    ):
        downloaded = client.get(
            f"/api/v1/operator/attachments/{attachment_id}/file", headers=headers(),
        )
        assert downloaded.content == content
    async with session_factory() as session:
        event = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.aggregate_id == uuid.UUID(reply["message_id"]),
            OutboxEvent.event_type == "message.outbound",
        ))).one()
        workspace = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.aggregate_id == uuid.UUID(reply["message_id"]),
            OutboxEvent.event_type == "message.created",
        ))).one()
    assert workspace.id != event.id
    assert workspace.idempotency_key == f"message.created:{reply['message_id']}"
    assert workspace.payload == {
        "ticket_id": ticket_id,
        "conversation_id": card["conversation_id"],
        "message_id": reply["message_id"],
    }
    assert workspace.status == OutboxStatus.NEW
    assert event.status == OutboxStatus.NEW
    api_deps.redis.publish_event.assert_awaited_once()
    assert json.loads(api_deps.redis.publish_event.await_args.args[0]) == {
        "type": "message.created", "payload": workspace.payload, "event_id": str(workspace.id),
    }
    assert event.payload["text"] == text
    assert [a["id"] for a in event.payload["attachments"]] == attachment_ids[::-1]
    delivered = []

    def relay(request: httpx.Request) -> httpx.Response:
        delivered.append(json.loads(request.content))
        return httpx.Response(200)

    bot = TagBotClient("https://relay.example.test", transport=httpx.MockTransport(relay))
    try:
        await RoutingOutboxHandler(bot, LoggingOutboxHandler())(event)
    finally:
        await bot.aclose()
    assert delivered == [event.payload]


@pytest.mark.anyio
async def test_attachment_only_reply(client: TestClient, seed) -> None:
    _, _ = await seed()
    ticket_id = _first_ticket_id(client)

    uploaded = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/attachments",
        files={"file": ("scan.pdf", b"%PDF-1.4 fake", "application/pdf")},
        headers=headers(),
    )
    assert uploaded.status_code == 200
    attachment_id = uploaded.json()["id"]

    replied = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        json={"text": "", "attachment_ids": [attachment_id]},
        headers=headers(),
    )
    assert replied.status_code == 200

    empty = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        json={"text": "  "},
        headers=headers(),
    )
    assert empty.status_code == 422



@pytest.mark.anyio
async def test_inbound_message_with_base64_file(client: TestClient) -> None:
    payload = {
        "team_id": "t1",
        "channel_id": "ch-att-1",
        "user_id": "u-att-1",
        "user_name": "Attachment User",
        "post_id": f"post-{uuid.uuid4()}",
        "text": "",
        "files": [
            {
                "file_name": "photo.png",
                "mime_type": "image/png",
                "content_b64": base64.b64encode(b"PNGDATA").decode(),
            },
            {
                "file_name": "second.png",
                "mime_type": "image/png",
                "content_b64": base64.b64encode(b"SECONDPNG").decode(),
            },
        ],
    }
    sent = client.post(
        "/api/v1/integrations/tag/messages",
        json=payload,
        headers={"Authorization": "Bearer CHANGE_ME_LOCAL_ONLY_BOT_TOKEN"},
    )
    assert sent.status_code == 200
    ticket_id = sent.json()["ticket_id"]

    card = client.get(f"/api/v1/operator/tickets/{ticket_id}", headers=headers())
    assert card.status_code == 200
    user_messages = [
        m for m in card.json()["messages"] if m["author_type"] == "USER"
    ]
    assert [a["file_name"] for a in user_messages[-1]["attachments"]] == [
        "photo.png", "second.png",
    ]



@pytest.mark.anyio
async def test_attachment_download_requires_operator(client: TestClient) -> None:
    denied = client.get(f"/api/v1/operator/attachments/{uuid.uuid4()}/file")
    assert denied.status_code == 401


@pytest.mark.anyio
@pytest.mark.parametrize("invalid", ["duplicate", "missing", "foreign"])
async def test_invalid_attachment_list_rolls_back_entire_reply(
    client: TestClient, seed, session_factory, invalid: str,
) -> None:
    await seed()
    ticket_id = _first_ticket_id(client)
    uploaded = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/attachments",
        files={"file": ("a.png", b"image", "image/png")}, headers=headers(),
    )
    attachment_id = uploaded.json()["id"]
    other_id = attachment_id if invalid == "duplicate" else str(uuid.uuid4())
    if invalid == "foreign":
        ingress = client.post(
            "/api/v1/integrations/tag/messages",
            json={"team_id": "team", "channel_id": "other", "user_id": "other", "text": "hello"},
            headers={"Authorization": "Bearer CHANGE_ME_LOCAL_ONLY_BOT_TOKEN"},
        )
        assert ingress.status_code == 200
        other = client.post(
            f"/api/v1/operator/tickets/{ingress.json()['ticket_id']}/attachments",
            files={"file": ("b.png", b"other image", "image/png")}, headers=headers(),
        )
        assert other.status_code == 200
        other_id = other.json()["id"]
    async with session_factory() as session:
        before_messages = list(await session.scalars(select(Message.id)))
        before_events = list(await session.scalars(select(OutboxEvent.id)))
    response = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        json={"text": "not sent", "attachment_ids": [attachment_id, other_id]},
        headers=headers(),
    )
    assert response.status_code == 409
    async with session_factory() as session:
        attachment = await session.get(MessageAttachment, uuid.UUID(attachment_id))
        assert attachment.message_id is None
        assert set(await session.scalars(select(Message.id))) == set(before_messages)
        assert set(await session.scalars(select(OutboxEvent.id))) == set(before_events)


@pytest.mark.anyio
@pytest.mark.parametrize("failure,text,contents", [
    (failure, text, contents)
    for failure in ("upload", "rejected", "timeout", "server", "connect")
    for text, contents in (
        ("Text only", ()), ("All files", (b"first", b"second")), ("", (b"first", b"second")),
    )
    if failure != "upload" or contents
])
async def test_direct_outbox_partial_failure_and_retry(
    client: TestClient, seed, session_factory, api_deps,
    failure: str, text: str, contents: tuple[bytes, ...],
) -> None:
    _, conversation_id = await seed()
    ticket_id = _first_ticket_id(client)
    ids = []
    for content in contents:
        response = client.post(
            f"/api/v1/operator/tickets/{ticket_id}/attachments",
            files={"file": ("same.png", content, "image/png")}, headers=headers(),
        )
        assert response.status_code == 200
        ids.append(response.json()["id"])
    api_deps.redis.publish_event.reset_mock()
    reply = client.post(
        f"/api/v1/operator/tickets/{ticket_id}/replies",
        json={"text": text, "attachment_ids": ids[::-1]}, headers=headers(),
    )
    assert reply.status_code == 200
    message_id = uuid.UUID(reply.json()["message_id"])
    async with session_factory() as session, session.begin():
        channel = await ChannelRepository().get_or_create(
            session, channel_type="tag", external_channel_id="mock-channel", display_name=None,
        )
        conversation = await session.get(Conversation, conversation_id)
        conversation.channel_id = channel.id
        await session.execute(delete(OutboxEvent).where(OutboxEvent.aggregate_id != message_id))
        events = list(await session.scalars(select(OutboxEvent)))
        assert len(events) == 2
        assert {event.event_type for event in events} == {"message.created", "message.outbound"}
        workspace = next(event for event in events if event.event_type == "message.created")
        outbound = next(event for event in events if event.event_type == "message.outbound")
        workspace_id, outbound_id = workspace.id, outbound.id
        assert workspace_id != outbound_id
        assert workspace.payload == {
            "ticket_id": ticket_id, "conversation_id": str(conversation_id),
            "message_id": str(message_id),
        }
        assert all(event.status == OutboxStatus.NEW and event.attempts == 0 for event in events)
    api_deps.redis.publish_event.assert_awaited_once()
    assert json.loads(api_deps.redis.publish_event.await_args.args[0]) == {
        "type": "message.created", "payload": workspace.payload, "event_id": str(workspace_id),
    }
    workspace_dispatched = AsyncMock()

    async def fallback(event):
        if event.event_type == "notification.delivery_resolved":
            async with session_factory() as session, session.begin():
                await resolve_all_for_source(session, uuid.UUID(event.payload["source_event_id"]))
        else:
            await workspace_dispatched(event)

    upload_count = 0
    post_count = 0
    posted = []
    broken = True

    def transport(request: httpx.Request) -> httpx.Response:
        nonlocal upload_count, post_count, broken
        if request.url.path.endswith("/files"):
            upload_count += 1
            if failure == "upload" and upload_count == 2 and broken:
                broken = False
                return httpx.Response(503)
            assert (b"second" if upload_count % 2 else b"first") in request.content
            return httpx.Response(201, json={"file_infos": [{"id": f"file-{upload_count}"}]})
        post_count += 1
        body = json.loads(request.content)
        assert body["message"] == text
        assert body.get("file_ids", []) == (
            [f"file-{upload_count - 1}", f"file-{upload_count}"] if contents else []
        )
        assert body["props"]["support_hub_message_id"] == str(message_id)
        if broken and failure != "upload":
            broken = False
            if failure == "rejected":
                return httpx.Response(429)
            if failure == "server":
                return httpx.Response(503)
            if failure == "connect":
                raise httpx.ConnectError("connection refused", request=request)
            posted.append(body)
            raise httpx.ReadTimeout("receipt lost", request=request)
        posted.append(body)
        return httpx.Response(201, json={"id": "tag-post"})

    settings = get_settings().model_copy(update={"mattermost_base_url": "https://tag.example.test"})
    now = datetime.now(UTC)
    for attempt in range(2):
        sender = TagDirectSender(
            settings, session_factory=session_factory, transport=httpx.MockTransport(transport),
        )
        service = OutboxService(handler=RoutingOutboxHandler(sender, fallback))
        try:
            async with session_factory() as session:
                count = await service.process_batch(
                    session, now=now + timedelta(seconds=10 * attempt),
                )
                assert count == 1 + attempt
            async with session_factory() as session:
                events = list(await session.scalars(select(OutboxEvent).where(
                    OutboxEvent.event_type.in_(["message.created", "message.outbound"]),
                )))
                assert len(events) == 2
                assert {event.id for event in events} == {workspace_id, outbound_id}
                workspace = (await session.scalars(select(OutboxEvent).where(
                    OutboxEvent.event_type == "message.created",
                ))).one()
                outbound = (await session.scalars(select(OutboxEvent).where(
                    OutboxEvent.event_type == "message.outbound",
                ))).one()
                assert workspace.status == OutboxStatus.PROCESSED
                assert workspace.attempts == 1
                assert workspace.processed_at == now
                assert workspace.last_error is None
                assert workspace.idempotency_key == f"message.created:{message_id}"
                assert outbound.attempts == attempt + 1
                assert outbound.idempotency_key == f"message:{message_id}"
                assert outbound.lease_expires_at is None
                if attempt == 0:
                    assert outbound.status == OutboxStatus.NEW
                    assert outbound.processed_at is None
                    assert outbound.next_attempt_at > now
                    assert outbound.last_error
                else:
                    assert outbound.status == OutboxStatus.PROCESSED
                    assert outbound.processed_at == now + timedelta(seconds=10)
                    assert outbound.last_error is None
                problem = (await session.scalars(select(Notification).where(
                    Notification.kind == "delivery.problem",
                ))).one()
                message = await session.get(Message, message_id)
                assert problem.recipient_operator_id == message.author_operator_id
                state = "unknown" if failure in ("timeout", "connect") else "rejected"
                assert problem.data == {"delivery_state": state}
                assert problem.read_at is None
                assert problem.resolved_at is None
                changed = list(await session.scalars(select(OutboxEvent).where(
                    OutboxEvent.event_type == "notifications.changed",
                )))
                assert len(changed) == 1
            workspace_calls = [call for call in workspace_dispatched.await_args_list
                               if call.args[0].event_type == "message.created"]
            assert len(workspace_calls) == 1
            dispatched_workspace = workspace_calls[0].args[0]
            assert dispatched_workspace.id == workspace_id
            assert dispatched_workspace.event_type == "message.created"
            assert dispatched_workspace.payload == workspace.payload
            if attempt == 0:
                assert len(posted) == (1 if failure == "timeout" else 0)
            else:
                async with session_factory() as session:
                    count = await service.process_batch(session, now=now + timedelta(seconds=30))
                    assert count == 1
                    assert await service.process_batch(
                        session, now=now + timedelta(seconds=40),
                    ) == 1
                    assert workspace_dispatched.await_args.args[0].event_type == (
                        "notifications.changed"
                    )
                    assert await service.process_batch(
                        session, now=now + timedelta(seconds=50),
                    ) == 0
                    problem = (await session.scalars(select(Notification).where(
                        Notification.kind == "delivery.problem",
                    ))).one()
                    assert problem.resolved_at is not None and problem.read_at is None
        finally:
            await sender.aclose()
    assert len(posted) == (2 if failure == "timeout" else 1)
    assert post_count == (1 if failure == "upload" else 2)
    assert upload_count == (4 if contents else 0)
    async with session_factory() as session:
        message = await session.get(Message, message_id)
        event = (await session.scalars(select(OutboxEvent).where(
            OutboxEvent.aggregate_id == message_id,
            OutboxEvent.event_type == "message.outbound",
        ))).one()
        assert event.attempts == 2
        assert event.status == OutboxStatus.PROCESSED
        assert event.last_error is None
        assert event.idempotency_key == f"message:{message_id}"
        assert message.delivery_state == MessageDeliveryState.PENDING
        assert message.external_post_id is None
