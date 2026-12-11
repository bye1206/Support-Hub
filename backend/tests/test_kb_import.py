"""KB import from Confluence HTML exports (owner request, 2026-12-02)."""

import io
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.api import admin
from app.config import Settings
from app.errors import ApiError
from app.infra.file_storage import LocalFileStorage
from app.models import KbArticle, KbAttachment, KbFolder, OutboxEvent
from app.services import kb_import
from tests.test_operator_api import TOKEN, api_deps, client, operator_env

__all__ = ["api_deps", "client", "operator_env"]

INDEX_HTML = """<html><body><div class="plugin_pagetree"><ul>
<li><a href="Home_100.html">Главная</a>
  <ul><li><a href="Setup_200.html">Настройка</a></li></ul>
</li>
<li><a href="Guide_300.html">Руководство</a></li>
</ul></div></body></html>"""

HOME_HTML = """<html><head><title>Главная : Demo Space</title></head><body>
<div id="main-content">
<h1 id="title-text">Главная</h1>
<p>Правила <b>важно</b>, <i>акцент</i>, сочетание <code>Ctrl+C</code>.</p>
<ul><li>пункт один</li><li><input type="checkbox" checked>готово</li></ul>
<pre>line1
line2</pre>
<blockquote>цитата оператора</blockquote>
<table><tbody><tr><th>Колонка</th></tr><tr><td>зна|чение</td></tr></tbody></table>
<p>Смотрите <a href="Setup_200.html">Настройка</a> и <a href="https://example.com">ресурс</a>.</p>
<p><img src="attachments/100/pic.png" alt="скрин"></p>
<script>alert('x')</script>
</div></body></html>"""

SETUP_HTML = (
    "<html><head><title>Настройка</title></head><body>"
    "<div class='wiki-content'><p>Шаги настройки</p></div></body></html>"
)
GUIDE_HTML = (
    "<html><head><title>Руководство</title></head><body>"
    "<div class='wiki-content'><p>Содержание руководства</p></div></body></html>"
)


def as_operator(email: str, name: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {TOKEN}",
        "X-Operator-Email": email,
        "X-Operator-Name": name,
    }


ANNA = as_operator("import-anna@corp.test", "Anna")


def make_zip(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return buffer.getvalue()


def space_zip() -> bytes:
    return make_zip({
        "index.html": INDEX_HTML.encode(),
        "Home_100.html": HOME_HTML.encode(),
        "Setup_200.html": SETUP_HTML.encode(),
        "Guide_300.html": GUIDE_HTML.encode(),
        "attachments/100/pic.png": b"png-bytes",
    })


def post_import(
    client: TestClient, payload: bytes, filename: str = "space.zip", **fields: str,
):
    mime = "application/zip" if filename.endswith(".zip") else "text/html"
    return client.post(
        "/api/v1/admin/kb/import",
        headers=ANNA,
        files={"file": (filename, payload, mime)},
        data={"dry_run": "true", **fields},
    )


async def scalars(session_factory, stmt):
    async with session_factory() as session:
        return list((await session.scalars(stmt)).all())


async def scalar(session_factory, stmt):
    async with session_factory() as session:
        return (await session.scalar(stmt))


@pytest.fixture
def storage_dir(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    storage = LocalFileStorage(str(tmp_path))
    monkeypatch.setattr(admin, "LocalFileStorage", lambda: storage)
    return tmp_path


def test_converts_confluence_markup_to_kb_markdown() -> None:
    plan = kb_import.KbImportSource(HOME_HTML.encode(), "page.html").build_plan()
    page = plan.pages[0]
    assert page.title == "Главная"
    assert "# Главная" in page.body
    assert "Правила **важно**, *акцент*, сочетание `Ctrl+C`." in page.body
    assert "- пункт один" in page.body
    assert "- [x] готово" in page.body
    assert "```\nline1\nline2\n```" in page.body
    assert "> цитата оператора" in page.body
    assert "| Колонка |" in page.body
    assert "| зна\\|чение |" in page.body
    assert "[ресурс](https://example.com)" in page.body
    assert "Смотрите [[Настройка]]" not in page.body
    assert any("pic.png" in warning for warning in page.warnings)
    assert "не найдено и пропущено" in page.warnings[0]
    assert "alert" not in page.body


def test_zip_plan_builds_hierarchy_and_attachments() -> None:
    plan = kb_import.KbImportSource(space_zip(), "space.zip").build_plan()
    assert [page.title for page in plan.pages] == ["Главная", "Настройка", "Руководство"]
    paths = {page.title: page.folder_path for page in plan.pages}
    assert paths["Главная"] == []
    assert paths["Настройка"] == ["Главная"]
    assert paths["Руководство"] == []
    home = plan.pages[0]
    assert len(home.attachments) == 1
    assert home.attachments[0].file_name == "pic.png"
    assert home.attachments[0].is_image is True
    assert "[[Настройка]]" in home.body
    assert "![pic.png](" in home.body
    assert kb_import.attachment_token(0) in home.body
    assert home.attachments[0].source_path == "attachments/100/pic.png"


def test_page_limit_rejects_oversized_export(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(kb_import, "KB_IMPORT_MAX_PAGES", 2)
    files = {f"Page_{index}.html": b"<html><body><p>x</p></body></html>" for index in range(3)}
    with pytest.raises(ApiError) as caught:
        kb_import.KbImportSource(make_zip(files), "space.zip").build_plan()
    assert caught.value.code == "IMPORT_TOO_MANY_PAGES"


def test_uncompressed_total_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(kb_import, "KB_IMPORT_MAX_TOTAL_BYTES", 10)
    with pytest.raises(ApiError) as caught:
        kb_import.KbImportSource(make_zip({"page.html": b"x" * 64}), "space.zip").build_plan()
    assert caught.value.code == "IMPORT_TOO_LARGE"


def test_import_requires_auth(client: TestClient) -> None:
    response = client.post(
        "/api/v1/admin/kb/import",
        files={"file": ("space.zip", space_zip(), "application/zip")},
    )
    assert response.status_code == 401


@pytest.mark.anyio
async def test_deactivated_operator_is_forbidden(
    client: TestClient, session_factory,
) -> None:
    assert post_import(client, space_zip()).status_code == 200
    async with session_factory() as session, session.begin():
        operator = (
            await session.scalars(
                select(admin.Operator).where(
                    admin.Operator.email == "import-anna@corp.test"
                )
            )
        ).one()
        operator.is_active = False
    assert post_import(client, space_zip()).status_code == 403


def test_unsupported_file_type(client: TestClient) -> None:
    response = post_import(client, b"text", filename="notes.txt")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "IMPORT_UNSUPPORTED"


def test_oversize_upload_rejected(
    client: TestClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(admin, "KB_IMPORT_MAX_ZIP_BYTES", 1024)
    response = post_import(client, b"x" * 2048)
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "FILE_TOO_LARGE"


def test_zip_slip_entry_is_rejected(client: TestClient) -> None:
    response = post_import(
        client, make_zip({"../evil.html": b"<html><body><p>x</p></body></html>"}),
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "IMPORT_UNSAFE"


def test_invalid_archive_rejected(client: TestClient) -> None:
    response = post_import(client, b"not a zip", filename="broken.zip")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "IMPORT_ARCHIVE_INVALID"


@pytest.mark.anyio
async def test_dry_run_previews_without_writing(
    client: TestClient, storage_dir: Path, session_factory,
) -> None:
    response = post_import(client, space_zip(), dry_run="true")
    assert response.status_code == 200
    preview = response.json()
    assert preview["dry_run"] is True
    assert preview["total"] == 3
    pages = {page["title"]: page for page in preview["pages"]}
    assert pages["Настройка"]["folder_path"] == "Главная"
    assert pages["Главная"]["attachments"] == 1
    assert (await scalar(session_factory, select(func.count()).select_from(KbArticle))) == 0
    assert (await scalar(session_factory, select(func.count()).select_from(KbFolder))) == 0
    assert (await scalar(session_factory, select(func.count()).select_from(KbAttachment))) == 0
    assert not list(storage_dir.iterdir())


@pytest.mark.anyio
async def test_import_creates_hierarchy_links_and_attachments(
    client: TestClient, storage_dir: Path, session_factory,
) -> None:
    response = post_import(client, space_zip(), dry_run="false")
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["dry_run"] is False
    assert result["created"] == 3
    assert result["skipped"] == 0
    assert result["folder_id"]

    folders = {
        folder["name"]: folder
        for folder in client.get("/api/v1/admin/kb/folders", headers=ANNA).json()["folders"]
    }
    root = folders["Импорт space"]
    assert root["parent_id"] is None
    assert folders["Главная"]["parent_id"] == root["folder_id"]
    assert set(folders) == {"Импорт space", "Главная"}

    articles = {
        article["title"]: article
        for article in client.get("/api/v1/admin/kb", headers=ANNA).json()["articles"]
    }
    assert set(articles) == {"Главная", "Настройка", "Руководство"}
    home = articles["Главная"]
    assert home["folder_id"] == root["folder_id"]
    assert "[[Настройка]]" in home["body"]
    assert "Правила **важно**" in home["body"]
    assert "- [x] готово" in home["body"]
    assert "| --- |" in home["body"]
    assert "> цитата оператора" in home["body"]
    setup = articles["Настройка"]
    assert setup["folder_id"] == folders["Главная"]["folder_id"]
    assert setup["lock"] is None
    assert setup["is_active"] is True
    assert len(home["attachments"]) == 1
    attachment = home["attachments"][0]
    assert attachment["file_name"] == "pic.png"
    downloaded = client.get(
        f"/api/v1/admin/kb/attachments/{attachment['attachment_id']}/file", headers=ANNA,
    )
    assert downloaded.status_code == 200
    assert downloaded.content == b"png-bytes"
    assert f"attachment:{attachment['attachment_id']}" in home["body"]

    events = (await scalars(
        session_factory, select(OutboxEvent.event_type).where(
            OutboxEvent.event_type.like("kb.%")
        ),
    ))
    assert "kb.folder.changed" in events
    assert events.count("kb.article.updated") == 3
    audits = (await scalars(
        session_factory, select(admin.AuditLog.action).where(
            admin.AuditLog.action.in_(["kb.imported", "kb.created"])
        ),
    ))
    assert audits.count("kb.created") == 3
    assert audits.count("kb.imported") == 1


def test_duplicate_titles_get_numbered_suffix(
    client: TestClient, storage_dir,
) -> None:
    page = "<html><head><title>Дубль</title></head><body><p>текст {index}</p></body></html>"
    payload = make_zip({
        "first.html": page.format(index=1).encode(),
        "second.html": page.format(index=2).encode(),
    })
    response = post_import(client, payload, dry_run="false")
    assert response.status_code == 200
    titles = {
        article["title"]
        for article in client.get("/api/v1/admin/kb", headers=ANNA).json()["articles"]
    }
    assert titles == {"Дубль", "Дубль (2)"}


def test_single_html_import_uses_title_tag(
    client: TestClient, storage_dir,
) -> None:
    page = (
        "<html><head><title>Инструкция : Space Name</title></head>"
        "<body><div class='wiki-content'><p>Текст инструкции</p></div></body></html>"
    )
    response = post_import(client, page.encode(), filename="instruction.html", dry_run="false")
    assert response.status_code == 200
    result = response.json()
    assert result["created"] == 1
    assert result["folder_id"] is None
    articles = client.get("/api/v1/admin/kb", headers=ANNA).json()["articles"]
    assert [article["title"] for article in articles] == ["Инструкция"]
    assert articles[0]["body"] == "Текст инструкции"


@pytest.mark.anyio
async def test_oversize_attachment_skipped_with_warning(
    client: TestClient, storage_dir: Path, monkeypatch: pytest.MonkeyPatch, session_factory,
) -> None:
    monkeypatch.setattr(
        admin, "get_settings",
        lambda: Settings(_env_file=None, MAX_KB_ATTACHMENT_MB=1),
    )
    page = (
        "<html><head><title>С вложением</title></head><body>"
        "<div class='wiki-content'><p>Текст</p>"
        "<img src='attachments/1/huge.bin'></div></body></html>"
    )
    payload = make_zip({
        "page.html": page.encode(),
        "attachments/1/huge.bin": b"x" * (1024 * 1024 + 1),
    })
    response = post_import(client, payload, dry_run="false")
    assert response.status_code == 200
    result = response.json()
    assert result["created"] == 1
    assert any("пропущено" in warning for warning in result["warnings"])
    body = client.get("/api/v1/admin/kb", headers=ANNA).json()["articles"][0]
    assert body["attachments"] == []
    assert "huge.bin" in body["body"]
    assert "attachment:" not in body["body"]
    assert (await scalar(session_factory, select(func.count()).select_from(KbAttachment))) == 0


TILDA_HTML = """<html><head>
<style class="darkreader darkreader--sync">.darkreader { color: #111; }</style>
<title>Инструкция : Space</title>
</head><body class="t-body">
<div id="allrecords" class="t-records" data-tilda-page-id="1">
<div class="tn-atom" field="tn_text_1">1. Запустите приложение <strong>Твой магнит</strong></div>
<div class="tn-atom"><img src="./Page_files/shot.png" alt="скрин"></div>
<div class="webchat"><p>Чат поддержки</p></div>
<div class="t-tildalabel">Made on Tilda</div>
<script>window.darkreader = { css: '{color:red}' };</script>
</div></body></html>"""


def test_tilda_saved_page_uses_full_image_and_keeps_step_numbers() -> None:
    html = """<html><body class="t-body"><div class="t-records">
    <div class="tn-atom">1. Первый шаг</div>
    <div class="tn-atom">2. Второй шаг</div>
    <div class="tn-atom"><img data-original="images/full.png"
    src="./Page_files/full__resize__20x.png"></div>
    </div></body></html>"""
    plan = kb_import.KbImportSource(kb_import.pack_import_bundle([
        ("Page.html", html.encode()),
        ("Page_files/full.png", b"full"),
        ("Page_files/full__resize__20x.png", b"tiny"),
    ]), "saved.zip").build_plan()
    body = plan.pages[0].body
    assert "1. Первый шаг\n2. Второй шаг" in body
    assert plan.pages[0].attachments[0].file_name == "full.png"


def test_docx_text_and_embedded_image() -> None:
    document = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <w:body><w:p><w:r><w:t>Шаг из DOCX</w:t></w:r>
      <w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p></w:body>
    </w:document>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Target="media/shot.png"/>
    </Relationships>"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("word/document.xml", document)
        archive.writestr("word/_rels/document.xml.rels", rels)
        archive.writestr("word/media/shot.png", b"png")
    source = kb_import.KbImportSource(buffer.getvalue(), "guide.docx")
    plan = source.build_plan()
    assert "Шаг из DOCX" in plan.pages[0].body
    assert plan.pages[0].attachments[0].file_name == "shot.png"
    assert source.read_attachment(plan.pages[0].attachments[0].source_path, 100) == b"png"


def test_tilda_page_strips_chrome_and_keeps_step() -> None:
    plan = kb_import.KbImportSource(TILDA_HTML.encode(), "Page.html").build_plan()
    body = plan.pages[0].body
    assert "1. Запустите приложение **Твой магнит**" in body
    assert "darkreader" not in body.lower()
    assert "{" not in body and "}" not in body
    assert "Чат поддержки" not in body
    assert "Made on Tilda" not in body
    assert any("shot.png" in warning for warning in plan.pages[0].warnings)


def _tilda_bundle() -> dict[str, bytes]:
    return {
        "Page.html": TILDA_HTML.encode(),
        "Page_files/shot.png": b"\x89PNG-shot",
        "Page_files/widget.js": b"alert(1)",
    }


def test_tilda_zip_and_folder_upload_attach_png(
    client: TestClient, storage_dir: Path,
) -> None:
    zipped = post_import(client, make_zip(_tilda_bundle()), filename="page.zip", dry_run="false")
    assert zipped.status_code == 200, zipped.text
    article = client.get("/api/v1/admin/kb", headers=ANNA).json()["articles"][0]
    assert "1. Запустите приложение **Твой магнит**" in article["body"]
    assert "darkreader" not in article["body"].lower()
    assert "{" not in article["body"]
    assert article["attachments"][0]["file_name"] == "shot.png"
    assert "![shot.png](" in article["body"]
    assert f"attachment:{article['attachments'][0]['attachment_id']}" in article["body"]
    downloaded = client.get(
        f"/api/v1/admin/kb/attachments/{article['attachments'][0]['attachment_id']}/file",
        headers=ANNA,
    )
    assert downloaded.content == b"\x89PNG-shot"

    folder = client.post(
        "/api/v1/admin/kb/import",
        headers=ANNA,
        files=[
            ("assets", ("Page.html", TILDA_HTML.encode(), "text/html")),
            ("assets", ("shot.png", b"\x89PNG-multi", "image/png")),
            ("dry_run", (None, "false")),
            ("paths", (None, "Page.html")),
            ("paths", (None, "Page_files/shot.png")),
        ],
    )
    assert folder.status_code == 200, folder.text
    articles = {
        item["title"]: item
        for item in client.get("/api/v1/admin/kb", headers=ANNA).json()["articles"]
    }
    second = articles["Инструкция (2)"]
    assert second["attachments"][0]["file_name"] == "shot.png"
    assert "![shot.png](" in second["body"]
    second_file = client.get(
        f"/api/v1/admin/kb/attachments/{second['attachments'][0]['attachment_id']}/file",
        headers=ANNA,
    )
    assert second_file.content == b"\x89PNG-multi"


def test_empty_page_body_is_skipped(client: TestClient, storage_dir: Path) -> None:
    empty = (
        "<html><head><title>Пустая</title></head><body>"
        "<div id='main-content'><script>x</script></div></body></html>"
    )
    full = (
        "<html><head><title>Полная</title></head>"
        "<body><p>контент</p></body></html>"
    )
    payload = make_zip({
        "empty.html": empty.encode(),
        "full.html": full.encode(),
    })
    response = post_import(client, payload, dry_run="false")
    assert response.status_code == 200
    result = response.json()
    assert result["created"] == 1
    assert result["skipped"] == 1
    assert any("Пустая" in warning for warning in result["warnings"])
