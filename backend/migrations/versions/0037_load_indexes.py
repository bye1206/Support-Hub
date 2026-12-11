from collections.abc import Sequence

from alembic import op

revision: str = "0037_load_indexes"
down_revision: str | None = "0036_kb_versions_links"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "ix_notification_recipient_seq", "notifications", ["recipient_operator_id", "seq"],
    )
    op.create_index(
        "ix_attachments_message_position", "message_attachments", ["message_id", "position"],
    )


def downgrade() -> None:
    op.drop_index("ix_attachments_message_position", table_name="message_attachments")
    op.drop_index("ix_notification_recipient_seq", table_name="notifications")
