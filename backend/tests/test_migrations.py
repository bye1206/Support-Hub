"""Migration tests: real PostgreSQL, upgrade and downgrade paths."""

import asyncio
import uuid
from datetime import UTC, datetime

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Connection, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import KbArticle, KbFolder
from tests.conftest import BACKEND_DIR

EXPECTED_TABLES = {
    "users",
    "channels",
    "user_identities",
    "corporate_accounts",
    "conversations",
    "conversation_sessions",
    "tickets",
    "messages",
    "kb_folders",
    "kb_articles",
    "kb_attachments",
}


def _config() -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    return config


def _tables(test_db_url: str) -> set[str]:
    async def check() -> set[str]:
        engine = create_async_engine(test_db_url)
        try:
            async with engine.connect() as connection:
                return await connection.run_sync(
                    lambda sync_conn: set(inspect(sync_conn).get_table_names())
                )
        finally:
            await engine.dispose()

    return asyncio.run(check())


def _check_kb_schema(connection: Connection, *, upgraded: bool) -> None:
    inspector = inspect(connection)
    article_columns = {c["name"]: c for c in inspector.get_columns("kb_articles")}
    if not upgraded:
        assert "kb_folders" not in inspector.get_table_names()
        assert "folder_id" not in article_columns
        return
    folder_columns = {c["name"]: c for c in inspector.get_columns("kb_folders")}
    assert set(folder_columns) == set(KbFolder.__table__.columns.keys())
    assert folder_columns["name"]["type"].length == 120
    assert folder_columns["name"]["nullable"] is False
    assert inspector.get_pk_constraint("kb_folders")["constrained_columns"] == ["id"]
    for column in ("created_at", "updated_at"):
        assert folder_columns[column]["default"] == "now()"
        assert folder_columns[column]["nullable"] is False
        assert folder_columns[column]["type"].timezone is True
    for model, column in ((KbFolder, "parent_id"), (KbArticle, "folder_id")):
        table = model.__tablename__
        columns = folder_columns if model is KbFolder else article_columns
        assert columns[column]["nullable"] is True
        indexes = {i["name"]: i for i in inspector.get_indexes(table)}
        index_name = f"ix_{table}_{column}"
        assert index_name in {i.name for i in model.__table__.indexes}
        assert indexes[index_name]["column_names"] == [column]
        assert indexes[index_name]["unique"] is False
        foreign_key = next(
            fk for fk in inspector.get_foreign_keys(table)
            if fk["constrained_columns"] == [column]
        )
        assert foreign_key["referred_table"] == "kb_folders"
        assert foreign_key["referred_columns"] == ["id"]
        assert foreign_key["options"]["ondelete"] == "SET NULL"


def test_kb_folders_migration_roundtrip(test_db_url: str) -> None:
    async def check(*, upgraded: bool) -> None:
        engine = create_async_engine(test_db_url)
        try:
            async with engine.connect() as connection:
                await connection.run_sync(_check_kb_schema, upgraded=upgraded)
        finally:
            await engine.dispose()

    asyncio.run(check(upgraded=True))
    config = _config()
    command.downgrade(config, "0026_kb_attachments")
    try:
        asyncio.run(check(upgraded=False))
    finally:
        command.upgrade(config, "head")
    asyncio.run(check(upgraded=True))


@pytest.mark.parametrize("legacy_timestamps", [False, True])
def test_kb_folder_timestamp_defaults_forward_migration(
    test_db_url: str, legacy_timestamps: bool,
) -> None:
    config = _config()
    parent_id, child_id, article_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    created_at = datetime(2026, 1, 1, tzinfo=UTC)
    updated_at = datetime(2026, 1, 2, tzinfo=UTC)

    async def prepare() -> None:
        engine = create_async_engine(test_db_url)
        try:
            async with engine.begin() as connection:
                assert await connection.scalar(text(
                    "SELECT version_num FROM alembic_version"
                )) == "0027_kb_folders"
                if legacy_timestamps:
                    await connection.execute(text(
                        "ALTER TABLE kb_folders ALTER COLUMN created_at DROP DEFAULT, "
                        "ALTER COLUMN updated_at DROP DEFAULT"
                    ))
            factory = async_sessionmaker(engine)
            if legacy_timestamps:
                async with factory() as session:
                    session.add(KbFolder(name="Original insert", parent_id=None))
                    with pytest.raises(IntegrityError, match="created_at") as error:
                        await session.flush()
                    assert error.value.orig.sqlstate == "23502"
                    await session.rollback()
            async with factory() as session, session.begin():
                session.add(KbFolder(
                    id=parent_id, name="Parent", parent_id=None,
                    created_at=created_at, updated_at=updated_at,
                ))
                await session.flush()
                session.add(KbFolder(
                    id=child_id, name="Child", parent_id=parent_id,
                    created_at=created_at, updated_at=updated_at,
                ))
                await session.flush()
                session.add(KbArticle(
                    id=article_id, title="Existing article", body="Body", folder_id=child_id,
                ))
        finally:
            await engine.dispose()

    async def check(*, repaired: bool) -> None:
        engine = create_async_engine(test_db_url)
        try:
            async with engine.begin() as connection:
                columns = await connection.run_sync(
                    lambda conn: {c["name"]: c for c in inspect(conn).get_columns("kb_folders")}
                )
                for column in ("created_at", "updated_at"):
                    expected = "now()" if repaired or not legacy_timestamps else None
                    assert columns[column]["default"] == expected
                if repaired:
                    await connection.run_sync(_check_kb_schema, upgraded=True)
                    row = (await connection.execute(text(
                        "INSERT INTO kb_folders (id, name) VALUES (:id, 'Default timestamps') "
                        "RETURNING created_at, updated_at"
                    ), {"id": uuid.uuid4()})).one()
                    assert row.created_at.utcoffset() is not None
                    assert row.created_at == row.updated_at
            async with async_sessionmaker(engine)() as session:
                parent = await session.get(KbFolder, parent_id)
                child = await session.get(KbFolder, child_id)
                article = await session.get(KbArticle, article_id)
                assert parent is not None and child is not None and article is not None
                assert parent.name == "Parent" and parent.parent_id is None
                assert child.name == "Child" and child.parent_id == parent_id
                assert article.folder_id == child_id
                for folder in (parent, child):
                    assert folder.created_at == created_at
                    assert folder.updated_at == updated_at
        finally:
            await engine.dispose()

    command.downgrade(config, "0027_kb_folders")
    try:
        asyncio.run(prepare())
        command.upgrade(config, "0027_kb_folders")
        asyncio.run(check(repaired=False))
        command.upgrade(config, "head")
        asyncio.run(check(repaired=True))
        command.downgrade(config, "0027_kb_folders")
        asyncio.run(check(repaired=True))
        command.upgrade(config, "head")
        asyncio.run(check(repaired=True))
    finally:
        command.upgrade(config, "head")


def test_upgrade_creates_all_first_group_tables(test_db_url: str) -> None:
    assert EXPECTED_TABLES.issubset(_tables(test_db_url))


def test_downgrade_then_upgrade_roundtrip(test_db_url: str) -> None:
    config = _config()

    command.downgrade(config, "base")
    try:
        assert EXPECTED_TABLES.isdisjoint(_tables(test_db_url))
    finally:
        # Restore head even if the assertion above fails: later tests need tables.
        command.upgrade(config, "head")

    assert EXPECTED_TABLES.issubset(_tables(test_db_url))
