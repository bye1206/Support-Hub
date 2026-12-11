import argparse
import sys
import uuid
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx
from dotenv import load_dotenv

from app.config import Settings

DEFAULT_CALLBACK_BASE = "https://support-hub.corp.tander.ru"


def _settings() -> Settings:
    env_file = Path(__file__).resolve().parents[2] / ".env"
    if not env_file.is_file():
        raise ValueError(f"Environment file not found: {env_file}")
    load_dotenv(env_file)
    settings = Settings()
    if not settings.tag_direct_mode:
        raise ValueError("TAG_DIRECT_MODE is disabled")
    if not settings.mattermost_base_url.startswith("https://"):
        raise ValueError("MATTERMOST_BASE_URL must be HTTPS")
    if not settings.mattermost_bot_token:
        raise ValueError("MATTERMOST_BOT_TOKEN is not configured")
    if settings.bot_webhook_token == "CHANGE_ME_LOCAL_ONLY_BOT_TOKEN":
        raise ValueError("BOT_WEBHOOK_TOKEN is not configured")
    return settings


def _callback_url(base: str, token: str) -> str:
    parsed = urlsplit(base)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in ("", "/")
    ):
        raise ValueError("Callback base must be a bare HTTPS origin")
    return f"{base.rstrip('/')}/api/v1/integrations/tag/rating?token={quote(token, safe='')}"


def _send_probe(client: httpx.Client, username: str, callback_url: str) -> None:
    if not username.strip():
        raise ValueError("Tag username cannot be empty")
    bot_id = client.get("/api/v4/users/me").raise_for_status().json()["id"]
    user = client.get(
        f"/api/v4/users/username/{quote(username.strip(), safe='')}"
    ).raise_for_status().json()
    if user["id"] == bot_id:
        raise ValueError("Choose your own Tag username, not the bot username")
    channel = client.post(
        "/api/v4/channels/direct", json=[bot_id, user["id"]]
    ).raise_for_status().json()
    marker = f"direct_probe_{uuid.uuid4().hex[:12]}"
    post = client.post(
        "/api/v4/posts",
        json={
            "channel_id": channel["id"],
            "message": "Проверка прямого callback Support Hub. Реальная оценка не создаётся.",
            "props": {
                "support_hub_direct_callback_probe": True,
                "attachments": [{
                    "text": (
                        "Нажмите кнопку один раз; она проверит доступ Tag "
                        "к домену Support Hub."
                    ),
                    "actions": [{
                        "id": marker,
                        "name": "Проверить соединение",
                        "type": "button",
                        "integration": {
                            "url": callback_url,
                            "context": {"ticket_id": "not-a-ticket", "score": 5, marker: True},
                        },
                    }],
                }],
            },
        },
    ).raise_for_status().json()
    print(f"Тестовая кнопка отправлена пользователю Tag: {username.strip()}")
    print(f"post_id: {post['id']}")
    print(f"Маркер в журнале API после нажатия: {marker}")
    print("Оценка и тикет не создаются: ticket_id заведомо невалиден.")


def _delete_probe(client: httpx.Client, post_id: str) -> None:
    bot_id = client.get("/api/v4/users/me").raise_for_status().json()["id"]
    post = client.get(f"/api/v4/posts/{quote(post_id, safe='')}").raise_for_status().json()
    if (
        post.get("user_id") != bot_id
        or post.get("props", {}).get("support_hub_direct_callback_probe") is not True
    ):
        raise ValueError("Refusing to delete a post that is not this bot's probe")
    client.delete(f"/api/v4/posts/{quote(post_id, safe='')}").raise_for_status()
    print(f"Тестовый пост удалён: {post_id}")


def main() -> int:
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--tag-username")
    mode.add_argument("--delete-post")
    parser.add_argument("--callback-base", default=DEFAULT_CALLBACK_BASE)
    args = parser.parse_args()
    try:
        settings = _settings()
        with httpx.Client(
            base_url=settings.mattermost_base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {settings.mattermost_bot_token}"},
            timeout=10,
        ) as client:
            if args.tag_username is not None:
                _send_probe(
                    client,
                    args.tag_username,
                    _callback_url(args.callback_base, settings.bot_webhook_token),
                )
            else:
                _delete_probe(client, args.delete_post)
    except (ValueError, KeyError, httpx.HTTPError) as exc:
        print(f"Проверка не выполнена: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
