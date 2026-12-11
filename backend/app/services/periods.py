import re
from datetime import UTC, datetime, timedelta, timezone

from app.errors import ApiError

MOSCOW = timezone(timedelta(hours=3), "UTC+3")


def period_bounds(
    period: str, date: str | None = None, month: str | None = None,
) -> tuple[datetime, datetime] | None:
    try:
        if period == "all" and date is None and month is None:
            return None
        if period == "day" and date is not None and month is None:
            if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", date):
                start = datetime.strptime(date, "%Y-%m-%d").replace(tzinfo=MOSCOW)
                return start.astimezone(UTC), (start + timedelta(days=1)).astimezone(UTC)
        if period == "month" and month is not None and date is None:
            if re.fullmatch(r"[0-9]{4}-[0-9]{2}", month):
                start = datetime.strptime(month, "%Y-%m").replace(tzinfo=MOSCOW)
                year, mon = (
                    (start.year + 1, 1) if start.month == 12 else (start.year, start.month + 1)
                )
                end = datetime(year, mon, 1, tzinfo=MOSCOW)
                return start.astimezone(UTC), end.astimezone(UTC)
    except (ValueError, OverflowError):
        pass
    raise ApiError(code="VALIDATION_ERROR", message="Invalid period parameters", status_code=422)
