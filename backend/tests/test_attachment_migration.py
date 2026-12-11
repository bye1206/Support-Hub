import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import Message
from tests.conftest import BACKEND_DIR
from tests.test_ai_runs import _seed_user_message


def test_multiple_attachment_forward_migration(test_db_url: str) -> None:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    ids = [uuid.uuid4() for _ in range(3)]
    target_id = None

    async def seed() -> tuple[uuid.UUID, uuid.UUID]:
        engine = create_async_engine(test_db_url)
        try:
            factory = async_sessionmaker(engine, expire_on_commit=False)
            return await _seed_user_message(factory)
        finally:
            await engine.dispose()

    async def prepare() -> None:
        nonlocal target_id
        engine = create_async_engine(test_db_url)
        factory = async_sessionmaker(engine, expire_on_commit=False)
        try:
            async with factory() as session, session.begin():
                target_id = await session.scalar(
                    select(Message.id).where(Message.id != message_id).limit(1)
                )
                for index, attachment_id in enumerate(ids):
                    await session.execute(text(
                        "INSERT INTO message_attachments "
                        "(id, conversation_id, message_id, file_name, mime_type, "
                        "size_bytes, storage_key) VALUES "
                        "(:id, :conversation_id, :message_id, 'same.png', 'image/png', 1, :key)"
                    ), {
                        "id": attachment_id, "conversation_id": conversation_id,
                        "message_id": message_id if index == 0 else None, "key": str(index),
                    })
            async with factory() as session:
                with pytest.raises(IntegrityError, match="message_id") as error:
                    await session.execute(text(
                        "UPDATE message_attachments SET message_id = :message_id "
                        "WHERE id IN (:first, :second)"
                    ), {"message_id": target_id, "first": ids[1], "second": ids[2]})
                assert error.value.orig.sqlstate == "23505"
                await session.rollback()
        finally:
            await engine.dispose()

    async def check_and_link() -> None:
        engine = create_async_engine(test_db_url)
        try:
            async with engine.begin() as connection:
                constraints = await connection.run_sync(
                    lambda conn: inspect(conn).get_unique_constraints("message_attachments")
                )
                assert not any(c["column_names"] == ["message_id"] for c in constraints)
                indexes = await connection.run_sync(
                    lambda conn: inspect(conn).get_indexes("message_attachments")
                )
                assert any(
                    i["column_names"] == ["message_id"] and not i["unique"] for i in indexes
                )
                before = list((await connection.execute(text(
                    "SELECT id, storage_key, message_id, position FROM message_attachments "
                    "ORDER BY storage_key"
                ))).mappings())
                assert [row["id"] for row in before] == ids
                assert before[0]["message_id"] is not None
                assert all(row["message_id"] is None for row in before[1:])
                assert all(row["position"] == 0 for row in before)
                for position, attachment_id in enumerate(ids[1:]):
                    await connection.execute(text(
                        "UPDATE message_attachments SET message_id = :message_id, "
                        "position = :position WHERE id = :id"
                    ), {"message_id": target_id, "position": position, "id": attachment_id})
                assert await connection.scalar(text(
                    "SELECT count(*) FROM message_attachments WHERE message_id = :message_id"
                ), {"message_id": target_id}) == 2
        finally:
            await engine.dispose()

    async def unlink_second() -> None:
        engine = create_async_engine(test_db_url)
        try:
            async with engine.begin() as connection:
                await connection.execute(text(
                    "UPDATE message_attachments SET message_id = NULL WHERE id = :id"
                ), {"id": ids[2]})
        finally:
            await engine.dispose()

    message_id, conversation_id = asyncio.run(seed())
    command.downgrade(config, "0028_kb_folder_ts_defaults")
    try:
        asyncio.run(prepare())
        command.upgrade(config, "head")
        asyncio.run(check_and_link())
        with pytest.raises(IntegrityError):
            command.downgrade(config, "0028_kb_folder_ts_defaults")
        asyncio.run(unlink_second())
        command.downgrade(config, "0028_kb_folder_ts_defaults")
    finally:
        command.upgrade(config, "head")
