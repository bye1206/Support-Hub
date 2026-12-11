"""Direct Mattermost integration: event parsing and outbound sender."""

import json
import uuid
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, Mock

import httpx
import pytest

from app.config import Settings, get_settings
from app.integrations.tag.direct import (
    TagDirectError,
    TagDirectListener,
    TagDirectRejected,
    TagDirectSender,
    TagDirectUnknown,
    parse_posted_event,
)
from app.integrations.tag.dispatch import RoutingOutboxHandler
from app.models import OutboxEvent
from app.services.helped_buttons import sign_helped_offer
from scripts.probe_tag_callback import _callback_url, _delete_probe, _send_probe


@pytest.fixture(autouse=True)
def clean_tables_between_tests():
    yield


@pytest.fixture
def direct_env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("TAG_DIRECT_MODE", "false")
    monkeypatch.setenv("MATTERMOST_BASE_URL", "https://tag.example.test")
    monkeypatch.setenv("MATTERMOST_BOT_TOKEN", "mm-token")
    get_settings.cache_clear()
    yield get_settings()
    get_settings.cache_clear()


def _posted_event(channel_type: str = "D", user_id: str = "user1") -> dict[str, Any]:
    post = {
        "id": "post-1",
        "user_id": user_id,
        "channel_id": "chan-1",
        "message": "Привет, не работает принтер",
        "create_at": 1765492200000,
    }
    return {
        "event": "posted",
        "data": {
            "channel_type": channel_type,
            "channel_id": "chan-1",
            "post": json.dumps(post),
        },
    }


def test_posted_event_user_dm_is_normalized() -> None:
    fields = parse_posted_event(_posted_event()["data"], bot_user_id="bot1")
    assert fields is not None
    assert fields["channel_id"] == "chan-1"
    assert fields["user_id"] == "user1"
    assert fields["post_id"] == "post-1"
    assert fields["text"] == "Привет, не работает принтер"
    assert fields["source_created_at"] is not None


def test_posted_event_bot_own_post_is_skipped() -> None:
    assert parse_posted_event(_posted_event(user_id="bot1")["data"], "bot1") is None


def test_posted_event_group_channel_is_skipped() -> None:
    event = _posted_event(channel_type="G")
    assert parse_posted_event(event["data"], "bot1") is None


def test_posted_event_without_post_is_skipped() -> None:
    assert parse_posted_event({"channel_type": "D"}, "bot1") is None


@pytest.mark.anyio
async def test_sender_posts_to_mattermost(direct_env, monkeypatch) -> None:
    captured: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["auth"] = request.headers.get("Authorization")
        captured["body"] = json.loads(request.content)
        return httpx.Response(201, json={"id": "post-1"})

    class _Session:
        async def scalars(self, *_args: Any, **_kwargs: Any):
            # No attachments on the fake message (owner round 2026-11-19).
            return []

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, model: Any, id: Any):  # noqa: A002
            if model.__name__ == "Message":
                return type(
                    "M",
                    (),
                    {"id": id, "text": "Ответ оператора", "conversation_id": "conv-1"},
                )()
            if model.__name__ == "Conversation":
                return type("C", (), {"id": id, "channel_id": "ch-row"})()
            if model.__name__ == "Channel":
                return type("Ch", (), {"external_channel_id": "chan-1"})()
            return None

    sender = TagDirectSender(
        direct_env, session_factory=lambda: _Session(), transport=httpx.MockTransport(handler)
    )
    await sender.send_message({"message_id": "m1", "conversation_id": "conv-1"})
    await sender.aclose()
    assert captured["url"].endswith("/api/v4/posts")
    assert captured["auth"] == "Bearer mm-token"
    assert captured["body"]["channel_id"] == "chan-1"
    assert captured["body"]["message"] == "Ответ оператора"
    assert captured["body"]["props"]["support_hub_message_id"] == "m1"


@pytest.mark.anyio
@pytest.mark.parametrize("enabled", [True, False, "true", None])
async def test_helped_actions_only_for_explicit_true(direct_env, monkeypatch, enabled):
    bodies = []

    def handler(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(201, json={"id": "post-1"})

    monkeypatch.setattr(
        TagDirectSender, "_resolve", AsyncMock(return_value=("channel", "**AI answer**", []))
    )
    settings = direct_env.model_copy(update={
        "tag_helped_button_base_url": "https://support-hub.corp.tander.ru",
        "bot_webhook_token": "secret with &",
    })
    sender = TagDirectSender(settings, transport=httpx.MockTransport(handler))
    try:
        await sender.send_message({"message_id": "m1", "helped_buttons": enabled})
    finally:
        await sender.aclose()
    assert bodies[0]["message"] == "**AI answer**"
    assert bodies[0]["props"]["support_hub_message_id"] == "m1"
    if enabled is True:
        actions = bodies[0]["props"]["attachments"][0]["actions"]
        assert [(a["name"], a["integration"]["context"]) for a in actions] == [
            ("Да", {"message_id": "m1", "choice": "yes"}),
            ("Нет", {"message_id": "m1", "choice": "no"}),
        ]
        assert all(
            a["integration"]["url"]
            == "https://support-hub.corp.tander.ru/api/v1/integrations/tag/helped"
            f"?signature={sign_helped_offer('m1', 'secret with &')}"
            for a in actions
        )
        assert all("secret" not in a["integration"]["url"] for a in actions)
    else:
        assert "attachments" not in bodies[0]["props"]


def test_helped_actions_use_distinct_offer_signatures():
    settings = Settings().model_copy(update={
        "tag_helped_button_base_url": "https://hub.example.test",
        "bot_webhook_token": "shared-secret",
    })
    sender = TagDirectSender(settings, transport=httpx.MockTransport(lambda r: httpx.Response(200)))
    first = sender._helped_actions("first")
    second = sender._helped_actions("second")
    assert first[0]["integration"]["url"] == first[1]["integration"]["url"]
    assert first[0]["integration"]["url"] != second[0]["integration"]["url"]
    assert "shared-secret" not in first[0]["integration"]["url"]


@pytest.mark.parametrize(
    "base,app_base,expected",
    [
        ("", "http://localhost", False),
        ("", "https://hub.example.test", True),
        ("http://hub.example.test", "https://hub.example.test", False),
        ("https://user@hub.example.test", "https://hub.example.test", False),
        ("https://hub.example.test?next=evil", "https://hub.example.test", False),
    ],
)
def test_helped_actions_fail_closed(base: str, app_base: str, expected: bool):
    settings = Settings().model_copy(update={
        "tag_helped_button_base_url": base,
        "app_base_url": app_base,
        "bot_webhook_token": "token",
    })
    sender = TagDirectSender(
        settings, transport=httpx.MockTransport(lambda r: httpx.Response(200))
    )
    assert bool(sender._helped_actions("message")) is expected


@pytest.mark.anyio
async def test_sender_replaces_indicator_and_records_helped_post(direct_env, monkeypatch):
    from app.services import helped_buttons

    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, json.loads(request.content)))
        return httpx.Response(200, json={"id": "indicator-1"})

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def commit(self):
            return None

    saved = AsyncMock()
    monkeypatch.setattr(helped_buttons, "record_offer_post", saved)
    monkeypatch.setattr(
        TagDirectSender, "_resolve", AsyncMock(return_value=("channel", "Ответ", []))
    )
    settings = direct_env.model_copy(update={
        "tag_helped_button_base_url": "https://hub.example.test",
        "bot_webhook_token": "token",
    })
    sender = TagDirectSender(
        settings, session_factory=lambda: Session(), transport=httpx.MockTransport(handler)
    )
    message_id = str(uuid.uuid4())
    try:
        await sender.send_message({
            "message_id": message_id, "indicator_post_id": "indicator-1",
            "helped_buttons": True,
        })
    finally:
        await sender.aclose()
    assert [(method, path) for method, path, _ in seen] == [
        ("PUT", "/api/v4/posts/indicator-1")
    ]
    assert seen[0][2]["props"]["attachments"][0]["actions"][0]["name"] == "Да"
    assert saved.await_args.kwargs == {
        "message_id": uuid.UUID(message_id), "post_id": "indicator-1",
    }


@pytest.mark.anyio
async def test_cleanup_outbox_edits_or_deletes_indicator(direct_env):
    calls = []

    def transport(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, request.url.path))
        return httpx.Response(200, json={"id": "pending"})

    sender = TagDirectSender(direct_env, transport=httpx.MockTransport(transport))
    handler = RoutingOutboxHandler(sender, AsyncMock())
    try:
        for text in ("Ошибка", None):
            event = OutboxEvent(
                event_type="tag.indicator_cleanup",
                payload={"post_id": "pending", "text": text},
            )
            await handler(event)
        await handler(OutboxEvent(
            event_type="tag.helped_card_clear",
            payload={"post_id": "answer", "text": "Инструкция"},
        ))
    finally:
        await sender.aclose()
    assert calls == [
        ("PUT", "/api/v4/posts/pending"),
        ("DELETE", "/api/v4/posts/pending"),
        ("PUT", "/api/v4/posts/answer"),
    ]


@pytest.mark.anyio
async def test_sender_rejects_non_2xx(direct_env, monkeypatch) -> None:

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, json={})

    class _Session:
        async def scalars(self, *_args: Any, **_kwargs: Any):
            # No attachments on the fake message (owner round 2026-11-19).
            return []

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, model: Any, id: Any):  # noqa: A002
            if model.__name__ == "Message":
                return type("M", (), {"id": id, "text": "t", "conversation_id": "c"})()
            if model.__name__ == "Conversation":
                return type("C", (), {"id": id, "channel_id": "ch"})()
            return type("Ch", (), {"external_channel_id": "chan"})()

    sender = TagDirectSender(
        direct_env, session_factory=lambda: _Session(), transport=httpx.MockTransport(handler)
    )
    with pytest.raises(TagDirectError):
        await sender.send_message({"message_id": "m1", "conversation_id": "c"})
    await sender.aclose()


@pytest.mark.anyio
@pytest.mark.parametrize("text", ["добрый день, тут нажмите", ""])
async def test_multiple_files_are_uploaded_before_one_post(
    direct_env, monkeypatch, text: str,
) -> None:
    uploads = []
    posts = []
    fail_second = True

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal fail_second
        if request.url.path.endswith("/files"):
            uploads.append(request.content)
            if len(uploads) == 2 and fail_second:
                fail_second = False
                return httpx.Response(503)
            return httpx.Response(201, json={"file_infos": [{"id": f"file-{len(uploads)}"}]})
        posts.append(json.loads(request.content))
        return httpx.Response(201, json={"id": "post-1"})

    monkeypatch.setattr(
        TagDirectSender, "_resolve",
        AsyncMock(return_value=("channel", text, [
            ("same.png", "image/png", "first"), ("same.png", "image/png", "second"),
        ])),
    )
    from app.infra.file_storage import LocalFileStorage

    monkeypatch.setattr(LocalFileStorage, "open", AsyncMock(side_effect=[b"A", b"B"] * 2))
    sender = TagDirectSender(direct_env, transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(TagDirectError):
            await sender.send_message({"message_id": "message"})
        assert posts == []
        await sender.send_message({"message_id": "message"})
    finally:
        await sender.aclose()
    assert len(posts) == 1
    assert posts[0]["message"] == text
    assert posts[0]["file_ids"] == ["file-3", "file-4"]
    assert posts[0]["props"]["support_hub_message_id"] == "message"
    assert b"\r\nA\r\n" in uploads[2]
    assert b"\r\nB\r\n" in uploads[3]


@pytest.mark.anyio
@pytest.mark.parametrize("response_body", [
    {}, {"file_infos": []}, {"file_infos": [{"name": "a"}]},
    {"file_infos": [{"id": "a"}, {"id": "b"}]}, {"file_infos": [{"id": None}]},
])
async def test_invalid_upload_receipt_never_sends_partial_post(
    direct_env, monkeypatch, response_body,
) -> None:
    paths = []

    def handler(request: httpx.Request) -> httpx.Response:
        paths.append(request.url.path)
        return httpx.Response(201, json=response_body)

    monkeypatch.setattr(TagDirectSender, "_resolve", AsyncMock(return_value=(
        "channel", "text", [("a.png", "image/png", "a"), ("b.png", "image/png", "b")],
    )))
    from app.infra.file_storage import LocalFileStorage

    monkeypatch.setattr(LocalFileStorage, "open", AsyncMock(return_value=b"image"))
    sender = TagDirectSender(direct_env, transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(TagDirectError):
            await sender.send_message({"message_id": "message"})
    finally:
        await sender.aclose()
    assert paths == ["/api/v4/files"]


@pytest.mark.anyio
async def test_duplicate_tag_file_ids_never_drop_a_distinct_attachment(direct_env, monkeypatch):
    paths = []

    def handler(request: httpx.Request) -> httpx.Response:
        paths.append(request.url.path)
        return httpx.Response(201, json={"file_infos": [{"id": "same-id"}]})

    monkeypatch.setattr(TagDirectSender, "_resolve", AsyncMock(return_value=(
        "channel", "text", [("same.png", "image/png", "a"), ("same.png", "image/png", "b")],
    )))
    from app.infra.file_storage import LocalFileStorage

    monkeypatch.setattr(LocalFileStorage, "open", AsyncMock(side_effect=[b"first", b"second"]))
    sender = TagDirectSender(direct_env, transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(TagDirectError, match="duplicate file ID"):
            await sender.send_message({"message_id": "message"})
    finally:
        await sender.aclose()
    assert paths == ["/api/v4/files", "/api/v4/files"]


@pytest.mark.anyio
@pytest.mark.parametrize("failure", ["server", "connect", "timeout"])
async def test_post_failure_recovers_on_retry(direct_env, monkeypatch, failure: str) -> None:
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            if failure == "server":
                return httpx.Response(503)
            if failure == "connect":
                raise httpx.ConnectError("connection refused", request=request)
            raise httpx.ReadTimeout("lost receipt", request=request)
        return httpx.Response(201, json={"id": "post-1"})

    monkeypatch.setattr(TagDirectSender, "_resolve", AsyncMock(return_value=("c", "text", [])))
    sender = TagDirectSender(direct_env, transport=httpx.MockTransport(handler))
    try:
        error = TagDirectError if failure == "server" else TagDirectUnknown
        with pytest.raises(error):
            await sender.send_message({"message_id": "message"})
        await sender.send_message({"message_id": "message"})
    finally:
        await sender.aclose()
    assert len(requests) == 2
    assert requests[0] == requests[1]


@pytest.mark.anyio
@pytest.mark.parametrize("state,post_id", [("UNKNOWN", None), ("DELIVERED", "tag-post")])
async def test_existing_delivery_state_does_not_gate_outbox_retry(
    direct_env, state: str, post_id: str | None,
) -> None:
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(201, json={"id": "duplicate"})

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, model, key):
            if model.__name__ == "Message":
                return SimpleNamespace(
                    id=key, conversation_id="conversation", text="all files",
                    external_post_id=post_id, delivery_state=state,
                )
            if model.__name__ == "Conversation":
                return SimpleNamespace(channel_id="channel")
            return SimpleNamespace(external_channel_id="tag-channel")

        async def scalars(self, statement):
            return []

    for _ in range(2):
        sender = TagDirectSender(
            direct_env, session_factory=Session, transport=httpx.MockTransport(handler),
        )
        try:
            await sender.send_message({"message_id": "message"})
        finally:
            await sender.aclose()
    assert len(requests) == 2
    assert json.loads(requests[0].content) == json.loads(requests[1].content)


@pytest.mark.anyio
async def test_processing_indicator_post_edit_and_delete(direct_env):
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(
            (
                request.method, request.url.path,
                json.loads(request.content) if request.content else None,
            )
        )
        return httpx.Response(201 if request.method == "POST" else 200, json={"id": "temporary"})

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, model, key):
            if model.__name__ == "Conversation":
                return SimpleNamespace(channel_id="row")
            if model.__name__ == "Channel":
                return SimpleNamespace(external_channel_id="dm")
            return None

    settings = direct_env.model_copy(update={
        "tag_helped_button_base_url": "https://support-hub.corp.tander.ru",
        "bot_webhook_token": "secret",
    })
    sender = TagDirectSender(settings, transport=httpx.MockTransport(handler))
    try:
        post_id = await sender.send_processing_indicator("conversation", session_factory=Session)
        await sender.replace_processing_indicator(
            post_id, "**Готово**", helped_message_id="answer-id"
        )
        await sender.replace_processing_indicator(post_id, "Ошибка")
        await sender.remove_processing_indicator(post_id)
    finally:
        await sender.aclose()
    assert calls[0] == (
        "POST", "/api/v4/posts", {"channel_id": "dm", "message": ":load: Готовлю ответ…"}
    )
    assert calls[1][0:2] == ("PUT", "/api/v4/posts/temporary")
    assert calls[1][2]["message"] == "**Готово**"
    assert calls[1][2]["id"] == "temporary"
    assert calls[1][2]["props"]["attachments"][0]["actions"][0]["integration"]["context"] == {
        "message_id": "answer-id", "choice": "yes"
    }
    assert calls[2][2] == {"id": "temporary", "message": "Ошибка", "props": {}}
    assert calls[3][0:2] == ("DELETE", "/api/v4/posts/temporary")


@pytest.mark.anyio
async def test_processing_indicator_requires_channel_and_receipt(direct_env):
    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, model, key):
            return None

    sender = TagDirectSender(direct_env, session_factory=Session)
    try:
        with pytest.raises(TagDirectError, match="external channel"):
            await sender.send_processing_indicator("conversation")
    finally:
        await sender.aclose()

    sender = TagDirectSender(
        direct_env, session_factory=Session,
        transport=httpx.MockTransport(lambda r: httpx.Response(201, json={})),
    )
    try:
        with pytest.raises(TagDirectError, match="post ID"):
            await sender.send_processing_indicator("conversation", session_factory=_ValidSession)
    finally:
        await sender.aclose()


class _ValidSession:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return None

    async def get(self, model, key):
        if model.__name__ == "Conversation":
            return SimpleNamespace(channel_id="row")
        return SimpleNamespace(external_channel_id="dm")


@pytest.mark.anyio
async def test_processing_indicator_rejects_bad_ids_and_http_errors(direct_env):
    sender = TagDirectSender(
        direct_env, transport=httpx.MockTransport(lambda r: httpx.Response(403))
    )
    try:
        with pytest.raises(TagDirectRejected):
            await sender.send_processing_indicator("conversation", session_factory=_ValidSession)
        with pytest.raises(TagDirectRejected):
            await sender.replace_processing_indicator("post-1", "Error")
        with pytest.raises(TagDirectRejected):
            await sender.remove_processing_indicator("post-1")
        with pytest.raises(TagDirectError, match="post ID"):
            await sender.remove_processing_indicator("../escape")
    finally:
        await sender.aclose()


@pytest.mark.anyio
@pytest.mark.parametrize("close_fails", [False, True])
async def test_sender_fallback_engine_is_reused_and_disposed_once(
    direct_env, monkeypatch, close_fails,
):
    import sqlalchemy.ext.asyncio as sa

    engine = SimpleNamespace(dispose=AsyncMock())
    session = MagicMock()
    session.__aenter__ = AsyncMock(return_value=session)
    session.__aexit__ = AsyncMock(return_value=None)
    session.get = AsyncMock(return_value=None)
    factory = Mock(return_value=session)
    create_engine = Mock(return_value=engine)
    create_factory = Mock(return_value=factory)
    monkeypatch.setattr(sa, "create_async_engine", create_engine)
    monkeypatch.setattr(sa, "async_sessionmaker", create_factory)
    client = SimpleNamespace(aclose=AsyncMock())
    monkeypatch.setattr(httpx, "AsyncClient", Mock(return_value=client))
    sender = TagDirectSender(direct_env)
    for _ in range(3):
        with pytest.raises(TagDirectError, match="disappeared"):
            await sender.send_message({"message_id": "missing"})
    create_engine.assert_called_once()
    create_factory.assert_called_once_with(engine, expire_on_commit=False)
    assert session.__aenter__.await_count == 3
    assert session.__aexit__.await_count == 3
    if close_fails:
        client.aclose.side_effect = RuntimeError("http close failed")
        with pytest.raises(RuntimeError, match="http close failed"):
            await sender.aclose()
    else:
        await sender.aclose()
    await sender.aclose()
    client.aclose.assert_awaited_once()
    engine.dispose.assert_awaited_once()
    with pytest.raises(RuntimeError, match="closed"):
        await sender.send_message({"message_id": "missing"})
    create_engine.assert_called_once()


@pytest.mark.anyio
async def test_sender_never_disposes_injected_factory_or_closes_borrowed_http(direct_env):
    engine = SimpleNamespace(dispose=AsyncMock())
    factory = SimpleNamespace(kw={"bind": engine})
    client = SimpleNamespace(aclose=AsyncMock())
    sender = TagDirectSender(direct_env, session_factory=factory, http_client=client)
    await sender.aclose()
    await sender.aclose()
    client.aclose.assert_not_awaited()
    engine.dispose.assert_not_awaited()
    assert sender._fallback_engine is None


@pytest.mark.anyio
@pytest.mark.parametrize("borrowed", [False, True])
async def test_listener_reuses_http_and_respects_ownership(direct_env, monkeypatch, borrowed):
    client = SimpleNamespace(aclose=AsyncMock(), get=AsyncMock())
    client.get.side_effect = [
        httpx.Response(200, json={"id": "bot"}, request=httpx.Request("GET", "https://tag/me")),
        httpx.Response(
            200, json={"username": "user"}, request=httpx.Request("GET", "https://tag/user")
        ),
        httpx.Response(200, content=b"a", request=httpx.Request("GET", "https://tag/file")),
        httpx.Response(200, content=b"b", request=httpx.Request("GET", "https://tag/file")),
    ]
    create_client = Mock(return_value=client)
    monkeypatch.setattr(httpx, "AsyncClient", create_client)
    listener = TagDirectListener(
        direct_env, Mock(), AsyncMock(), http_client=client if borrowed else None
    )
    assert await listener._fetch_me() == "bot"
    assert (await listener._user_profile("user"))["username"] == "user"
    files = await listener._download_files({"file_ids": ["first", "second"]})
    assert [file["content"] for file in files] == [b"a", b"b"]
    assert listener._http_client() is client
    assert create_client.call_count == int(not borrowed)
    assert client.get.await_count == 4
    client.get.assert_any_await("/api/v4/files/first", timeout=120.0)
    client.get.assert_any_await("/api/v4/files/second", timeout=120.0)
    await listener.stop()
    await listener.stop()
    assert client.aclose.await_count == int(not borrowed)


def test_direct_callback_probe_posts_to_own_dm_and_cleans_up(capsys):
    captured: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v4/users/me":
            return httpx.Response(200, json={"id": "bot"})
        if request.url.path == "/api/v4/users/username/owner":
            return httpx.Response(200, json={"id": "owner"})
        if request.url.path == "/api/v4/channels/direct":
            assert json.loads(request.content) == ["bot", "owner"]
            return httpx.Response(201, json={"id": "private-channel"})
        if request.url.path == "/api/v4/posts" and request.method == "POST":
            captured["body"] = json.loads(request.content)
            return httpx.Response(201, json={"id": "probe-post"})
        if request.url.path == "/api/v4/posts/probe-post" and request.method == "GET":
            return httpx.Response(
                200,
                json={
                    "user_id": "bot",
                    "props": {"support_hub_direct_callback_probe": True},
                },
            )
        if request.url.path == "/api/v4/posts/probe-post" and request.method == "DELETE":
            captured["deleted"] = True
            return httpx.Response(200, json={})
        return httpx.Response(404)

    with httpx.Client(
        base_url="https://tag.example.test", transport=httpx.MockTransport(handler)
    ) as client:
        _send_probe(client, "owner", _callback_url("https://hub.example.test", "test-secret"))
        _delete_probe(client, "probe-post")

    body = captured["body"]
    assert body["channel_id"] == "private-channel"
    assert body["props"]["support_hub_direct_callback_probe"] is True
    action = body["props"]["attachments"][0]["actions"][0]
    assert action["integration"]["url"].endswith("/rating?token=test-secret")
    assert action["integration"]["context"]["ticket_id"] == "not-a-ticket"
    assert any(key.startswith("direct_probe_") for key in action["integration"]["context"])
    assert captured["deleted"] is True
    assert "test-secret" not in capsys.readouterr().out


def test_direct_callback_probe_never_deletes_another_post():
    requests: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append((request.method, request.url.path))
        if request.url.path == "/api/v4/users/me":
            return httpx.Response(200, json={"id": "bot"})
        return httpx.Response(
            200,
            json={
                "user_id": "owner",
                "props": {"support_hub_direct_callback_probe": True},
            },
        )

    with httpx.Client(
        base_url="https://tag.example.test", transport=httpx.MockTransport(handler)
    ) as client, pytest.raises(ValueError, match="Refusing"):
        _delete_probe(client, "another-post")
    assert all(method != "DELETE" for method, _ in requests)


@pytest.mark.parametrize("origin", ["http://hub.example.test", "https://user@hub.example.test"])
def test_direct_callback_probe_rejects_unsafe_origin(origin: str):
    with pytest.raises(ValueError, match="HTTPS origin"):
        _callback_url(origin, "test-secret")
