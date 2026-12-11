"""Async PostgreSQL access via SQLAlchemy 2.x.

Models and Alembic migrations arrive at stage 3; this module only owns the
engine lifecycle and a minimal liveness probe.
"""

import asyncio
import threading
from collections.abc import AsyncIterator, Coroutine
from contextlib import asynccontextmanager
from typing import Any

from sqlalchemy import text
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import (
    AsyncConnection,
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

UPLOAD_RESERVATION_FACTORY = "upload_reservation_factory"


async def _finish_cleanup(operation: Coroutine[Any, Any, None]) -> None:
    task = asyncio.create_task(operation)
    cancelled: asyncio.CancelledError | None = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            cancelled = exc
    task.result()
    if cancelled is not None:
        raise cancelled


class UploadReservationDatabase:
    def __init__(self, database_url: str | URL) -> None:
        self._engine = create_async_engine(
            database_url, pool_pre_ping=True, pool_size=2, max_overflow=0, pool_timeout=10,
        )
        self.session_factory = async_sessionmaker(self._engine, expire_on_commit=False)

    async def close(self) -> None:
        await _finish_cleanup(self._engine.dispose())


_FALLBACK_POOLS: dict[tuple[int, str], UploadReservationDatabase] = {}
_FALLBACK_GUARD = threading.Lock()


def _fallback_key(database_url: str | URL) -> tuple[int, str]:
    if isinstance(database_url, URL):
        rendered = database_url.render_as_string(hide_password=False)
    else:
        rendered = database_url
    return id(asyncio.get_running_loop()), rendered


def _dispose_pool(pool: UploadReservationDatabase) -> None:
    try:
        pool._engine.sync_engine.dispose()
    except Exception:
        return


def _retire_other_loops(loop_id: int) -> None:
    stale = [key for key in _FALLBACK_POOLS if key[0] != loop_id]
    for key in stale:
        _dispose_pool(_FALLBACK_POOLS.pop(key))


def _fallback_pool(database_url: str | URL) -> UploadReservationDatabase:
    key = _fallback_key(database_url)
    with _FALLBACK_GUARD:
        _retire_other_loops(key[0])
        pool = _FALLBACK_POOLS.get(key)
        if pool is None:
            pool = UploadReservationDatabase(database_url)
            _FALLBACK_POOLS[key] = pool
        return pool


async def close_upload_reservation_fallback() -> None:
    loop_id = id(asyncio.get_running_loop())
    with _FALLBACK_GUARD:
        current = [key for key in _FALLBACK_POOLS if key[0] == loop_id]
        pools = [_FALLBACK_POOLS.pop(key) for key in current]
        stale = [key for key in _FALLBACK_POOLS if key[0] != loop_id]
        for key in stale:
            _dispose_pool(_FALLBACK_POOLS.pop(key))
    failure: BaseException | None = None
    for pool in pools:
        try:
            await pool.close()
        except BaseException as exc:
            if failure is None:
                failure = exc
    if failure is not None:
        raise failure


@asynccontextmanager
async def upload_reservation_factory(
    session: AsyncSession,
) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    factory = session.info.get(UPLOAD_RESERVATION_FACTORY)
    if factory is not None:
        yield factory
        return
    bind = session.bind
    if bind is None:
        raise ValueError("Upload cleanup requires a bound session")
    source = bind.engine if isinstance(bind, AsyncConnection) else bind
    yield _fallback_pool(source.url).session_factory


class DatabaseClient:
    def __init__(self, database_url: str) -> None:
        # Perf round (2026-11-17): the workspace polls + WS fan-out easily
        # exceed 5+5 connections; exhausted pool == perceived freezes.
        self._engine: AsyncEngine = create_async_engine(
            database_url,
            pool_pre_ping=True,
            pool_size=10,
            max_overflow=10,
            pool_timeout=10,
        )
        self._upload_reservations = UploadReservationDatabase(database_url)
        self._session_factory = async_sessionmaker(
            self._engine, expire_on_commit=False,
            info={UPLOAD_RESERVATION_FACTORY: self._upload_reservations.session_factory},
        )

    @property
    def session_factory(self) -> async_sessionmaker:
        """Sessions for service calls: one per request/worker task."""
        return self._session_factory

    async def health_check(self) -> None:
        """Raise if the database is unreachable; return otherwise."""
        async with self._engine.connect() as connection:
            await connection.execute(text("SELECT 1"))

    async def close(self) -> None:
        try:
            await self._upload_reservations.close()
        finally:
            try:
                await close_upload_reservation_fallback()
            finally:
                await _finish_cleanup(self._engine.dispose())
