"""Read-only check of the morning queue surge. Uses DATABASE_URL from the environment."""

import asyncio
import os
from datetime import datetime

import asyncpg

START = datetime.fromisoformat("2026-12-09T08:30:00+03:00")
END = datetime.fromisoformat("2026-12-09T09:10:00+03:00")

QUERIES = [
    (
        "created around 08:30-09:10",
        """
        SELECT status, count(*)
        FROM tickets
        WHERE created_at >= $1 AND created_at < $2
        GROUP BY status
        ORDER BY count(*) DESC
        """,
    ),
    (
        "left AI_PROCESSING by minute",
        """
        SELECT date_trunc('minute', changed_at) AS minute, count(*)
        FROM ticket_status_history
        WHERE kind = 'status'
          AND from_status = 'AI_PROCESSING'
          AND changed_at >= $1 AND changed_at < $2
        GROUP BY 1
        ORDER BY 1
        """,
    ),
    (
        "where AI chats went",
        """
        SELECT to_status, count(*)
        FROM ticket_status_history
        WHERE kind = 'status'
          AND from_status = 'AI_PROCESSING'
          AND changed_at >= $1 AND changed_at < $2
        GROUP BY to_status
        ORDER BY count(*) DESC
        """,
    ),
    (
        "assignments by minute",
        """
        SELECT date_trunc('minute', created_at) AS minute, count(*)
        FROM audit_logs
        WHERE action = 'ticket.assigned'
          AND created_at >= $1 AND created_at < $2
        GROUP BY 1
        ORDER BY 1
        """,
    ),
]


async def main() -> None:
    dsn = os.environ["DATABASE_URL"].replace("postgresql+asyncpg://", "postgresql://", 1)
    connection = await asyncpg.connect(dsn)
    try:
        for title, query in QUERIES:
            print(f"\n=== {title} ===")
            for row in await connection.fetch(query, START, END):
                print(dict(row))
    finally:
        await connection.close()


if __name__ == "__main__":
    asyncio.run(main())
