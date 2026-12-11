import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, String
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class TicketCompletionSnapshot(Base):
    __tablename__ = "ticket_completion_snapshots"
    __table_args__ = (
        Index("ix_ticket_completion_ticket", "ticket_id", "completed_at"),
        CheckConstraint("status IN ('RESOLVED', 'CLOSED')", name="ck_completion_status"),
        CheckConstraint(
            "reason IN ('operator_resolved', 'operator_closed', 'ai_resolved', 'session_timeout')",
            name="ck_completion_reason",
        ),
        CheckConstraint(
            "jsonb_typeof(category_path) = 'array'", name="ck_completion_category_path",
        ),
    )

    event_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("ticket_status_history.id", ondelete="CASCADE"),
        primary_key=True,
    )
    ticket_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tickets.id", ondelete="CASCADE"), nullable=False,
    )
    status: Mapped[str] = mapped_column(String(20), nullable=False)
    completed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    reason: Mapped[str] = mapped_column(String(30), nullable=False)
    category_path: Mapped[list[dict[str, str]]] = mapped_column(JSONB, nullable=False)
    assignee_snapshot: Mapped[dict[str, Any] | None] = mapped_column(
        JSONB(none_as_null=True), nullable=True,
    )
