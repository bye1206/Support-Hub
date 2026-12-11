import asyncio

from alembic import command
from sqlalchemy import inspect, text
from sqlalchemy.ext.asyncio import create_async_engine

from tests.test_migrations import _config
from tests.test_routing_backend import test_db_url as test_db_url

INDEXES = {
    "notifications": {"ix_notification_recipient_seq", "ix_notification_unread_recipient_seq"},
    "message_attachments": {"ix_attachments_message_position"},
}


def _indexes(url: str) -> dict[str, set[str]]:
    async def check() -> dict[str, set[str]]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as connection:
                revision = await connection.scalar(text("SELECT version_num FROM alembic_version"))
                names = await connection.run_sync(lambda conn: {
                    table: {row["name"] for row in inspect(conn).get_indexes(table)}
                    for table in INDEXES
                })
                return {"revision": revision, **names}
        finally:
            await engine.dispose()

    return asyncio.run(check())


def test_load_indexes_roundtrip(test_db_url: str) -> None:
    config = _config()
    before = _indexes(test_db_url)
    assert before["revision"] == "0040_helped_offers"
    for table, names in INDEXES.items():
        assert names <= before[table]
    command.downgrade(config, "0036_kb_versions_links")
    try:
        downgraded = _indexes(test_db_url)
        assert downgraded["revision"] == "0036_kb_versions_links"
        assert "ix_notification_recipient_seq" not in downgraded["notifications"]
        assert "ix_notification_unread_recipient_seq" in downgraded["notifications"]
        assert "ix_attachments_message_position" not in downgraded["message_attachments"]
    finally:
        command.upgrade(config, "head")
    assert _indexes(test_db_url)["revision"] == "0040_helped_offers"
