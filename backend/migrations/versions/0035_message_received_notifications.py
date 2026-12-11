from collections.abc import Sequence

from alembic import op

revision: str = "0035_message_notifications"
down_revision: str | None = "0034_personal_notifications"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

KINDS = (
    "ticket.assigned", "ticket.transferred", "ticket.unassigned", "assignment.pending",
    "assignment.fulfilled", "assignment.cancelled", "specialist.invited", "specialist.left",
    "sla.breached", "delivery.problem",
)


def upgrade() -> None:
    op.drop_constraint("ck_notification_kind", "notifications", type_="check")
    op.create_check_constraint(
        "ck_notification_kind", "notifications",
        "kind IN (" + ", ".join(repr(kind) for kind in (*KINDS, "message.received")) + ")",
    )


def downgrade() -> None:
    op.drop_constraint("ck_notification_kind", "notifications", type_="check")
    op.create_check_constraint(
        "ck_notification_kind", "notifications",
        "kind IN (" + ", ".join(repr(kind) for kind in KINDS) + ")",
    )
