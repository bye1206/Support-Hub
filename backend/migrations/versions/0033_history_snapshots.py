from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0033_history_snapshots"
down_revision: str | None = "0032_dialog_participant_inviter"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("ticket_status_history", sa.Column("sla_deadline", sa.DateTime(timezone=True)))
    op.add_column("ticket_status_history", sa.Column("sla_outcome", sa.String(20)))
    op.create_check_constraint(
        "ck_ticket_history_kind", "ticket_status_history",
        "kind IN ('status', 'sla_breached', 'sla_met', 'sla_armed', 'sla_stopped', 'sla_reply')",
    )
    op.create_check_constraint(
        "ck_ticket_history_sla_outcome", "ticket_status_history",
        "sla_outcome IN ('armed', 'stopped', 'on_time', 'late', 'breached')",
    )
    op.create_table(
        "ticket_completion_snapshots",
        sa.Column("event_id", sa.UUID(), sa.ForeignKey(
            "ticket_status_history.id", ondelete="CASCADE",
        ), primary_key=True),
        sa.Column("ticket_id", sa.UUID(), sa.ForeignKey(
            "tickets.id", ondelete="CASCADE",
        ), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("reason", sa.String(30), nullable=False),
        sa.Column("category_path", JSONB(), nullable=False),
        sa.Column("assignee_snapshot", JSONB(none_as_null=True)),
        sa.CheckConstraint("status IN ('RESOLVED', 'CLOSED')", name="ck_completion_status"),
        sa.CheckConstraint(
            "reason IN ('operator_resolved', 'operator_closed', 'ai_resolved', 'session_timeout')",
            name="ck_completion_reason",
        ),
        sa.CheckConstraint(
            "jsonb_typeof(category_path) = 'array'", name="ck_completion_category_path",
        ),
    )
    op.create_index(
        "ix_ticket_completion_ticket", "ticket_completion_snapshots", ["ticket_id", "completed_at"],
    )
    op.create_table(
        "dialog_participation_periods",
        sa.Column("id", sa.UUID(), primary_key=True),
        sa.Column("conversation_id", sa.UUID(), sa.ForeignKey(
            "conversations.id", ondelete="CASCADE",
        ), nullable=False),
        sa.Column("participant_id", sa.UUID(), nullable=False),
        sa.Column("operator_id", sa.UUID(), nullable=False),
        sa.Column("invited_by_operator_id", sa.UUID()),
        sa.Column("operator_snapshot", JSONB(none_as_null=True)),
        sa.Column("inviter_snapshot", JSONB(none_as_null=True)),
        sa.Column("joined_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("left_at", sa.DateTime(timezone=True)),
        sa.Column("source", sa.String(20), nullable=False),
        sa.UniqueConstraint("participant_id", "joined_at", name="uq_participation_generation"),
        sa.CheckConstraint(
            "source IN ('captured', 'legacy_unknown')", name="ck_participation_source",
        ),
        sa.CheckConstraint(
            "left_at IS NULL OR left_at >= joined_at", name="ck_participation_times",
        ),
    )
    op.create_index(
        "ix_participation_conversation", "dialog_participation_periods",
        ["conversation_id", "joined_at"],
    )
    op.create_index("ix_tickets_history_created", "tickets", ["created_at", "id"])
    op.create_index("ix_tickets_history_user", "tickets", ["user_id", "created_at", "id"])
    op.create_index("ix_tickets_history_assignee", "tickets", ["assignee_id", "created_at", "id"])


def downgrade() -> None:
    op.drop_index("ix_tickets_history_assignee", table_name="tickets")
    op.drop_index("ix_tickets_history_user", table_name="tickets")
    op.drop_index("ix_tickets_history_created", table_name="tickets")
    op.drop_table("dialog_participation_periods")
    op.drop_table("ticket_completion_snapshots")
    op.drop_constraint("ck_ticket_history_sla_outcome", "ticket_status_history", type_="check")
    op.drop_constraint("ck_ticket_history_kind", "ticket_status_history", type_="check")
    op.drop_column("ticket_status_history", "sla_outcome")
    op.drop_column("ticket_status_history", "sla_deadline")
