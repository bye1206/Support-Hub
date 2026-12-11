import io
import uuid
from collections.abc import Iterator
from pathlib import Path
from tempfile import SpooledTemporaryFile
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI, Request, UploadFile
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import admin
from app.auth.operators import require_operator
from app.config import Settings
from app.errors import ApiError, install_error_handlers
from app.infra.file_storage import FileStorageError, FileTooLargeError, LocalFileStorage
from app.models import KbArticle, KbAttachment, Operator

MIB = 1024 * 1024


@pytest.fixture(autouse=True)
def clean_tables_between_tests() -> None:
    pass


class TrackedStream(io.BytesIO):
    def __init__(self, content: bytes, short_reads: bool = False) -> None:
        super().__init__(content)
        self.read_sizes: list[int] = []
        self.short_reads = short_reads

    def read(self, size: int = -1) -> bytes:
        assert 0 < size <= MIB
        self.read_sizes.append(size)
        return super().read(min(size, 127) if self.short_reads else size)


@pytest.fixture
def upload_api(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[SimpleNamespace]:
    settings = Settings(_env_file=None, MAX_KB_ATTACHMENT_MB=1)
    monkeypatch.setattr(admin, "get_settings", lambda: settings)
    storage = LocalFileStorage(str(tmp_path))
    monkeypatch.setattr(admin, "LocalFileStorage", lambda: storage)
    article = KbArticle(id=uuid.uuid4(), title="Instructions", body="Steps", deleted_at=None)
    actor = Operator(id=uuid.uuid4(), email="kb@corp.test")
    repository_get = AsyncMock(return_value=article)
    monkeypatch.setattr(admin.KbRepository, "get", repository_get)
    session = MagicMock(spec=AsyncSession)
    session.__aenter__.return_value = session
    session.begin.return_value = AsyncMock()
    added: list[object] = []

    def add(item: object) -> None:
        if isinstance(item, KbAttachment):
            item.id = uuid.uuid4()
        added.append(item)

    session.add.side_effect = add
    app = FastAPI()
    install_error_handlers(app)
    app.include_router(admin.router)
    app.state.deps = SimpleNamespace(
        db=SimpleNamespace(session_factory=MagicMock(return_value=session))
    )
    app.dependency_overrides[require_operator] = lambda: actor
    with TestClient(app) as client:
        yield SimpleNamespace(
            client=client, app=app, actor=actor, session=session, storage=storage,
            settings=settings, repository_get=repository_get, article=article, added=added,
            url=f"/api/v1/admin/kb/{article.id}/attachments",
        )


@pytest.mark.parametrize("size", [MIB - 1, MIB])
def test_kb_upload_boundary(upload_api: SimpleNamespace, tmp_path: Path, size: int) -> None:
    content = b"a" * size
    response = upload_api.client.post(
        upload_api.url, files={"file": ("instruction.pdf", content, "application/pdf")}
    )
    assert response.status_code == 200
    assert response.json()["size_bytes"] == size
    assert response.json()["mime_type"] == "application/pdf"
    assert response.json()["file_name"] == "instruction.pdf"
    attachment = next(item for item in upload_api.added if isinstance(item, KbAttachment))
    assert attachment.created_by == upload_api.actor.id
    assert (tmp_path / attachment.storage_key).read_bytes() == content


@pytest.mark.anyio
@pytest.mark.parametrize("extra", [0, 1])
async def test_default_limit_with_disk_spooled_upload(
    upload_api: SimpleNamespace, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, extra: int,
) -> None:
    upload_api.settings.max_kb_attachment_mb = 50
    with SpooledTemporaryFile(max_size=MIB) as source:
        for _ in range(50):
            source.write(b"x" * MIB)
        source.write(b"x" * extra)
        source.seek(0)
        read = MagicMock(wraps=source.read)
        monkeypatch.setattr(source, "read", read)
        upload = UploadFile(file=source, size=50 * MIB + extra, filename="instruction.pdf")
        request = Request({"type": "http", "app": upload_api.app})
        if extra:
            with pytest.raises(ApiError) as caught:
                await admin.upload_kb_attachment(
                    upload_api.article.id, request, upload_api.actor, upload
                )
            assert caught.value.status_code == 413
            assert caught.value.details == {"max_size_bytes": 50 * MIB}
            read.assert_not_called()
            assert not list(tmp_path.iterdir())
        else:
            result = await admin.upload_kb_attachment(
                upload_api.article.id, request, upload_api.actor, upload
            )
            assert result["size_bytes"] == 50 * MIB
            assert all(0 < call.args[0] <= MIB for call in read.call_args_list)
            assert read.call_count == 51
            assert next(tmp_path.iterdir()).stat().st_size == 50 * MIB


def test_kb_oversize_is_rejected_before_storage(
    upload_api: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    save = AsyncMock()
    monkeypatch.setattr(upload_api.storage, "save_stream", save)
    response = upload_api.client.post(
        upload_api.url, files={"file": ("large.pdf", b"a" * (MIB + 1), "application/pdf")}
    )
    assert response.status_code == 413
    error = response.json()["error"]
    assert error["code"] == "FILE_TOO_LARGE"
    assert error["details"] == {"max_size_bytes": MIB}
    assert "1" in error["message"]
    save.assert_not_awaited()
    assert not upload_api.added
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("size,status", [(MIB, 200), (MIB + 1, 413)])
def test_chunked_multipart_upload(upload_api: SimpleNamespace, size: int, status: int) -> None:
    def body() -> Iterator[bytes]:
        yield (
            b'--kb-boundary\r\nContent-Disposition: form-data; name="file"; '
            b'filename="instruction.odt"\r\n'
            b'Content-Type: application/vnd.oasis.opendocument.text\r\n\r\n'
        )
        remaining = size
        while remaining:
            count = min(65536, remaining)
            yield b"x" * count
            remaining -= count
        yield b"\r\n--kb-boundary--\r\n"

    response = upload_api.client.post(
        upload_api.url, content=body(),
        headers={"Content-Type": "multipart/form-data; boundary=kb-boundary"},
    )
    assert "content-length" not in response.request.headers
    assert response.status_code == status
    if status == 200:
        assert response.json()["size_bytes"] == size
    else:
        assert response.json()["error"]["code"] == "FILE_TOO_LARGE"


@pytest.mark.anyio
@pytest.mark.parametrize("reported_size", [None, 1])
async def test_kb_does_not_trust_upload_size(
    upload_api: SimpleNamespace, tmp_path: Path, reported_size: int | None,
) -> None:
    stream = TrackedStream(b"a" * (MIB + 100))
    upload = UploadFile(file=stream, size=reported_size, filename="instruction.pdf")
    request = Request({"type": "http", "app": upload_api.app})
    with pytest.raises(ApiError) as caught:
        await admin.upload_kb_attachment(
            upload_api.article.id, request, upload_api.actor, upload
        )
    assert caught.value.status_code == 413
    assert caught.value.code == "FILE_TOO_LARGE"
    assert stream.tell() == MIB + 1
    assert stream.read_sizes == [MIB, 1]
    assert not list(tmp_path.iterdir())
    assert not upload_api.added


@pytest.mark.anyio
async def test_missing_filename_and_mime_keep_safe_defaults(upload_api: SimpleNamespace) -> None:
    upload = UploadFile(file=TrackedStream(b"instructions"))
    result = await admin.upload_kb_attachment(
        upload_api.article.id, Request({"type": "http", "app": upload_api.app}),
        upload_api.actor, upload,
    )
    assert result["file_name"] == "file"
    assert result["mime_type"] == "application/octet-stream"
    assert result["size_bytes"] == 12


@pytest.mark.parametrize("filename,mime", [
    ("instruction.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ("instruction.odt", "application/vnd.oasis.opendocument.text"),
    ("instruction.custom", "application/octet-stream"),
    ("../instruction.html", "text/html"),
])
def test_kb_preserves_existing_file_type_policy(
    upload_api: SimpleNamespace, tmp_path: Path, filename: str, mime: str,
) -> None:
    response = upload_api.client.post(
        upload_api.url, files={"file": (filename, b"instructions", mime)}
    )
    assert response.status_code == 200
    assert response.json()["mime_type"] == mime
    attachment = next(item for item in upload_api.added if isinstance(item, KbAttachment))
    assert len(attachment.storage_key) == 32
    assert (tmp_path / attachment.storage_key).is_file()
    assert len(list(tmp_path.iterdir())) == 1


@pytest.mark.parametrize("missing", [False, True])
def test_empty_or_missing_file(upload_api: SimpleNamespace, tmp_path: Path, missing: bool) -> None:
    files = {} if missing else {"file": ("empty.txt", b"", "text/plain")}
    response = upload_api.client.post(upload_api.url, files=files)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == ("VALIDATION_ERROR" if missing else "EMPTY_FILE")
    assert not upload_api.added
    assert not list(tmp_path.iterdir())


@pytest.mark.anyio
async def test_empty_stream_without_size_is_cleaned_up(
    upload_api: SimpleNamespace, tmp_path: Path,
) -> None:
    with pytest.raises(ApiError) as caught:
        await admin.upload_kb_attachment(
            upload_api.article.id, Request({"type": "http", "app": upload_api.app}),
            upload_api.actor, UploadFile(file=TrackedStream(b"")),
        )
    assert caught.value.code == "EMPTY_FILE"
    assert not list(tmp_path.iterdir())


def test_upload_requires_authentication(upload_api: SimpleNamespace, tmp_path: Path) -> None:
    upload_api.app.dependency_overrides.clear()
    response = upload_api.client.post(
        upload_api.url, files={"file": ("instruction.txt", b"steps", "text/plain")}
    )
    assert response.status_code == 401
    assert not upload_api.added
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("deleted", [False, True])
def test_missing_or_deleted_article_does_not_store_file(
    upload_api: SimpleNamespace, tmp_path: Path, deleted: bool,
) -> None:
    if deleted:
        from datetime import UTC, datetime

        upload_api.article.deleted_at = datetime.now(UTC)
    else:
        upload_api.repository_get.return_value = None
    response = upload_api.client.post(
        upload_api.url, files={"file": ("instruction.txt", b"steps", "text/plain")}
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "KB_NOT_FOUND"
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("phase", ["flush", "commit"])
def test_database_failure_removes_stored_upload(
    upload_api: SimpleNamespace, tmp_path: Path, phase: str,
) -> None:
    if phase == "flush":
        upload_api.session.flush.side_effect = RuntimeError("database failure")
    else:
        transaction = upload_api.session.begin.return_value
        transaction.__aexit__.side_effect = RuntimeError("database failure")
    with pytest.raises(RuntimeError, match="database failure"):
        upload_api.client.post(
            upload_api.url, files={"file": ("instruction.txt", b"steps", "text/plain")}
        )
    assert not list(tmp_path.iterdir())


def test_storage_error_is_reported(
    upload_api: SimpleNamespace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        upload_api.storage, "save_stream",
        AsyncMock(side_effect=FileStorageError("Could not store file")),
    )
    response = upload_api.client.post(
        upload_api.url, files={"file": ("instruction.txt", b"steps", "text/plain")}
    )
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "STORAGE_ERROR"
    assert response.json()["error"]["message"] == "Could not store file"
    assert not upload_api.added


@pytest.mark.anyio
@pytest.mark.parametrize("short_reads", [False, True])
async def test_storage_stream_is_bounded_and_handles_short_reads(
    tmp_path: Path, short_reads: bool,
) -> None:
    content = b"a" * (2 * MIB + 7)
    stream = TrackedStream(content, short_reads=short_reads)
    key, size = await LocalFileStorage(str(tmp_path)).save_stream(stream, max_bytes=len(content))
    assert size == len(content)
    assert (tmp_path / key).read_bytes() == content
    assert len(stream.read_sizes) > 2
    assert max(stream.read_sizes) <= MIB


@pytest.mark.anyio
async def test_storage_read_failure_removes_partial_file(tmp_path: Path) -> None:
    class BrokenStream(TrackedStream):
        def read(self, size: int = -1) -> bytes:
            if self.tell():
                raise OSError("read failed")
            return super().read(size)

    with pytest.raises(FileStorageError, match="Could not store file"):
        await LocalFileStorage(str(tmp_path)).save_stream(
            BrokenStream(b"a" * (MIB + 1)), max_bytes=2 * MIB
        )
    assert not list(tmp_path.iterdir())


@pytest.mark.anyio
async def test_storage_oversize_removes_partial_file(tmp_path: Path) -> None:
    stream = TrackedStream(b"x" * (2 * MIB))
    with pytest.raises(FileTooLargeError):
        await LocalFileStorage(str(tmp_path)).save_stream(stream, max_bytes=MIB)
    assert stream.tell() == MIB + 1
    assert not list(tmp_path.iterdir())


def test_kb_limit_default_and_environment_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MAX_KB_ATTACHMENT_MB", raising=False)
    assert Settings(_env_file=None).max_kb_attachment_mb == 50
    monkeypatch.setenv("MAX_KB_ATTACHMENT_MB", "75")
    assert Settings(_env_file=None).max_kb_attachment_mb == 75


@pytest.mark.parametrize("limit", [0, -1, 1025])
def test_kb_limit_must_be_positive_and_bounded(limit: int) -> None:
    with pytest.raises(ValidationError):
        Settings(_env_file=None, MAX_KB_ATTACHMENT_MB=limit)
