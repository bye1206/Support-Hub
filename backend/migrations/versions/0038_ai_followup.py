"""AI-stage follow-up "15+10" (owner request 2026-12-08, orchestrator tech
doc): persisted silence deadlines on the dialog + the ai_auto_resolved
completion reason."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0038_ai_followup"
down_revision: str | None = "0037_load_indexes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "conversations",
        sa.Column("ai_followup_question_at", sa.DateTime(timezone=True)),
    )
    op.add_column(
        "conversations",
        sa.Column("ai_followup_close_at", sa.DateTime(timezone=True)),
    )
    op.add_column(
        "conversations",
        sa.Column("ai_followup_question_sent_at", sa.DateTime(timezone=True)),
    )
    op.create_index(
        "ix_conversations_followup_question",
        "conversations",
        ["ai_followup_question_at"],
        postgresql_where=sa.text("ai_followup_question_at IS NOT NULL"),
    )
    op.create_index(
        "ix_conversations_followup_close",
        "conversations",
        ["ai_followup_close_at"],
        postgresql_where=sa.text("ai_followup_close_at IS NOT NULL"),
    )
    # The auto-close is its own completion reason (visible separately from
    # the explicit "помогло"), same RESOLVED status.
    op.drop_constraint(
        "ck_completion_reason", "ticket_completion_snapshots", type_="check"
    )
    op.create_check_constraint(
        "ck_completion_reason",
        "ticket_completion_snapshots",
        "reason IN ('operator_resolved', 'operator_closed', 'ai_resolved', "
        "'ai_auto_resolved', 'session_timeout')",
    )


def downgrade() -> None:
    op.drop_constraint(
        "ck_completion_reason", "ticket_completion_snapshots", type_="check"
    )
    op.create_check_constraint(
        "ck_completion_reason",
        "ticket_completion_snapshots",
        "reason IN ('operator_resolved', 'operator_closed', 'ai_resolved', "
        "'session_timeout')",
    )
    op.drop_index("ix_conversations_followup_close", table_name="conversations")
    op.drop_index("ix_conversations_followup_question", table_name="conversations")
    op.drop_column("conversations", "ai_followup_question_sent_at")
    op.drop_column("conversations", "ai_followup_close_at")
    op.drop_column("conversations", "ai_followup_question_at")
