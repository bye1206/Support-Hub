import asyncio
from datetime import UTC, datetime, timedelta

import pytest
from alembic import command
from fastapi.testclient import TestClient
from sqlalchemy import inspect, select, text, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import KbArticle, KbArticleLink, KbArticleLock, KbArticleVersion, OutboxEvent
from tests.test_migrations import _config
from tests.test_operator_api import TOKEN, api_deps, client, operator_env

__all__ = ["api_deps", "client", "operator_env"]


def as_operator(email: str, name: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {TOKEN}",
        "X-Operator-Email": email,
        "X-Operator-Name": name,
    }


ANNA = as_operator("anna@corp.test", "Anna")
BORIS = as_operator("boris@corp.test", "Boris")


def create(client: TestClient, title: str, body: str = "Body") -> dict:
    response = client.post("/api/v1/admin/kb", headers=ANNA, json={"title": title, "body": body})
    assert response.status_code == 201, response.text
    return response.json()


def lock(client: TestClient, article_id: str, who: dict[str, str] = ANNA):
    return client.post(f"/api/v1/admin/kb/{article_id}/lock", headers=who)


def save(client: TestClient, article_id: str, body: str, who: dict[str, str] = ANNA, **extra):
    return client.put(
        f"/api/v1/admin/kb/{article_id}", headers=who, json={"body": body, **extra},
    )


async def scalars(session_factory, stmt):
    async with session_factory() as session:
        return list((await session.scalars(stmt)).all())


@pytest.mark.anyio
async def test_versions_keep_last_three_and_restore_creates_new_save(
    client: TestClient, session_factory,
) -> None:
    article = create(client, "Versions", "v0")
    article_id = article["article_id"]
    assert lock(client, article_id).status_code == 200
    for index in range(1, 6):
        assert save(client, article_id, f"v{index}").status_code == 200
    unchanged = save(client, article_id, "v5")
    assert unchanged.status_code == 200
    versions = client.get(f"/api/v1/admin/kb/{article_id}/versions", headers=BORIS).json()
    assert [v["body"] for v in versions["versions"]] == ["v4", "v3", "v2"]
    assert all(v["author_name"] == "Anna" for v in versions["versions"])
    assert len(await scalars(session_factory, select(KbArticleVersion))) == 3
    client.delete(f"/api/v1/admin/kb/{article_id}/lock", headers=ANNA)
    target = versions["versions"][2]
    current = client.get(f"/api/v1/admin/kb/{article_id}", headers=BORIS).json()
    restored = client.post(
        f"/api/v1/admin/kb/{article_id}/versions/{target['version_id']}/restore",
        headers=BORIS, json={"expected_updated_at": current["updated_at"]},
    )
    assert restored.status_code == 200, restored.text
    assert restored.json()["body"] == "v2"
    assert restored.json()["updated_by"] == "Boris"
    after = client.get(f"/api/v1/admin/kb/{article_id}/versions", headers=BORIS).json()
    assert [v["body"] for v in after["versions"]] == ["v5", "v4", "v3"]
    history = client.get(f"/api/v1/admin/kb/{article_id}/history", headers=BORIS).json()
    assert history["events"][-1]["action"] == "Восстановлена версия"
    missing = client.post(
        f"/api/v1/admin/kb/{article_id}/versions/{target['version_id']}/restore", headers=BORIS,
    )
    assert missing.status_code == 404
    stale = client.post(
        f"/api/v1/admin/kb/{article_id}/versions/{after['versions'][0]['version_id']}/restore",
        headers=BORIS, json={"expected_updated_at": current["updated_at"]},
    )
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "KB_CONFLICT"


@pytest.mark.anyio
async def test_lock_conflict_save_requires_lock_and_optimistic_check(
    client: TestClient, session_factory,
) -> None:
    article_id = create(client, "Locked")["article_id"]
    no_lock = save(client, article_id, "Without lock")
    assert no_lock.status_code == 409
    assert no_lock.json()["error"]["code"] == "KB_LOCK_REQUIRED"
    acquired = lock(client, article_id)
    assert acquired.status_code == 200
    assert acquired.json()["operator_name"] == "Anna"
    assert acquired.json()["held_by_me"] is True
    renewed = lock(client, article_id)
    assert renewed.json()["acquired_at"] == acquired.json()["acquired_at"]
    assert renewed.json()["expires_at"] >= acquired.json()["expires_at"]
    conflict = lock(client, article_id, BORIS)
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "KB_LOCKED"
    assert "Anna" in conflict.json()["error"]["message"]
    assert "UTC" not in conflict.json()["error"]["message"]
    blocked = save(client, article_id, "Boris text", BORIS)
    assert blocked.status_code == 409
    assert blocked.json()["error"]["code"] == "KB_LOCKED"
    listed = client.get("/api/v1/admin/kb", headers=BORIS).json()["articles"][0]
    assert listed["lock"]["operator_name"] == "Anna"
    assert listed["lock"]["held_by_me"] is False
    stale = save(client, article_id, "Old base", expected_updated_at="2000-01-01T00:00:00+00:00")
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "KB_CONFLICT"
    current = client.get(f"/api/v1/admin/kb/{article_id}", headers=ANNA).json()
    saved = save(client, article_id, "Anna text", expected_updated_at=current["updated_at"])
    assert saved.status_code == 200, saved.text
    assert client.delete(f"/api/v1/admin/kb/{article_id}/lock", headers=ANNA).status_code == 204
    assert client.get(f"/api/v1/admin/kb/{article_id}", headers=BORIS).json()["lock"] is None
    assert lock(client, article_id, BORIS).status_code == 200
    events = (await scalars(
        session_factory,
        select(OutboxEvent.event_type).where(OutboxEvent.event_type.like("kb.%"))
        .order_by(OutboxEvent.created_at),
    ))
    assert {"kb.article.updated", "kb.article.locked", "kb.article.unlocked"} <= set(events)
    assert events.count("kb.article.locked") == 2


@pytest.mark.anyio
async def test_expired_lock_is_ignored_and_can_be_taken_over(
    client: TestClient, session_factory,
) -> None:
    article_id = create(client, "Expiry")["article_id"]
    assert lock(client, article_id).status_code == 200

    async def expire() -> None:
        async with session_factory() as session, session.begin():
            await session.execute(update(KbArticleLock).values(
                expires_at=datetime.now(UTC) - timedelta(seconds=1)
            ))

    await expire()
    assert client.get(f"/api/v1/admin/kb/{article_id}", headers=BORIS).json()["lock"] is None
    expired_save = save(client, article_id, "Too late")
    assert expired_save.status_code == 409
    assert expired_save.json()["error"]["code"] == "KB_LOCK_REQUIRED"
    taken = lock(client, article_id, BORIS)
    assert taken.status_code == 200
    assert taken.json()["operator_name"] == "Boris"
    assert save(client, article_id, "Boris wins", BORIS).status_code == 200
    assert lock(client, article_id).status_code == 409
    assert client.delete(f"/api/v1/admin/kb/{article_id}", headers=ANNA).status_code == 409
    assert client.delete(f"/api/v1/admin/kb/{article_id}", headers=BORIS).status_code == 204
    assert (await scalars(session_factory, select(KbArticleLock))) == []


@pytest.mark.anyio
async def test_links_crud_without_touching_body(client: TestClient, session_factory) -> None:
    source = create(client, "Source", "Text without links")
    target = create(client, "Target", "Other")
    url = f"/api/v1/admin/kb/{source['article_id']}/links"
    added = client.post(url, headers=BORIS, json={"target_id": target["article_id"]})
    assert added.status_code == 201
    assert added.json()["links"] == [target["article_id"]]
    again = client.post(url, headers=BORIS, json={"target_id": target["article_id"]})
    assert again.status_code == 201 and again.json()["created"] is False
    self_link = client.post(url, headers=BORIS, json={"target_id": source["article_id"]})
    assert self_link.status_code == 422
    listed = {a["article_id"]: a for a in client.get("/api/v1/admin/kb", headers=ANNA).json()[
        "articles"
    ]}
    assert listed[source["article_id"]]["links"] == [target["article_id"]]
    assert listed[source["article_id"]]["body"] == "Text without links"
    assert client.delete(
        f"/api/v1/admin/kb/{target['article_id']}", headers=ANNA,
    ).status_code == 204
    hidden = client.get(f"/api/v1/admin/kb/{source['article_id']}", headers=ANNA).json()
    assert hidden["links"] == []
    assert client.post(
        f"/api/v1/admin/kb/{target['article_id']}/restore", headers=ANNA,
    ).status_code == 200
    removed = client.delete(f"{url}/{target['article_id']}", headers=ANNA)
    assert removed.status_code == 200 and removed.json()["links"] == []
    missing = client.delete(f"{url}/{target['article_id']}", headers=ANNA)
    assert missing.status_code == 404
    assert "тексте" in missing.json()["error"]["message"]
    rows = (await scalars(session_factory, select(KbArticleLink)))
    assert rows == []
    bodies = (await scalars(session_factory, select(KbArticle.body).order_by(KbArticle.title)))
    assert bodies == ["Text without links", "Other"]


def _schema(url: str) -> tuple[str, set[str]]:
    async def check() -> tuple[str, set[str]]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as connection:
                tables = await connection.run_sync(lambda c: set(inspect(c).get_table_names()))
                revision = await connection.scalar(text("SELECT version_num FROM alembic_version"))
                return revision, tables
        finally:
            await engine.dispose()

    return asyncio.run(check())


def test_kb_versions_links_migration_roundtrip(test_db_url: str) -> None:
    new_tables = {"kb_article_versions", "kb_article_locks", "kb_article_links"}

    async def seed() -> None:
        engine = create_async_engine(test_db_url)
        try:
            async with async_sessionmaker(engine)() as session, session.begin():
                session.add(KbArticle(title="Kept", body="Body [[Other]]"))
        finally:
            await engine.dispose()

    asyncio.run(seed())
    revision, tables = _schema(test_db_url)
    assert revision == "0040_helped_offers" and new_tables <= tables
    config = _config()
    command.downgrade(config, "0035_message_notifications")
    try:
        revision, tables = _schema(test_db_url)
        assert revision == "0035_message_notifications"
        assert not new_tables & tables
        assert "kb_articles" in tables
    finally:
        command.upgrade(config, "head")
    revision, tables = _schema(test_db_url)
    assert revision == "0040_helped_offers" and new_tables <= tables

    async def body() -> list[str]:
        engine = create_async_engine(test_db_url)
        try:
            async with engine.connect() as connection:
                return list((await connection.scalars(select(KbArticle.body))).all())
        finally:
            await engine.dispose()

    assert asyncio.run(body()) == ["Body [[Other]]"]


@pytest.mark.parametrize("event_type", ["kb.article.updated", "kb.article.locked"])
def test_kb_events_are_broadcast_not_personal(event_type: str) -> None:
    from app.api.ws import PERSONAL_EVENTS

    assert event_type not in PERSONAL_EVENTS
