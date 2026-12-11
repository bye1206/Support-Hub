"""One-off diagnostics: state of the stats push queue on the VM.

Run from ~/Support_hub/backend:
    ~/Support_hub/venv/bin/python scripts/stats_push_check.py
Reads DATABASE_URL from the local .env; read-only queries.
"""

import asyncio
import os
import pathlib
import re

import asyncpg

# systemd units load /home/<user>/Support_hub/.env (EnvironmentFile),
# pydantic-settings also reads the local .env relative to the working
# directory - the DATABASE_URL may live in either (or in the process env).
_CANDIDATES = [
    pathlib.Path(".env"),
    pathlib.Path(__file__).resolve().parents[2] / ".env",
]


def _db_url() -> str:
    for source in [os.environ.get("DATABASE_URL"), *(_read(p) for p in _CANDIDATES)]:
        if source:
            return source.strip().replace("+asyncpg", "")
    raise SystemExit(
        "DATABASE_URL not found (checked env, "
        + ", ".join(str(p) for p in _CANDIDATES) + ")"
    )


def _read(path: pathlib.Path) -> str | None:
    if not path.exists():
        return None
    match = re.search(r"DATABASE_URL\s*=\s*[\"']?([^\"'\n]+)", path.read_text())
    return match.group(1).strip() if match else None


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
