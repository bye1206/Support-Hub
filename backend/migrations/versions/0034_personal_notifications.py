from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0034_personal_notifications"
down_revision: str | None = "0033_history_snapshots"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "notification_recipient_states",
        sa.Column("recipient_operator_id", sa.UUID(), sa.ForeignKey("operators.id"),
                  primary_key=True),
        sa.Column("last_seq", sa.BigInteger(), nullable=False, server_default=sa.text("0")),
        sa.CheckConstraint("last_seq >= 0", name="ck_notification_last_seq"),
    )
    op.create_table(
        "notifications",
        sa.Column("id", sa.UUID(), primary_key=True),
        sa.Column("recipient_operator_id", sa.UUID(), sa.ForeignKey("operators.id"),
                  nullable=False),
        sa.Column("seq", sa.BigInteger(), nullable=False),
        sa.Column("kind", sa.String(40), nullable=False),
        sa.Column("ticket_id", sa.UUID(), sa.ForeignKey("tickets.id"), nullable=False),
        sa.Column("user_id", sa.UUID(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("conversation_id", sa.UUID(), sa.ForeignKey("conversations.id"), nullable=False),
        sa.Column("actor_id", sa.UUID()),
        sa.Column("data", JSONB(), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.text("clock_timestamp()")),
        sa.Column("read_at", sa.DateTime(timezone=True)),
        sa.Column("resolved_at", sa.DateTime(timezone=True)),
        sa.Column("source_key", sa.String(255), nullable=False),
        sa.UniqueConstraint("recipient_operator_id", "source_key", name="uq_notification_source"),
        sa.UniqueConstraint("recipient_operator_id", "seq", name="uq_notification_seq"),
        sa.CheckConstraint("seq > 0", name="ck_notification_seq"),
        sa.CheckConstraint(
            "kind IN ('ticket.assigned', 'ticket.transferred', 'ticket.unassigned', "
            "'assignment.pending', 'assignment.fulfilled', 'assignment.cancelled', "
            "'specialist.invited', 'specialist.left', 'sla.breached', 'delivery.problem')",
            name="ck_notification_kind",
        ),
        sa.CheckConstraint("jsonb_typeof(data) = 'object'", name="ck_notification_data"),
    )
    op.create_index(
        "ix_notification_unread_recipient_seq", "notifications", ["recipient_operator_id", "seq"],
        postgresql_where=sa.text("read_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_table("notifications")
    op.drop_table("notification_recipient_states")
