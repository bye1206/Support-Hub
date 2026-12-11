"""Local-disk file storage for message attachments (owner request 2026-11-19).

Files are stored under `files_dir` (config) keyed by a random server-side
key; the user-visible file name lives in the DB only. The storage is
deliberately dumb: open/save/read/delete — MinIO can replace it later
without touching callers (same four operations).
"""

import asyncio
import io
import re
import stat
import uuid
from pathlib import Path
from typing import BinaryIO

import anyio

from app.config import get_settings

_MAX_KEY_LENGTH = 64


class FileStorageError(Exception):
    """The file could not be stored or read."""


class FileTooLargeError(FileStorageError):
    pass


class LocalFileStorage:
    """Blocking disk IO wrapped in a worker thread (async entry points)."""

    def __init__(self, files_dir: str | None = None) -> None:
        self._files_dir = Path(files_dir or get_settings().files_dir).absolute()

    def _guard_path(self, path: Path) -> None:
        for candidate in (path, *path.parents):
            try:
                info = candidate.lstat()
            except FileNotFoundError:
                continue
            if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
                raise FileStorageError("Symlinks and reparse points are not allowed")

    def _path(self, key: str) -> Path:
        if not key or len(key) > _MAX_KEY_LENGTH or re.fullmatch(r"[A-Za-z0-9_-]+", key) is None:
            raise FileStorageError("Bad storage key")
        path = self._files_dir / key
        self._guard_path(path)
        return path

    async def require_directory(self) -> None:
        def _check() -> None:
            self._guard_path(self._files_dir)
            if not self._files_dir.is_dir():
                raise FileStorageError("Shared FILES_DIR must exist before cleanup")

        await anyio.to_thread.run_sync(_check)

    async def save(self, content: bytes, *, key: str | None = None) -> str:
        key, _ = await self.save_stream(
            io.BytesIO(content), max_bytes=max(1, len(content)), key=key
        )
        return key

    async def save_stream(
        self, source: BinaryIO, *, max_bytes: int, key: str | None = None,
    ) -> tuple[str, int]:
        if max_bytes < 1:
            raise ValueError("max_bytes must be positive")
        key = key or uuid.uuid4().hex
        path = self._path(key)

        def _write() -> tuple[str, int]:
            size = 0
            created = False
            complete = False
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as target:
                    created = True
                    while chunk := source.read(min(1024 * 1024, max_bytes - size + 1)):
                        size += len(chunk)
                        if size > max_bytes:
                            raise FileTooLargeError("File exceeds the configured size limit")
                        target.write(chunk)
                complete = True
                return key, size
            except OSError as exc:
                raise FileStorageError("Could not store file") from exc
            finally:
                if created and not complete:
                    path.unlink(missing_ok=True)

        return await anyio.to_thread.run_sync(_write)

    async def open(self, key: str) -> bytes:
        def _read() -> bytes:
            return self._path(key).read_bytes()

        try:
            return await asyncio.to_thread(_read)
        except OSError as exc:
            raise FileStorageError(f"File missing: {type(exc).__name__}") from exc

    async def delete(self, key: str) -> None:
        def _unlink() -> None:
            self._path(key).unlink(missing_ok=True)

        task = asyncio.create_task(asyncio.to_thread(_unlink))
        cancelled: asyncio.CancelledError | None = None
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError as exc:
                cancelled = exc
        task.result()
        if cancelled is not None:
            raise cancelled
