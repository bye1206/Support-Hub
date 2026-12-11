import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, UuidPkMixin

NOTIFICATION_KINDS = (
    "ticket.assigned", "ticket.transferred", "ticket.unassigned", "assignment.pending",
    "assignment.fulfilled", "assignment.cancelled", "specialist.invited", "specialist.left",
    "sla.breached", "delivery.problem", "message.received",
)


class NotificationRecipientState(Base):
    __tablename__ = "notification_recipient_states"
    __table_args__ = (CheckConstraint("last_seq >= 0", name="ck_notification_last_seq"),)

    recipient_operator_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("operators.id"), primary_key=True,
    )
    last_seq: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))


class Notification(UuidPkMixin, Base):
    __tablename__ = "notifications"
    __table_args__ = (
        UniqueConstraint("recipient_operator_id", "source_key", name="uq_notification_source"),
        UniqueConstraint("recipient_operator_id", "seq", name="uq_notification_seq"),
        CheckConstraint("seq > 0", name="ck_notification_seq"),
        CheckConstraint(
            "kind IN (" + ", ".join(repr(kind) for kind in NOTIFICATION_KINDS) + ")",
            name="ck_notification_kind",
        ),
        CheckConstraint("jsonb_typeof(data) = 'object'", name="ck_notification_data"),
        Index(
            "ix_notification_unread_recipient_seq", "recipient_operator_id", "seq",
            postgresql_where=text("read_at IS NULL"),
        ),
        Index("ix_notification_recipient_seq", "recipient_operator_id", "seq"),
    )

    recipient_operator_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("operators.id"), nullable=False,
    )
    seq: Mapped[int] = mapped_column(BigInteger, nullable=False)
    kind: Mapped[str] = mapped_column(String(40), nullable=False)
    ticket_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("tickets.id"), nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), nullable=False)
    conversation_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("conversations.id"), nullable=False,
    )
    actor_id: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    data: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default=text("'{}'::jsonb"),
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=text("clock_timestamp()"),
    )
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    source_key: Mapped[str] = mapped_column(String(255), nullable=False)
