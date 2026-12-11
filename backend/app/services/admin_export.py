import asyncio
import csv
import io
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any
from weakref import WeakKeyDictionary
from zipfile import ZIP_DEFLATED, ZipFile

from app.errors import ApiError
from app.services.export import CSV_MEDIA, XLSX_MEDIA
from app.services.periods import MOSCOW

_SEMAPHORES: WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = WeakKeyDictionary()
_COLUMNS = ("audit_id", "actor_type", "action", "entity_type", "entity_id", "created_at (Moscow)")


@asynccontextmanager
async def export_slot() -> AsyncIterator[None]:
    loop = asyncio.get_running_loop()
    semaphore = _SEMAPHORES.setdefault(loop, asyncio.Semaphore(2))
    if semaphore.locked():
        raise ApiError(code="EXPORT_BUSY", message="Two exports are already running; retry later",
                       status_code=429)
    async with semaphore:
        yield


def safe_cell(value: str) -> str:
    if value.startswith(("\t", "\r", "\n")) or value.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + value
    return value


def render_audit(rows: list[dict[str, Any]]) -> tuple[bytes, str, str]:
    cells = [[safe_cell(str(row[key])) if row[key] is not None else ""
              for key in ("audit_id", "actor_type", "action", "entity_type", "entity_id")]
             + [row["created_at"].astimezone(MOSCOW).isoformat()] for row in rows]
    stamp = datetime.now(MOSCOW).strftime("%Y-%m-%d_%H%M%S")
    try:
        from openpyxl import Workbook
        from openpyxl.worksheet._writer import WorksheetWriter
        from openpyxl.writer.excel import ExcelWriter
    except ImportError:
        buffer = io.StringIO()
        writer = csv.writer(buffer, delimiter=";")
        writer.writerow(_COLUMNS)
        writer.writerows(cells)
        return buffer.getvalue().encode("utf-8-sig"), f"audit_export_{stamp}.csv", CSV_MEDIA
    class MemoryExcelWriter(ExcelWriter):
        def write_worksheet(self, worksheet: Any) -> None:
            with io.BytesIO() as xml:
                writer = WorksheetWriter(worksheet, out=xml)
                try:
                    writer.write()
                    worksheet._rels = writer._rels
                    self._archive.writestr(worksheet.path[1:], xml.getvalue())
                    self.manifest.append(worksheet)
                finally:
                    writer.close()

    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Audit"
    sheet.append(_COLUMNS)
    for row in cells:
        sheet.append(row)
    sheet.freeze_panes = "A2"
    sheet.auto_filter.ref = sheet.dimensions
    output = io.BytesIO()
    try:
        with ZipFile(output, "w", ZIP_DEFLATED, allowZip64=True) as archive:
            MemoryExcelWriter(workbook, archive).write_data()
        return output.getvalue(), f"audit_export_{stamp}.xlsx", XLSX_MEDIA
    finally:
        workbook.close()


async def build_audit_export(rows: list[dict[str, Any]]) -> tuple[bytes, str, str]:
    task = asyncio.create_task(asyncio.to_thread(render_audit, rows))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise
