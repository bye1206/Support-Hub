import asyncio

import pytest
from alembic import command
from sqlalchemy import inspect, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import Notification, NotificationRecipientState, OutboxEvent
from app.models.notification import NOTIFICATION_KINDS
from app.services.notifications import emit
from tests.test_migrations import _config
from tests.test_routing_backend import seed
from tests.test_routing_backend import test_db_url as test_db_url


async def schema(url):
    engine = create_async_engine(url)
    try:
        async with engine.connect() as connection:
            constraints = await connection.run_sync(
                lambda conn: inspect(conn).get_check_constraints("notifications"),
            )
            kind_check = next(row["sqltext"] for row in constraints
                              if row["name"] == "ck_notification_kind")
            revision = await connection.scalar(text("SELECT version_num FROM alembic_version"))
            return revision, kind_check
    finally:
        await engine.dispose()


async def add_notification(url, kind):
    engine = create_async_engine(url)
    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            operators, tickets = await seed(session, count=1)
            ticket = tickets[0]
            await emit(
                session, recipient_id=operators[0].id, source_key="migration-message",
                kind=kind, ticket_id=ticket.id, user_id=ticket.user_id,
                conversation_id=ticket.conversation_id, data={},
            )
            await session.commit()
    finally:
        await engine.dispose()


async def stored_rows(url):
    engine = create_async_engine(url)
    try:
        async with engine.connect() as connection:
            return [list((await connection.execute(select(model.__table__))).mappings())
                    for model in (Notification, NotificationRecipientState, OutboxEvent)]
    finally:
        await engine.dispose()


@pytest.mark.parametrize("existing_kind", [None, "ticket.assigned"])
def test_message_kind_migration_roundtrip(test_db_url, existing_kind):
    config = _config()
    if existing_kind:
        asyncio.run(add_notification(test_db_url, existing_kind))
    before = asyncio.run(stored_rows(test_db_url))
    command.downgrade(config, "0034_personal_notifications")
    try:
        revision, check = asyncio.run(schema(test_db_url))
        assert revision == "0034_personal_notifications"
        assert "message.received" not in check
        assert all(kind in check for kind in NOTIFICATION_KINDS if kind != "message.received")
        assert asyncio.run(stored_rows(test_db_url)) == before
    finally:
        command.upgrade(config, "head")
    revision, check = asyncio.run(schema(test_db_url))
    assert revision == "0040_helped_offers" and len(revision) <= 32
    assert all(kind in check for kind in NOTIFICATION_KINDS)
    assert asyncio.run(stored_rows(test_db_url)) == before


def test_message_kind_downgrade_rejects_without_losing_rows_or_schema(test_db_url):
    asyncio.run(add_notification(test_db_url, "message.received"))
    before_schema = asyncio.run(schema(test_db_url))
    before_rows = asyncio.run(stored_rows(test_db_url))
    with pytest.raises(IntegrityError, match="ck_notification_kind"):
        command.downgrade(_config(), "0034_personal_notifications")
    assert asyncio.run(schema(test_db_url)) == before_schema
    assert asyncio.run(stored_rows(test_db_url)) == before_rows
    command.upgrade(_config(), "head")
    assert asyncio.run(schema(test_db_url)) == before_schema

    async def validate():
        engine = create_async_engine(test_db_url)
        try:
            async with engine.begin() as connection:
                with pytest.raises(IntegrityError, match="ck_notification_kind"):
                    async with connection.begin_nested():
                        await connection.execute(text("UPDATE notifications SET kind = 'invalid'"))
                await connection.execute(text("UPDATE notifications SET data = '{}'::jsonb"))
        finally:
            await engine.dispose()

    asyncio.run(validate())
    assert asyncio.run(stored_rows(test_db_url)) == before_rows
