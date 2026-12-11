"""Confluence/HTML import into the knowledge base (owner request, 2026-12-02).

Every exported page becomes an independent KB article in the KB's Markdown
dialect. A .zip is a Confluence "Export to HTML" space export (index.html +
pages + attachments/<pageId>/<files> + images/) or a plain bundle of .html
files; a single .html/.htm upload is one page. Internal links between the
imported pages become [[Wiki Title]] links, the page hierarchy (nested <ul>
in index.html) becomes KB folders, referenced files become KB attachments.
"""

import mimetypes
import posixpath
import re
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Iterator
from dataclasses import dataclass, field
from html.parser import HTMLParser
from io import BytesIO
from urllib.parse import unquote, urlparse

from app.errors import ApiError

KB_IMPORT_MAX_ZIP_BYTES = 200 * 1024 * 1024
KB_IMPORT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024
KB_IMPORT_MAX_PAGES = 500
KB_IMPORT_MAX_PAGE_BYTES = 32 * 1024 * 1024

_TITLE_SUFFIX = re.compile(r"\s*:\s*\S[^:]*$")
_PAGE_FILE_SUFFIX = re.compile(r"[_\s]\d{6,}$")
_STRUCTURE_PREFIX = re.compile(r"^(#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)")
_TOKEN_PATTERN = "@@KBATTACH:"
_VOID_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
    "meta", "param", "source", "track", "wbr",
})
_SKIP_TAGS = frozenset({
    "button", "form", "head", "iframe", "link", "meta", "noscript", "object",
    "script", "select", "style", "svg", "template", "textarea", "title",
})
_CONTAINER_TAGS = frozenset({
    "article", "center", "div", "font", "main", "section",
    "ac:structured-macro", "ac:rich-text-body", "ac:plain-text-body",
})
_INLINE_TAGS = frozenset({
    "a", "abbr", "b", "big", "br", "cite", "code", "del", "dfn", "em", "i",
    "img", "ins", "kbd", "mark", "q", "s", "samp", "small", "strike",
    "strong", "sub", "sup", "tt", "u", "var",
})
_ATTACHMENT_DIRS = ("attachments/", "images/")
_REJECTED_ASSET_EXTENSIONS = frozenset({
    ".js", ".mjs", ".css", ".html", ".htm", ".map", ".woff", ".woff2",
    ".ttf", ".eot", ".otf", ".ico",
})
_CHROME_CLASSES = frozenset({
    "t-tildalabel", "t190", "t-popup", "t-menusub", "t-menu",
})
_CHROME_CLASS_PREFIXES = ("darkreader", "t-tildalabel", "webchat")


class _Node:
    __slots__ = ("tag", "attrs", "children")

    def __init__(self, tag: str, attrs: dict[str, str] | None = None) -> None:
        self.tag = tag
        self.attrs = attrs or {}
        self.children: list[str | _Node] = []


class _TreeBuilder(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _Node("#document")
        self.stack = [self.root]

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        node = _Node(tag, {key: value or "" for key, value in attrs})
        self.stack[-1].children.append(node)
        if tag not in _VOID_TAGS:
            self.stack.append(node)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.stack[-1].children.append(_Node(tag, {key: value or "" for key, value in attrs}))

    def handle_endtag(self, tag: str) -> None:
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                return

    def handle_data(self, data: str) -> None:
        self.stack[-1].children.append(data)


def _parse(html: str) -> _Node:
    builder = _TreeBuilder()
    builder.feed(html)
    builder.close()
    return builder.root


def _walk(node: _Node) -> Iterator[_Node]:
    stack = [node]
    while stack:
        current = stack.pop()
        yield current
        stack.extend(
            child for child in reversed(current.children) if isinstance(child, _Node)
        )


def _clean_text(value: str) -> str:
    return " ".join(value.split())


def _text(node: _Node) -> str:
    parts: list[str] = []

    def collect(current: _Node) -> None:
        for child in current.children:
            if isinstance(child, str):
                parts.append(child)
            elif child.tag == "br":
                parts.append(" ")
            else:
                collect(child)

    collect(node)
    return _clean_text("".join(parts))


def _raw_text(node: _Node) -> str:
    parts: list[str] = []

    def collect(current: _Node) -> None:
        for child in current.children:
            if isinstance(child, str):
                parts.append(child)
            elif child.tag == "br":
                parts.append("\n")
            else:
                collect(child)

    collect(node)
    return "".join(parts)


def _classes(node: _Node) -> set[str]:
    return set(node.attrs.get("class", "").split())


def _extract_title(document: _Node) -> str | None:
    for node in _walk(document):
        if node.attrs.get("id") == "title-text":
            title = _text(node)
            if title:
                return title
    for node in _walk(document):
        if node.tag == "title":
            title = _raw_text(node).strip()
            if title:
                return _TITLE_SUFFIX.sub("", title).strip() or title
    return None


def _content_root(document: _Node) -> _Node:
    for node in _walk(document):
        if node.attrs.get("id") == "main-content" or "wiki-content" in _classes(node):
            return node
    for node in _walk(document):
        if node.tag == "body":
            return node
    return document


def _is_tilda(document: _Node) -> bool:
    for node in _walk(document):
        classes = _classes(node)
        if "t-records" in classes or "tn-atom" in classes or node.attrs.get("data-tilda-page-id"):
            return True
    return False


def _hidden(node: _Node) -> bool:
    if node.attrs.get("hidden") is not None or node.attrs.get("aria-hidden") == "true":
        return True
    style = node.attrs.get("style", "").lower().replace(" ", "")
    return "display:none" in style or "visibility:hidden" in style


def _chrome(node: _Node) -> bool:
    if node.tag in {"html", "body", "#document"}:
        return False
    classes = {item.lower() for item in _classes(node)}
    if classes & {item.lower() for item in _CHROME_CLASSES}:
        return True
    element_id = node.attrs.get("id", "").lower()
    if "webchat" in element_id or "darkreader" in element_id:
        return True
    return any(
        item == prefix or item.startswith(f"{prefix}-") or item.startswith(f"{prefix}_")
        or item.startswith(f"{prefix}--")
        for item in classes
        for prefix in _CHROME_CLASS_PREFIXES
    )


@dataclass
class ImportedAttachment:
    source_path: str
    file_name: str
    is_image: bool = False


@dataclass
class ImportedPage:
    source_path: str
    title: str
    folder_path: list[str]
    body: str
    attachments: list[ImportedAttachment]
    warnings: list[str]


@dataclass
class ImportPlan:
    pages: list[ImportedPage]
    warnings: list[str]


@dataclass
class _PageContext:
    page_dir: str
    entries: dict[str, "zipfile.ZipInfo"]
    page_paths: set[str]
    page_titles: dict[str, str]
    attachments: list[ImportedAttachment] = field(default_factory=list)
    attachment_index: dict[str, int] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    entry_keys: dict[str, str] | None = None


def _safe_block(text: str) -> str:
    return "\\" + text if _STRUCTURE_PREFIX.match(text) else text


def attachment_token(index: int) -> str:
    return f"{_TOKEN_PATTERN}{index}@@"


def replace_attachment_tokens(
    body: str, replacements: dict[int, str]
) -> tuple[str, set[int]]:
    used: set[int] = set()

    def substitute(match: re.Match[str]) -> str:
        index = int(match.group(1))
        used.add(index)
        return replacements.get(index, "")

    replaced = re.sub(r"@@KBATTACH:(\d+)@@", substitute, body)
    return replaced, used


def unique_import_title(title: str, used: set[str]) -> str:
    base = _clean_text(title)[:200] or "Без названия"
    candidate = base
    count = 1
    while candidate.lower() in used:
        count += 1
        suffix = f" ({count})"
        candidate = base[: 200 - len(suffix)] + suffix
    used.add(candidate.lower())
    return candidate


def _normalize_ref(ref: str) -> str:
    raw = ref.strip()
    if not raw or raw.lower().startswith(("data:", "javascript:", "mailto:")):
        return raw
    parsed = urlparse(raw)
    if parsed.scheme in {"http", "https"}:
        return raw
    clean = unquote(parsed.path or raw)
    return clean.replace("\\", "/")


def _ref_key(ref: str) -> str:
    clean = _normalize_ref(ref).lstrip("./")
    while clean.startswith("./"):
        clean = clean[2:]
    return posixpath.normpath(clean).lower()


def _entry_keys(path: str) -> set[str]:
    normalized = path.replace("\\", "/").lstrip("./")
    keys = {_ref_key(normalized), posixpath.basename(normalized).lower()}
    parts = [part for part in normalized.split("/") if part not in {"", "."}]
    if len(parts) >= 2:
        keys.add("/".join(parts[-2:]).lower())
    return {key for key in keys if key and key != "."}


def _resolve_entry(ctx: _PageContext, ref: str) -> str | None:
    raw = ref.strip()
    if not raw or raw.lower().startswith(("data:", "javascript:", "mailto:", "http://", "https://")):
        return None
    clean = _normalize_ref(raw)
    if not clean or clean.endswith("/"):
        return None
    lookup = ctx.entry_keys
    if lookup is None:
        lookup = {}
        for path in ctx.entries:
            for key in _entry_keys(path):
                lookup.setdefault(key, path)
        ctx.entry_keys = lookup
    for candidate in (
        posixpath.normpath(posixpath.join(ctx.page_dir, clean)).lower(),
        _ref_key(clean),
        posixpath.basename(clean).lower(),
    ):
        found = lookup.get(candidate)
        if found is not None:
            return found
    return None


def _asset_allowed(file_name: str) -> bool:
    suffix = posixpath.splitext(file_name)[1].lower()
    return suffix not in _REJECTED_ASSET_EXTENSIONS


def _image_marker(file_name: str, token: str) -> str:
    return f"![{file_name}]({token})"


def _missing_attachment(ctx: _PageContext, ref: str) -> None:
    raw = ref.strip()
    if raw.lower().startswith(("http://", "https://")):
        message = "Удалённые изображения не загружаются и пропущены."
        if message not in ctx.warnings:
            ctx.warnings.append(message)
        return
    if raw.lower().startswith("data:"):
        message = (
            "Встроенные изображения (data:URI) не переносятся: "
            "сохраните их в файл и приложите к заметке вручную."
        )
        if message not in ctx.warnings:
            ctx.warnings.append(message)
        return
    label = _clean_text(posixpath.basename(_normalize_ref(raw)) or raw) or "файл"
    message = f"Вложение «{label}» не найдено и пропущено."
    if message not in ctx.warnings:
        ctx.warnings.append(message)


def _register_attachment(
    ctx: _PageContext, ref: str, is_image: bool, *, warn: bool = True,
) -> str:
    path = _resolve_entry(ctx, ref)
    if path is None:
        if warn:
            _missing_attachment(ctx, ref)
        return ""
    file_name = posixpath.basename(path)
    if not _asset_allowed(file_name):
        message = f"Вложение «{file_name}» пропущено: тип файла не поддерживается."
        if message not in ctx.warnings:
            ctx.warnings.append(message)
        return ""
    index = ctx.attachment_index.get(path)
    if index is None:
        index = len(ctx.attachments)
        ctx.attachment_index[path] = index
        ctx.attachments.append(
            ImportedAttachment(
                source_path=path, file_name=posixpath.basename(path), is_image=is_image,
            )
        )
    return attachment_token(index)


def _attach_known(
    ctx: _PageContext, source_path: str, file_name: str, is_image: bool,
) -> str:
    index = ctx.attachment_index.get(source_path)
    if index is None:
        index = len(ctx.attachments)
        ctx.attachment_index[source_path] = index
        ctx.attachments.append(ImportedAttachment(
            source_path=source_path, file_name=file_name, is_image=is_image,
        ))
    return attachment_token(index)


def _lazy_image_ref(ref: str) -> bool:
    name = ref.lower()
    return "resize" in name or "__20x__" in name or "placeholder" in name


def _image_candidates(node: _Node) -> list[str]:
    src = (node.attrs.get("src") or "").strip()
    original = (node.attrs.get("data-original") or node.attrs.get("data-image-src") or "").strip()
    srcset = node.attrs.get("srcset") or node.attrs.get("data-srcset") or ""
    first = srcset.split(",")[0].strip().split(" ")[0] if srcset else ""
    ordered = [original, src, first] if src and _lazy_image_ref(src) else [src, original, first]
    seen: set[str] = set()
    result: list[str] = []
    for ref in ordered:
        if not ref or ref.lower().startswith("data:") or ref in seen:
            continue
        seen.add(ref)
        result.append(ref)
    return result


def _keep_spaces(value: str) -> str:
    return re.sub(r"\s+", " ", value)


def _inline(node: _Node, ctx: _PageContext) -> str:
    parts: list[str] = []
    for child in node.children:
        if isinstance(child, str):
            parts.append(_keep_spaces(child))
        else:
            parts.append(_inline_node(child, ctx))
    return "".join(parts)


def _inline_node(node: _Node, ctx: _PageContext) -> str:
    tag = node.tag
    if tag in _SKIP_TAGS or _hidden(node) or _chrome(node):
        return ""
    if tag == "br":
        return "\n"
    if tag == "img":
        refs = _image_candidates(node)
        token = ""
        used = ""
        for ref in refs:
            token = _register_attachment(ctx, ref, is_image=True, warn=False)
            if token:
                used = ref
                break
        if not token:
            if refs:
                _missing_attachment(ctx, refs[0])
            return ""
        if _lazy_image_ref(used):
            message = (
                "Часть снимков сохранена браузером как уменьшенная копия. "
                "Прокрутите страницу до конца, дождитесь загрузки картинок и сохраните её ещё раз."
            )
            if message not in ctx.warnings:
                ctx.warnings.append(message)
        name = posixpath.basename(_resolve_entry(ctx, used) or used)
        return _image_marker(name, token)
    inner = _inline(node, ctx)
    if tag in {"b", "strong"}:
        return f"**{inner.strip()}**" if inner.strip() else ""
    if tag in {"i", "em", "cite", "dfn", "var"}:
        return f"*{inner.strip()}*" if inner.strip() else ""
    if tag in {"del", "s", "strike"}:
        return f"~~{inner.strip()}~~" if inner.strip() else ""
    if tag in {"code", "kbd", "samp", "tt"}:
        value = _clean_text(inner)
        return f"`{value}`" if value else ""
    if tag == "a":
        return _render_link(node, ctx, inner)
    return inner


def _render_link(node: _Node, ctx: _PageContext, text: str) -> str:
    href = (node.attrs.get("href") or "").strip()
    label = _clean_text(text) or _clean_text(href)
    if not href or href.startswith("#"):
        return label
    parsed = urlparse(href)
    if parsed.scheme in {"http", "https", "mailto"}:
        return f"[{label}]({href})" if label else href
    target = posixpath.normpath(posixpath.join(ctx.page_dir, _normalize_ref(href)))
    if target in ctx.page_paths:
        return f"[[{ctx.page_titles[target]}]]"
    token = _register_attachment(ctx, href, is_image=False)
    if token:
        name = posixpath.basename(_resolve_entry(ctx, href) or href)
        return f"[{label or name}]({token})"
    return label


def _task_marker(item: _Node) -> str:
    queue = list(item.children)
    while queue:
        current = queue.pop(0)
        if isinstance(current, str):
            continue
        if current.tag in {"ul", "ol"}:
            continue
        if current.tag == "input" and current.attrs.get("type") == "checkbox":
            return "[x] " if "checked" in current.attrs else "[ ] "
        queue.extend(current.children)
    return ""


def _render_list(node: _Node, blocks: list[str], ctx: _PageContext, depth: int) -> None:
    ordered = node.tag == "ol"
    number = 0
    for child in node.children:
        if not (isinstance(child, _Node) and child.tag == "li"):
            continue
        number += 1
        parts: list[str] = []
        nested: list[_Node] = []
        for sub in child.children:
            if isinstance(sub, str):
                parts.append(_keep_spaces(sub))
            elif sub.tag in {"ul", "ol"}:
                nested.append(sub)
            else:
                parts.append(_inline_node(sub, ctx))
        marker = f"{number}. " if ordered else "- "
        text = _safe_block(_clean_text("".join(parts)))
        blocks.append(("  " * depth + marker + _task_marker(child) + text).rstrip())
        for item in nested:
            _render_list(item, blocks, ctx, depth + 1)


def _render_table(node: _Node, blocks: list[str], ctx: _PageContext) -> None:
    rows: list[list[str]] = []
    for current in _walk(node):
        if current.tag != "tr":
            continue
        cells = [
            _inline(cell, ctx).replace("|", "\\|").replace("\n", " ").strip()
            for cell in current.children
            if isinstance(cell, _Node) and cell.tag in {"td", "th"}
        ]
        if any(cells):
            rows.append(cells)
    if not rows:
        return
    width = max(len(row) for row in rows)
    rows = [row + [""] * (width - len(row)) for row in rows]
    blocks.append("| " + " | ".join(rows[0]) + " |")
    blocks.append("|" + "|".join(" --- " for _ in rows[0]) + "|")
    for row in rows[1:]:
        blocks.append("| " + " | ".join(row) + " |")


def _render_block(node: _Node, blocks: list[str], ctx: _PageContext) -> None:
    tag = node.tag
    if tag in _SKIP_TAGS or _hidden(node) or _chrome(node):
        return
    if tag in _INLINE_TAGS:
        text = _inline_node(node, ctx).strip()
        if text:
            blocks.append(_safe_block(text))
        return
    if tag in {"h1", "h2", "h3", "h4", "h5", "h6"}:
        text = _inline(node, ctx).strip()
        if text:
            blocks.append("#" * int(tag[1]) + " " + _clean_text(text))
        return
    if tag == "p":
        text = _safe_block(_inline(node, ctx).strip())
        if text:
            blocks.append(text)
        return
    if tag in {"ul", "ol"}:
        _render_list(node, blocks, ctx, 0)
        return
    if tag == "pre":
        code = _raw_text(node).strip("\n")
        if code.strip():
            fence = "~~~" if "```" in code else "```"
            blocks.append(f"{fence}\n{code}\n{fence}")
        return
    if tag == "blockquote":
        inner: list[str] = []
        for child in node.children:
            if isinstance(child, str):
                if _clean_text(child):
                    inner.append(_clean_text(child))
            else:
                _render_block(child, inner, ctx)
        for block in inner:
            blocks.extend(("> " + line).rstrip() for line in block.split("\n"))
        return
    if tag == "table":
        _render_table(node, blocks, ctx)
        return
    if tag == "hr":
        blocks.append("---")
        return
    for child in node.children:
        if isinstance(child, str):
            if _clean_text(child):
                blocks.append(_safe_block(_clean_text(child)))
        elif child.tag in _INLINE_TAGS:
            text = _inline_node(child, ctx).strip()
            if text:
                blocks.append(_safe_block(text))
        else:
            _render_block(child, blocks, ctx)


def _convert(root: _Node, ctx: _PageContext) -> str:
    blocks: list[str] = []
    for child in root.children:
        if isinstance(child, str):
            if _clean_text(child):
                blocks.append(_safe_block(_clean_text(child)))
        else:
            _render_block(child, blocks, ctx)
    body = "\n\n".join(block for block in blocks if block.strip())
    return re.sub(r"\n{3,}", "\n\n", body).strip()


def _render_tilda(document: _Node, ctx: _PageContext) -> str:
    blocks: list[str] = []
    for node in document.children:
        if isinstance(node, _Node):
            _collect_atoms(node, blocks, ctx, hidden=False)
    merged: list[str] = []
    numbered = re.compile(r"^\d+\.\s")
    for block in blocks:
        if (
            merged
            and numbered.match(block)
            and numbered.match(merged[-1].split("\n")[-1])
        ):
            merged[-1] = f"{merged[-1]}\n{block}"
        else:
            merged.append(block)
    body = "\n\n".join(block for block in merged if block.strip())
    return re.sub(r"\n{3,}", "\n\n", body).strip()


def _collect_atoms(node: _Node, blocks: list[str], ctx: _PageContext, hidden: bool) -> None:
    if node.tag in _SKIP_TAGS or _chrome(node):
        return
    hidden = hidden or _hidden(node)
    if "tn-atom" in _classes(node):
        if hidden:
            return
        text = _clean_text(_inline(node, ctx).replace("\n", " "))
        if text:
            blocks.append(text)
        return
    for child in node.children:
        if isinstance(child, _Node):
            _collect_atoms(child, blocks, ctx, hidden)


def _page_body(document: _Node, ctx: _PageContext) -> str:
    if _is_tilda(document):
        return _render_tilda(document, ctx)
    return _convert(_content_root(document), ctx)


def _title_from_path(path: str) -> str:
    stem = posixpath.basename(path)
    stem = stem.rsplit(".", 1)[0] if "." in stem else stem
    stem = unquote(stem)
    return _PAGE_FILE_SUFFIX.sub("", stem).strip() or "Без названия"


def _normalize_entry(name: str) -> str:
    return posixpath.normpath(name.replace("\\", "/"))


def _check_entry_name(name: str) -> None:
    normalized = _normalize_entry(name)
    if not normalized or normalized.startswith("/") or normalized.startswith(".."):
        raise ApiError("IMPORT_UNSAFE", "Архив содержит небезопасные пути файлов", status_code=422)
    segments = normalized.split("/")
    if any(segment == ".." or (":" in segment and segment.index(":") == 1) for segment in segments):
        raise ApiError("IMPORT_UNSAFE", "Архив содержит небезопасные пути файлов", status_code=422)


class KbImportSource:
    """Parsed import source: builds the plan and later serves attachment bytes."""

    def __init__(self, data: bytes, filename: str) -> None:
        self._data = data
        self._filename = filename
        self._is_zip = filename.lower().endswith(".zip")
        self._archive: zipfile.ZipFile | None = None
        self._entries: dict[str, zipfile.ZipInfo] = {}
        self._blobs: dict[str, bytes] = {}
        self._consumed = 0

    def build_plan(self) -> ImportPlan:
        name = self._filename.lower()
        if name.endswith(".pdf") or self._data.startswith(b"%PDF"):
            return self._plan_pdf()
        if name.endswith(".docx"):
            return self._plan_docx()
        if self._is_zip:
            return self._plan_from_zip()
        return self._plan_single()

    def read_attachment(self, source_path: str, max_bytes: int) -> bytes:
        blob = self._blobs.get(source_path)
        if blob is not None:
            return blob if len(blob) <= max_bytes else b""
        if self._archive is None:
            return b""
        info = self._entries.get(source_path)
        if info is None or info.file_size > max_bytes:
            return b""
        limit = min(max_bytes, KB_IMPORT_MAX_TOTAL_BYTES - self._consumed)
        if limit <= 0:
            raise ApiError(
                "IMPORT_TOO_LARGE",
                "Суммарный объём распакованных данных превышает 1 ГБ",
                status_code=413,
            )
        with self._archive.open(info) as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ApiError(
                "IMPORT_TOO_LARGE",
                "Суммарный объём распакованных данных превышает 1 ГБ",
                status_code=413,
            )
        if not data:
            return b""
        self._consumed += len(data)
        return data

    def _read_entry(self, info: zipfile.ZipInfo, cap: int) -> bytes:
        limit = min(cap, KB_IMPORT_MAX_TOTAL_BYTES - self._consumed)
        if limit <= 0:
            raise ApiError(
                "IMPORT_TOO_LARGE",
                "Суммарный объём распакованных данных превышает 1 ГБ",
                status_code=413,
            )
        assert self._archive is not None
        with self._archive.open(info) as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ApiError(
                "IMPORT_TOO_LARGE",
                "Суммарный объём распакованных данных превышает 1 ГБ",
                status_code=413,
            )
        self._consumed += len(data)
        return data

    def _plan_single(self) -> ImportPlan:
        document = _parse(self._data.decode("utf-8", "replace"))
        title = _extract_title(document) or _title_from_path(self._filename)
        ctx = _PageContext(
            page_dir="", entries={}, page_paths=set(), page_titles={title: self._filename},
        )
        body = _page_body(document, ctx)
        page = ImportedPage(
            source_path=self._filename, title=title, folder_path=[],
            body=body, attachments=ctx.attachments, warnings=ctx.warnings,
        )
        return ImportPlan(pages=[page], warnings=list(ctx.warnings))

    def _plan_from_zip(self) -> ImportPlan:
        try:
            archive = zipfile.ZipFile(BytesIO(self._data))
        except zipfile.BadZipFile as exc:
            raise ApiError(
                "IMPORT_ARCHIVE_INVALID",
                "Не удалось прочитать ZIP-архив. Убедитесь, что файл не повреждён.",
                status_code=422,
            ) from exc
        self._archive = archive
        infos: dict[str, zipfile.ZipInfo] = {}
        for info in archive.infolist():
            if info.is_dir():
                continue
            _check_entry_name(info.filename)
            infos.setdefault(_normalize_entry(info.filename), info)
        self._entries = infos
        total = sum(info.file_size for info in infos.values())
        if total > KB_IMPORT_MAX_TOTAL_BYTES:
            raise ApiError(
                "IMPORT_TOO_LARGE",
                "Суммарный объём распакованных данных превышает 1 ГБ",
                status_code=413,
            )
        page_paths = sorted(
            path
            for path in infos
            if path.lower().endswith((".html", ".htm"))
            and not path.lower().startswith(_ATTACHMENT_DIRS)
            and not _saved_asset_page(path)
            and posixpath.basename(path).lower() != "index.html"
        )
        if len(page_paths) > KB_IMPORT_MAX_PAGES:
            raise ApiError(
                "IMPORT_TOO_MANY_PAGES",
                f"В архиве больше {KB_IMPORT_MAX_PAGES} страниц — "
                "импортируйте пространство частями.",
                status_code=422,
                details={"limit": KB_IMPORT_MAX_PAGES},
            )
        attachment_entries = {
            path: info for path, info in infos.items()
            if not path.lower().endswith((".html", ".htm"))
        }
        pages: dict[str, _Node] = {}
        titles: dict[str, str] = {}
        for path in page_paths:
            document = _parse(
                self._read_entry(infos[path], KB_IMPORT_MAX_PAGE_BYTES).decode("utf-8", "replace")
            )
            pages[path] = document
            titles[path] = _extract_title(document) or _title_from_path(path)
        parents, order = self._hierarchy(infos, page_paths)
        warnings: list[str] = []
        result: list[ImportedPage] = []
        ordered_paths = [path for path in order if path in pages]
        ordered_paths += [path for path in page_paths if path not in set(ordered_paths)]
        for path in ordered_paths:
            ctx = _PageContext(
                page_dir=posixpath.dirname(path),
                entries=attachment_entries,
                page_paths=set(page_paths),
                page_titles=titles,
            )
            body = _page_body(pages[path], ctx)
            folder_path: list[str] = []
            visited: set[str] = set()
            parent = parents.get(path)
            while parent is not None and parent not in visited:
                visited.add(parent)
                folder_path.insert(0, titles[parent])
                parent = parents.get(parent)
            result.append(ImportedPage(
                source_path=path, title=titles[path], folder_path=folder_path,
                body=body, attachments=ctx.attachments, warnings=ctx.warnings,
            ))
            warnings.extend(ctx.warnings)
        return ImportPlan(pages=result, warnings=warnings)

    def _plan_docx(self) -> ImportPlan:
        try:
            archive = zipfile.ZipFile(BytesIO(self._data))
        except zipfile.BadZipFile as exc:
            raise ApiError(
                "IMPORT_ARCHIVE_INVALID",
                "Не удалось прочитать DOCX. Убедитесь, что файл не повреждён.",
                status_code=422,
            ) from exc
        names = set(archive.namelist())
        if "word/document.xml" not in names:
            raise ApiError(
                "IMPORT_UNSUPPORTED", "В DOCX нет текста документа", status_code=422,
            )
        self._archive = archive
        document = ET.fromstring(archive.read("word/document.xml"))
        relations: dict[str, str] = {}
        rels_name = "word/_rels/document.xml.rels"
        if rels_name in names:
            rels = ET.fromstring(archive.read(rels_name))
            for rel in rels:
                target = rel.attrib.get("Target", "")
                rel_id = rel.attrib.get("Id", "")
                if target and rel_id:
                    relations[rel_id] = posixpath.normpath(posixpath.join("word", target))
        ctx = _PageContext(page_dir="", entries={}, page_paths=set(), page_titles={})
        blocks: list[str] = []
        ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
              "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
              "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
        for paragraph in document.findall(".//w:p", ns):
            chunks: list[str] = []
            for node in paragraph.iter():
                if node.tag == f"{{{ns['w']}}}t" and node.text:
                    chunks.append(node.text)
                elif node.tag == f"{{{ns['a']}}}blip":
                    rel_id = node.attrib.get(f"{{{ns['r']}}}embed", "")
                    media = relations.get(rel_id, "")
                    if media in names and _asset_allowed(posixpath.basename(media)):
                        self._blobs[media] = archive.read(media)
                        token = _attach_known(
                            ctx, media, posixpath.basename(media), True,
                        )
                        chunks.append(" " + _image_marker(posixpath.basename(media), token))
            text = _clean_text(" ".join(chunks))
            if text:
                blocks.append(text)
        title = _title_from_path(self._filename)
        body = "\n\n".join(blocks).strip()
        if not body:
            raise ApiError("EMPTY_FILE", "В DOCX не найден текст", status_code=422)
        return ImportPlan(pages=[ImportedPage(
            source_path=self._filename, title=title, folder_path=[],
            body=body, attachments=ctx.attachments, warnings=ctx.warnings,
        )], warnings=list(ctx.warnings))

    def _plan_pdf(self) -> ImportPlan:
        try:
            from pypdf import PdfReader
        except ImportError as exc:
            raise ApiError(
                "IMPORT_UNSUPPORTED",
                "Импорт PDF на сервере ещё не включён. Нужен пакет pypdf.",
                status_code=422,
            ) from exc
        reader = PdfReader(BytesIO(self._data))
        ctx = _PageContext(page_dir="", entries={}, page_paths=set(), page_titles={})
        pages: list[str] = []
        for page_index, page in enumerate(reader.pages, start=1):
            text = _clean_text(page.extract_text() or "")
            images = getattr(page, "images", []) or []
            markers: list[str] = []
            for image_index, image in enumerate(images, start=1):
                name = getattr(image, "name", "") or f"page-{page_index}-{image_index}.png"
                payload = getattr(image, "data", b"")
                if not payload or not _asset_allowed(name):
                    continue
                key = f"pdf-image/{page_index}/{image_index}/{posixpath.basename(name)}"
                self._blobs[key] = payload
                markers.append(_image_marker(
                    posixpath.basename(name),
                    _attach_known(ctx, key, posixpath.basename(name), True),
                ))
            block = "\n\n".join(part for part in [text, *markers] if part)
            if block:
                pages.append(block)
        body = "\n\n".join(pages).strip()
        if not body:
            raise ApiError("EMPTY_FILE", "В PDF не найден текст", status_code=422)
        title = _title_from_path(self._filename)
        if not ctx.attachments:
            ctx.warnings.append("Картинки из PDF не извлечены, перенесён только текст.")
        return ImportPlan(pages=[ImportedPage(
            source_path=self._filename, title=title, folder_path=[],
            body=body, attachments=ctx.attachments, warnings=ctx.warnings,
        )], warnings=list(ctx.warnings))

    def _hierarchy(
        self, infos: dict[str, zipfile.ZipInfo], page_paths: list[str],
    ) -> tuple[dict[str, str], list[str]]:
        index_info = next(
            (info for path, info in infos.items()
             if posixpath.basename(path).lower() == "index.html"),
            None,
        )
        if index_info is None:
            return {}, []
        base_dir = posixpath.dirname(_normalize_entry(index_info.filename))
        index_html = self._read_entry(index_info, KB_IMPORT_MAX_PAGE_BYTES)
        index_doc = _parse(index_html.decode("utf-8", "replace"))
        page_set = set(page_paths)
        parents: dict[str, str] = {}
        order: list[str] = []

        def target_of(href: str) -> str | None:
            clean = _normalize_ref(href)
            if not clean or clean.lower().startswith(("http://", "https://", "mailto:")):
                return None
            candidate = posixpath.normpath(posixpath.join(base_dir, clean))
            return candidate if candidate in page_set else None

        def first_link(node: _Node) -> str | None:
            for child in node.children:
                if isinstance(child, _Node) and child.tag not in {"ul", "ol"}:
                    if child.tag == "a":
                        target = target_of(child.attrs.get("href") or "")
                        if target is not None:
                            return target
                    found = first_link(child)
                    if found is not None:
                        return found
            return None

        def walk(node: _Node, current: str | None) -> None:
            for child in node.children:
                if not isinstance(child, _Node):
                    continue
                if child.tag == "li":
                    here = current
                    link = first_link(child)
                    if link is not None:
                        parents.setdefault(link, current or "")
                        order.append(link)
                        here = link
                    for sub in child.children:
                        if isinstance(sub, _Node) and sub.tag in {"ul", "ol"}:
                            walk(sub, here)
                else:
                    walk(child, current)

        walk(index_doc, None)
        filtered = {path: parent for path, parent in parents.items() if parent}
        return filtered, order


def _saved_asset_page(path: str) -> bool:
    parts = [part.lower() for part in path.split("/") if part]
    return any(part in {"files", "images"} or part.endswith("_files") for part in parts[:-1])


def pack_import_bundle(parts: list[tuple[str, bytes]]) -> bytes:
    buffer = BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        seen: set[str] = set()
        for raw_path, payload in parts:
            _check_entry_name(raw_path)
            path = _normalize_entry(raw_path)
            if not path or path in seen:
                continue
            seen.add(path)
            archive.writestr(path, payload)
    data = buffer.getvalue()
    if not data:
        raise ApiError("EMPTY_FILE", "Файл пустой", status_code=422)
    return data


def guess_attachment_mime(file_name: str) -> str:
    guessed, _ = mimetypes.guess_type(file_name)
    return guessed or "application/octet-stream"
