from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0030_file_deletions"
down_revision: str | None = "0029_multiple_attachments"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "file_deletions",
        sa.Column("storage_key", sa.String(64), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.Column("next_attempt_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("reason", sa.String(40), nullable=False),
        sa.Column("last_error", sa.String(100), nullable=True),
    )
    op.create_index("ix_file_deletions_due", "file_deletions", ["next_attempt_at", "storage_key"])
    op.create_index(
        "ix_attachments_pending_age", "message_attachments", ["created_at", "id"],
        postgresql_where=sa.text("message_id IS NULL"),
    )
    op.create_index("ix_attachments_storage_key", "message_attachments", ["storage_key"])
    op.create_index("ix_kb_attachments_storage_key", "kb_attachments", ["storage_key"])
    op.create_index(
        "ix_kb_articles_deleted_age", "kb_articles", ["deleted_at", "id"],
        postgresql_where=sa.text("deleted_at IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_kb_articles_deleted_age", table_name="kb_articles")
    op.drop_index("ix_kb_attachments_storage_key", table_name="kb_attachments")
    op.drop_index("ix_attachments_storage_key", table_name="message_attachments")
    op.drop_index("ix_attachments_pending_age", table_name="message_attachments")
    op.drop_index("ix_file_deletions_due", table_name="file_deletions")
    op.drop_table("file_deletions")
