"""Owner (2026-11-23, plan item 6): .xlsx export of the ticket list.

The history page search results download as an Excel workbook — the
columns the owner asked for: ID, Создано, Обновлено, Закрыто (plus
status/user/operator for context). The closed time comes from the
ticket's STATUS history: the latest transition to RESOLVED/CLOSED.

RAG Orchestrator pattern (ТЕХДОК_ВЫГРУЗКА_EXCEL.md): the workbook is
generated in memory (io.BytesIO, never on disk) and openpyxl is
imported LAZILY — the VM may not have the wheel, and in that case the
export degrades to CSV (utf-8-sig BOM + ';' delimiter, otherwise Excel
RU shows кракозябры) instead of breaking.
"""

import asyncio
import base64
import csv
import io
import re
import uuid
from datetime import datetime
from typing import Any, cast

import anyio
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.infra.file_storage import FileStorageError, LocalFileStorage
from app.models import (
    InternalNote,
    Message,
    MessageAttachment,
    MessageAuthorType,
    Operator,
    Ticket,
    TicketCompletionSnapshot,
    TicketStatus,
    TicketStatusHistory,
    User,
)
from app.repositories.tickets import TicketRepository
from app.services.periods import MOSCOW

XLSX_MEDIA = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
CSV_MEDIA = "text/csv"

_STATUS_LABELS: dict[str, str] = {
    TicketStatus.NEW.value: "Новый",
    TicketStatus.AI_PROCESSING.value: "Обработка ИИ",
    TicketStatus.OPEN.value: "Открыт",
    TicketStatus.PENDING_USER.value: "Ожидает пользователя",
    TicketStatus.RESOLVED.value: "Решён",
    TicketStatus.CLOSED.value: "Таймаут",
}

_COLUMNS = (
    "ID", "Статус", "Пользователь", "Оператор", "Создано", "Обновлено", "Закрыто",
    "Категория", "Тема", "История диалога",
)
_DIALOG_LIMIT = 32767
_DIALOG_MARK = " … обрезано"
_LINE_BREAK = re.compile(r"\r\n|\r|\n")


def _fmt(value: datetime | None) -> str:
    return value.astimezone(MOSCOW).strftime("%d.%m.%Y %H:%M") if value else ""


def _guard_cell(cell: str) -> str:
    if cell.lstrip().startswith(("=", "+", "-", "@", "\t", "\r")):
        return "'" + cell
    return cell


def _flat_text(text: str) -> str:
    return _LINE_BREAK.sub(" ", text)


def _fit_dialog(lines: list[str]) -> str:
    if not lines:
        return ""
    full = "\n".join(lines)
    if len(full) <= _DIALOG_LIMIT:
        return full
    kept: list[str] = []
    for line in lines:
        body = "\n".join([*kept, line])
        if len(body) + len(_DIALOG_MARK) > _DIALOG_LIMIT:
            break
        kept.append(line)
    if not kept:
        return _DIALOG_MARK
    return "\n".join(kept) + _DIALOG_MARK


def _dialog_user_name(user: User | None) -> str:
    full_name = None
    if user is not None and isinstance(user.ad_info, dict):
        raw = user.ad_info.get("full_name")
        if isinstance(raw, str):
            full_name = raw
    coalesced = full_name if full_name is not None else (user.display_name if user else None)
    return coalesced if coalesced else "Пользователь"


def _dialog_operator_name(operator: Operator | None) -> str:
    if operator is None:
        return "Оператор"
    raw = operator.display_name or operator.email.split("@")[0]
    return raw.strip() or "Оператор"


def _message_author(
    message: Message,
    users: dict[uuid.UUID, User],
    operators: dict[uuid.UUID, Operator],
) -> str:
    if message.author_type == MessageAuthorType.USER:
        author = users.get(message.author_user_id) if message.author_user_id else None
        return _dialog_user_name(author)
    if message.author_type == MessageAuthorType.OPERATOR:
        operator = (
            operators.get(message.author_operator_id) if message.author_operator_id else None
        )
        return _dialog_operator_name(operator)
    if message.author_type == MessageAuthorType.AI:
        return "ИИ"
    if message.author_type == MessageAuthorType.SYSTEM:
        return "Система"
    return str(message.author_type)


_IMAGE_MIME = {
    "image/png": "png",
    "image/jpeg": "jpeg",
    "image/jpg": "jpeg",
    "image/gif": "gif",
    "image/webp": "webp",
}
_MAX_EMBED_BYTES = 4 * 1024 * 1024
_MAX_EMBED_COUNT = 40


def _dialog_line(at: datetime, author: str, text: str, files: list[str] | None = None) -> str:
    names = [name for name in (files or []) if name]
    suffix = f" · Вложения: {', '.join(names)}" if names else ""
    return f"{_fmt(at)} · {_flat_text(author)} · {_flat_text(text)}{suffix}"


def _dialogs_for_tickets(
    tickets: list[Ticket],
    messages: list[Message],
    notes: list[InternalNote],
    users: dict[uuid.UUID, User],
    operators: dict[uuid.UUID, Operator],
    files: dict[uuid.UUID, list[str]] | None = None,
) -> dict[uuid.UUID, str]:
    grouped: dict[uuid.UUID, list[tuple[datetime, int, int, uuid.UUID, str]]] = {}
    for message in messages:
        grouped.setdefault(message.conversation_id, []).append((
            message.created_at, 0, message.sequence_no, message.id,
            _dialog_line(
                message.created_at,
                _message_author(message, users, operators),
                message.text,
                (files or {}).get(message.id),
            ),
        ))
    for note in notes:
        grouped.setdefault(note.conversation_id, []).append((
            note.created_at, 1, 0, note.id,
            _dialog_line(
                note.created_at,
                "Внутренняя заметка · " + _dialog_operator_name(operators.get(note.author_id)),
                note.body,
            ),
        ))
    by_conversation = {
        conversation_id: _fit_dialog([
            item[4] for item in sorted(entries, key=lambda item: item[:4])
        ])
        for conversation_id, entries in grouped.items()
    }
    return {
        ticket.id: by_conversation.get(ticket.conversation_id, "") for ticket in tickets
    }


def _category_cells(path: object) -> tuple[str, str]:
    if not isinstance(path, list):
        return "", ""
    names = [
        str(item.get("name") or "") for item in path if isinstance(item, dict)
    ]
    names = [name for name in names if name]
    if not names:
        return "", ""
    if len(names) == 1:
        return names[0], ""
    return " / ".join(names[:-1]), names[-1]


async def _collect_rows(
    session: AsyncSession, *, limit: int = 5000, offset: int = 0,
    tickets: list[Ticket] | None = None, include_images: bool = False, **filters: object,
) -> tuple[list[list[str]], str, list[tuple[str, str, str, bytes]]]:
    """Fetch the filtered tickets and flatten them to export rows."""
    if tickets is None:
        tickets = await TicketRepository().list_filtered(
            session,
            limit=limit,
            offset=offset,
            **cast(Any, filters),
        )
    closed_at: dict[uuid.UUID, datetime] = {}
    categories: dict[uuid.UUID, tuple[str, str]] = {}
    user_names: dict[uuid.UUID, str] = {}
    operator_names: dict[uuid.UUID, str] = {}
    dialogs: dict[uuid.UUID, str] = {}
    if tickets:
        history_rows = await session.execute(
            select(
                TicketStatusHistory.ticket_id,
                TicketStatusHistory.changed_at,
                TicketCompletionSnapshot.category_path,
            )
            .outerjoin(
                TicketCompletionSnapshot,
                TicketCompletionSnapshot.event_id == TicketStatusHistory.id,
            )
            .where(
                TicketStatusHistory.ticket_id.in_([t.id for t in tickets]),
                TicketStatusHistory.to_status.in_(
                    [TicketStatus.RESOLVED.value, TicketStatus.CLOSED.value]
                ),
            )
            .order_by(
                TicketStatusHistory.ticket_id,
                TicketStatusHistory.changed_at.desc(),
                TicketStatusHistory.id.desc(),
            )
        )
        for ticket_id, changed_at, category_path in history_rows.all():
            if ticket_id in closed_at:
                continue
            closed_at[ticket_id] = changed_at
            categories[ticket_id] = _category_cells(category_path)
        conversation_ids = [ticket.conversation_id for ticket in tickets]
        messages = list(await session.scalars(
            select(Message)
            .where(Message.conversation_id.in_(conversation_ids))
            .order_by(Message.created_at, Message.sequence_no, Message.id)
        ))
        notes = list(await session.scalars(
            select(InternalNote)
            .where(InternalNote.conversation_id.in_(conversation_ids))
            .order_by(InternalNote.created_at, InternalNote.id)
        ))
        message_ids = [message.id for message in messages]
        files: dict[uuid.UUID, list[str]] = {}
        pictures: list[tuple[str, str, str, bytes]] = []
        if message_ids:
            attachments = list(await session.scalars(
                select(MessageAttachment)
                .where(MessageAttachment.message_id.in_(message_ids))
                .order_by(
                    MessageAttachment.message_id,
                    MessageAttachment.position,
                    MessageAttachment.id,
                )
            ))
            for attachment in attachments:
                if attachment.message_id is not None:
                    files.setdefault(attachment.message_id, []).append(attachment.file_name)
            if include_images:
                pictures = await _export_pictures(tickets, messages, attachments)
        users_by_id: dict[uuid.UUID, User] = {}
        user_ids = {t.user_id for t in tickets}
        user_ids.update(message.author_user_id for message in messages if message.author_user_id)
        for user in await session.scalars(select(User).where(User.id.in_(user_ids))):
            users_by_id[user.id] = user
            user_names[user.id] = user.display_name or str(user.id)[:8]
        operators_by_id: dict[uuid.UUID, Operator] = {}
        operator_ids = {t.assignee_id for t in tickets if t.assignee_id}
        operator_ids.update(
            message.author_operator_id for message in messages if message.author_operator_id
        )
        operator_ids.update(note.author_id for note in notes)
        if operator_ids:
            for operator in await session.scalars(
                select(Operator).where(Operator.id.in_(operator_ids))
            ):
                operators_by_id[operator.id] = operator
                operator_names[operator.id] = (
                    operator.display_name or operator.email.split("@")[0]
                )
        dialogs = _dialogs_for_tickets(
            tickets, messages, notes, users_by_id, operators_by_id, files
        )
    stamp = datetime.now(MOSCOW).strftime("%Y-%m-%d_%H%M")
    pictures = []
    rows = [
        [
            str(ticket.id),
            _STATUS_LABELS.get(ticket.status.value, ticket.status.value),
            user_names.get(ticket.user_id, ""),
            operator_names.get(ticket.assignee_id, "") if ticket.assignee_id else "",
            _fmt(ticket.created_at),
            _fmt(ticket.updated_at),
            _fmt(closed_at.get(ticket.id)),
            *categories.get(ticket.id, ("", "")),
            _guard_cell(dialogs.get(ticket.id, "")),
        ]
        for ticket in tickets
    ]
    return rows, stamp, pictures


async def _export_pictures(
    tickets: list[Ticket],
    messages: list[Message],
    attachments: list[MessageAttachment],
) -> list[tuple[str, str, str, bytes]]:
    by_conversation = {ticket.conversation_id: str(ticket.id) for ticket in tickets}
    message_ticket = {
        message.id: by_conversation.get(message.conversation_id, "")
        for message in messages
    }
    storage = LocalFileStorage()
    pictures: list[tuple[str, str, str, bytes]] = []
    for attachment in attachments:
        kind = _IMAGE_MIME.get(attachment.mime_type.lower())
        ticket_id = message_ticket.get(attachment.message_id or uuid.UUID(int=0), "")
        if (
            kind is None
            or not ticket_id
            or attachment.size_bytes > _MAX_EMBED_BYTES
            or len(pictures) >= _MAX_EMBED_COUNT
        ):
            continue
        try:
            payload = await storage.open(attachment.storage_key)
        except (FileStorageError, OSError):
            continue
        if not payload or len(payload) > _MAX_EMBED_BYTES:
            continue
        pictures.append((ticket_id, attachment.file_name, kind, payload))
    return pictures


def export_images(
    tickets: list[Ticket], pictures: list[tuple[str, str, str, bytes]],
) -> list[dict[str, str | int]]:
    row_of = {str(ticket.id): index for index, ticket in enumerate(tickets)}
    images: list[dict[str, str | int]] = []
    for ticket_id, name, kind, payload in pictures:
        row = row_of.get(ticket_id)
        if row is None:
            continue
        images.append({
            "row": row,
            "name": name,
            "data_url": f"data:image/{kind};base64,{base64.b64encode(payload).decode('ascii')}",
        })
    return images


async def build_tickets_rows(
    session: AsyncSession, *, tickets: list[Ticket],
) -> tuple[list[str], list[list[str]], list[dict[str, str | int]]]:
    rows, _, pictures = await _collect_rows(session, tickets=tickets, include_images=True)
    return list(_COLUMNS), rows, export_images(tickets, pictures)


def _render_tickets(rows: list[list[str]], stamp: str) -> tuple[bytes, str, str]:
    try:
        # Lazy import: the VM may not have the openpyxl wheel installed.
        import openpyxl
        from openpyxl.styles import Alignment, Font
        from openpyxl.utils import get_column_letter
    except ImportError:
        # CSV fallback per the RAG Orchestrator techdoc: utf-8-sig (BOM!)
        # and ';' — the RU Excel defaults. Newlines inside cells break the
        # CSV row, so they become " | ".
        buffer = io.StringIO()
        writer = csv.writer(buffer, delimiter=";")
        writer.writerow(_COLUMNS)
        dialog_at = _COLUMNS.index("История диалога")
        for row in rows:
            writer.writerow([
                _guard_cell(cell if index == dialog_at else cell.replace("\n", " | "))
                for index, cell in enumerate(row)
            ])
        return (
            buffer.getvalue().encode("utf-8-sig"),
            f"tickets_export_{stamp}.csv",
            CSV_MEDIA,
        )
    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.title = "Обращения"
    sheet.append(_COLUMNS)
    for cell in sheet[1]:
        cell.font = Font(bold=True)
    for row in rows:
        sheet.append(row)
    # Long cells wrap; widths fixed per the owner's column plan.
    widths = (38, 22, 28, 28, 18, 18, 18, 36, 28, 72)
    for index, width in enumerate(widths, start=1):
        sheet.column_dimensions[get_column_letter(index)].width = width
    for row in sheet.iter_rows(min_row=2):
        for cell in row:
            cell.data_type = "s"
            cell.alignment = Alignment(wrap_text=True, vertical="top")
    output = io.BytesIO()
    workbook.save(output)
    return (
        output.getvalue(),
        f"tickets_export_{stamp}.xlsx",
        XLSX_MEDIA,
    )


async def build_tickets_xlsx(
    session: AsyncSession, *, limit: int = 5000, offset: int = 0,
    tickets: list[Ticket] | None = None, **filters: object,
) -> tuple[bytes, str, str]:
    """Render the export. Returns (bytes, ascii_filename, media_type).

    openpyxl present -> .xlsx; missing -> CSV fallback (BOM + ';').
    """
    rows, stamp, _pictures = await _collect_rows(
        session, limit=limit, offset=offset, tickets=tickets, **cast(Any, filters)
    )
    task = asyncio.create_task(anyio.to_thread.run_sync(_render_tickets, rows, stamp))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise
