import uuid
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Operator, Ticket, UserInteractionRating


class UserInteractionRatingRepository:
    async def for_user(
        self, session: AsyncSession, user_id: uuid.UUID, *, limit: int, offset: int
    ) -> dict[str, Any]:
        average, count = (
            await session.execute(
                select(func.avg(UserInteractionRating.score), func.count())
                .join(Ticket, Ticket.id == UserInteractionRating.ticket_id)
                .where(Ticket.user_id == user_id)
            )
        ).one()
        rows = (
            await session.execute(
                select(UserInteractionRating, Operator)
                .join(Ticket, Ticket.id == UserInteractionRating.ticket_id)
                .join(Operator, Operator.id == UserInteractionRating.author_id)
                .where(Ticket.user_id == user_id)
                .order_by(
                    UserInteractionRating.created_at.desc(), UserInteractionRating.ticket_id.desc()
                )
                .limit(limit + 1)
                .offset(offset)
            )
        ).all()
        return {
            "user_id": str(user_id),
            "average_score": float(average) if average is not None else None,
            "ratings_count": count,
            "items": [
                {
                    "ticket_id": str(rating.ticket_id),
                    "score": rating.score,
                    "comment": rating.comment,
                    "author_id": str(rating.author_id),
                    "author_name": author.display_name or author.email,
                    "created_at": rating.created_at.isoformat(),
                }
                for rating, author in rows[:limit]
            ],
            "limit": limit,
            "offset": offset,
            "has_more": len(rows) > limit,
        }
