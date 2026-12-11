"""One-off diagnostics: state of the stats push queue on the VM.

Run from ~/Support_hub/backend:
    ~/Support_hub/venv/bin/python scripts/stats_push_check.py
Reads DATABASE_URL from the local .env; read-only queries.
"""

import asyncio
import pathlib
import re

import asyncpg

ENV = pathlib.Path(".env")


def _db_url() -> str:
    match = re.search(r"DATABASE_URL\s*=\s*[\"']?([^\"'\n]+)", ENV.read_text())
    if match is None:
        raise SystemExit("DATABASE_URL not found in .env")
    return match.group(1).strip().replace("+asyncpg", "")


async def main() -> None:
    conn = await asyncpg.connect(_db_url())
    try:
        print("== stats.dialog_event: totals by status ==")
        for row in await conn.fetch(
            "select status, count(*) as n from outbox_events"
            " where event_type = 'stats.dialog_event' group by status"
        ):
            print(f"  {row['status']}: {row['n']}")

        print("== recent stats events (any status, last 10) ==")
        for row in await conn.fetch(
            "select created_at, status, attempts, left(idempotency_key, 20) as key,"
            " last_error from outbox_events"
            " where event_type = 'stats.dialog_event'"
            " order by created_at desc limit 10"
        ):
            print(f"  {row['created_at']} {row['status']} tries={row['attempts']}"
                  f" key={row['key']} err={row['last_error']}")

        print("== outbox overall (top 8 by volume) ==")
        for row in await conn.fetch(
            "select event_type, status, count(*) as n from outbox_events"
            " group by event_type, status order by n desc limit 8"
        ):
            print(f"  {row['event_type']} {row['status']}: {row['n']}")
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())
