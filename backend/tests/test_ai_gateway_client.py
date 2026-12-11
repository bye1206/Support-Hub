"""Unit tests of the RAG Assistant Gateway client (real contract, D-043).

httpx.MockTransport stands in for the network; no real HTTP. Covered:
headers (X-API-Key + X-User-Id on every request), chat creation, message
roundtrip, and the full error mapping (401/403/404/422/503/timeout).
"""

import json

import httpx
import pytest

from app.integrations.ai.gateway_client import (
    AssistantGatewayClient,
    GatewayAuthError,
    GatewayNotFound,
    GatewayRejected,
    GatewayUnavailable,
)

BASE = "https://gateway.test"


def client_with(handler) -> AssistantGatewayClient:
    return AssistantGatewayClient(
        base_url=BASE, api_key="key-123", transport=httpx.MockTransport(handler)
    )


@pytest.mark.anyio
async def test_create_chat_returns_id(anyio_backend: str) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201, json={"id": 42, "title": "t"})

    gateway = client_with(handler)
    chat_id = await gateway.create_chat(title="Support dialog", x_user_id="u-1")
    assert chat_id == 42
    assert seen[0].url.path == "/api/v1/chat"
    assert seen[0].headers["x-api-key"] == "key-123"
    assert seen[0].headers["x-user-id"] == "u-1"
    # Spec §3 (2026-11-18): X-Source marks traffic as test traffic.
    assert seen[0].headers["x-source"] == "support-hub"
    assert json.loads(seen[0].content)["title"] == "Support dialog"


@pytest.mark.anyio
async def test_send_message_returns_answer_and_headers(anyio_backend: str) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201, json={"id": 0, "answer": "**Готово**"})

    gateway = client_with(handler)
    answer = await gateway.send_message(chat_id=7, query="Помогите", x_user_id="u-2")
    assert answer.answer == "**Готово**"
    assert answer.services == ()  # missing field = nothing recognized
    assert answer.buttons is False
    assert seen[0].url.path == "/api/v1/message/7"
    assert seen[0].headers["x-api-key"] == "key-123"
    assert seen[0].headers["x-user-id"] == "u-2"
    assert seen[0].headers["x-source"] == "support-hub"
    assert json.loads(seen[0].content) == {"query": "Помогите"}


@pytest.mark.anyio
async def test_send_message_parses_services_defensively(anyio_backend: str) -> None:
    """v1.2 (2026-12): `services` rides on every message answer; malformed
    items are dropped, duplicates collapse case-insensitively, order kept."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            201,
            json={
                "id": 0,
                "answer": "Ответ",
                "services": [
                    "VDI",
                    " vdi ",
                    "",
                    "   ",
                    123,
                    None,
                    "Почтовый сервис",
                    "VDI",
                    "x" * 101,
                ],
            },
        )

    gateway = client_with(handler)
    answer = await gateway.send_message(chat_id=7, query="q", x_user_id="u")
    assert answer.services == ("VDI", "Почтовый сервис")


@pytest.mark.anyio
async def test_send_message_tolerates_non_list_services(anyio_backend: str) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(201, json={"id": 0, "answer": "Ответ", "services": "VDI"})

    gateway = client_with(handler)
    answer = await gateway.send_message(chat_id=7, query="q", x_user_id="u")
    assert answer.services == ()


@pytest.mark.anyio
@pytest.mark.parametrize(
    "raw,expected",
    [(True, True), (False, False), (None, False), ("true", False), (1, False), ([], False)],
)
async def test_send_message_parses_buttons_defensively(
    anyio_backend: str, raw: object, expected: bool
) -> None:
    gateway = client_with(
        lambda request: httpx.Response(201, json={"answer": "Ответ", "buttons": raw})
    )
    answer = await gateway.send_message(chat_id=7, query="q", x_user_id="u")
    assert answer.buttons is expected


@pytest.mark.anyio
async def test_health_ok(anyio_backend: str) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"status": "ok"})

    gateway = client_with(handler)
    assert await gateway.health() is True
    assert seen[0].url.path == "/health"


@pytest.mark.anyio
async def test_health_degraded_or_down_is_false(anyio_backend: str) -> None:
    gateway = client_with(lambda request: httpx.Response(503))
    assert await gateway.health() is False

    def broken(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down", request=request)

    gateway = client_with(broken)
    assert await gateway.health() is False


@pytest.mark.parametrize("status", [401, 403])
@pytest.mark.anyio
async def test_auth_errors_map_to_gateway_auth_error(
    anyio_backend: str, status: int
) -> None:
    gateway = client_with(lambda request: httpx.Response(status))
    with pytest.raises(GatewayAuthError):
        await gateway.create_chat(title="t", x_user_id="u")


@pytest.mark.anyio
async def test_404_maps_to_not_found(anyio_backend: str) -> None:
    gateway = client_with(lambda request: httpx.Response(404))
    with pytest.raises(GatewayNotFound):
        await gateway.send_message(chat_id=1, query="q", x_user_id="u")


@pytest.mark.anyio
async def test_422_maps_to_rejected(anyio_backend: str) -> None:
    gateway = client_with(lambda request: httpx.Response(422))
    with pytest.raises(GatewayRejected):
        await gateway.send_message(chat_id=1, query="q", x_user_id="u")


@pytest.mark.anyio
async def test_503_maps_to_unavailable(anyio_backend: str) -> None:
    gateway = client_with(lambda request: httpx.Response(503))
    with pytest.raises(GatewayUnavailable):
        await gateway.send_message(chat_id=1, query="q", x_user_id="u")


@pytest.mark.anyio
async def test_timeout_maps_to_unavailable(anyio_backend: str) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("timeout", request=request)

    gateway = client_with(handler)
    with pytest.raises(GatewayUnavailable):
        await gateway.send_message(chat_id=1, query="q", x_user_id="u")
