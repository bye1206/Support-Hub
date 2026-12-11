"""Persist the time of the current ticket assignment."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0039_ticket_assigned_at"
down_revision: str | None = "0038_ai_followup"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("tickets", sa.Column("assigned_at", sa.DateTime(timezone=True)))
    op.execute(sa.text("""
        UPDATE tickets AS t
        SET assigned_at = COALESCE(
            (SELECT CASE
                WHEN COALESCE(a.details ->> 'assignee_id', a.details ->> 'to_operator_id')
                     = t.assignee_id::text THEN a.created_at
                END
             FROM audit_logs AS a
             WHERE a.entity_type = 'ticket' AND a.entity_id = t.id
               AND a.action IN ('ticket.assigned', 'ticket.reassigned', 'ticket.released')
             ORDER BY a.created_at DESC, a.id DESC
             LIMIT 1),
            t.created_at
        )
        WHERE t.assignee_id IS NOT NULL
    """))
    op.create_index(
        "ix_tickets_assignee_assigned_at", "tickets", ["assignee_id", "assigned_at"],
        postgresql_where=sa.text("assignee_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_tickets_assignee_assigned_at", table_name="tickets")
    op.drop_column("tickets", "assigned_at")
