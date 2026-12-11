import argparse
import asyncio
import os
from pathlib import Path

from dotenv import load_dotenv
from sqlalchemy import func, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.config import get_settings
from app.infra.file_storage import FileStorageError, LocalFileStorage
from app.models import FileDeletion
from app.repositories.file_cleanup import FileCleanupRepository

REASON = "test_chat_purge_20261208"


async def run(*, apply: bool, database: str | None, files_dir: str | None) -> None:
    env_file = Path(__file__).resolve().parents[2] / ".env"
    if env_file.is_file():
        load_dotenv(env_file)
    elif not os.environ.get("DATABASE_URL"):
        raise ValueError("Support Hub environment file is missing")
    settings = get_settings()
    actual_database = make_url(settings.database_url).database
    actual_files_dir = Path(settings.files_dir).absolute()
    if apply and (
        not database or actual_database != database
        or not files_dir or actual_files_dir != Path(files_dir).absolute()
    ):
        raise ValueError("Expected database and FILES_DIR must match the current configuration")
    engine = create_async_engine(settings.database_url)
    try:
        factory = async_sessionmaker(engine, expire_on_commit=False)
        async with factory() as session:
            total = await session.scalar(
                select(func.count()).select_from(FileDeletion)
                .where(FileDeletion.reason == REASON)
            )
        print(f"Database: {actual_database}; FILES_DIR: {actual_files_dir}")
        print(f"Files queued for this purge: {total}")
        if not apply or not total:
            return
        storage = LocalFileStorage(str(actual_files_dir))
        await storage.require_directory()
        repository = FileCleanupRepository()
        async with factory() as session, session.begin():
            await session.execute(text("SET LOCAL lock_timeout = '5s'"))
            await session.execute(text(
                "LOCK TABLE message_attachments, kb_attachments IN SHARE MODE NOWAIT"
            ))
            rows = list(await session.scalars(
                select(FileDeletion).where(FileDeletion.reason == REASON)
                .order_by(FileDeletion.storage_key).with_for_update(skip_locked=True)
            ))
            deleted = 0
            referenced = 0
            failed = 0
            for tombstone in rows:
                if await repository.is_referenced(session, tombstone.storage_key):
                    referenced += 1
                    continue
                try:
                    await storage.delete(tombstone.storage_key)
                except (FileStorageError, OSError):
                    failed += 1
                    continue
                await session.delete(tombstone)
                deleted += 1
        print(f"Deleted: {deleted}; still referenced: {referenced}; failed: {failed}")
    finally:
        await engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--expected-database")
    parser.add_argument("--expected-files-dir")
    args = parser.parse_args()
    asyncio.run(run(
        apply=args.apply, database=args.expected_database,
        files_dir=args.expected_files_dir,
    ))


if __name__ == "__main__":
    main()
