import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, String, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, UuidPkMixin


class DialogParticipationPeriod(UuidPkMixin, Base):
    __tablename__ = "dialog_participation_periods"
    __table_args__ = (
        UniqueConstraint("participant_id", "joined_at", name="uq_participation_generation"),
        Index("ix_participation_conversation", "conversation_id", "joined_at"),
        CheckConstraint("source IN ('captured', 'legacy_unknown')", name="ck_participation_source"),
        CheckConstraint("left_at IS NULL OR left_at >= joined_at", name="ck_participation_times"),
    )

    conversation_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("conversations.id", ondelete="CASCADE"), nullable=False,
    )
    participant_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    operator_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    invited_by_operator_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    operator_snapshot: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    inviter_snapshot: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    joined_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    left_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    source: Mapped[str] = mapped_column(String(20), nullable=False)
