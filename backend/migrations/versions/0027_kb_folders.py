"""Twenty-seventh migration: KB folders (owner, 2026-11-26).

Obsidian-style folders for the knowledge base. Articles stay flat if
folder_id is null.

Revision ID: 0027_kb_folders
Revises: 0026_kb_attachments
Create Date: 2026-11-26
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0027_kb_folders"
down_revision: str | None = "0026_kb_attachments"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "kb_folders",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column(
            "parent_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("kb_folders.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False,
            server_default=sa.text("now()"),
        ),
    )
    op.create_index("ix_kb_folders_parent_id", "kb_folders", ["parent_id"])
    op.add_column(
        "kb_articles",
        sa.Column(
            "folder_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("kb_folders.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.create_index("ix_kb_articles_folder_id", "kb_articles", ["folder_id"])


def downgrade() -> None:
    op.drop_index("ix_kb_articles_folder_id", table_name="kb_articles")
    op.drop_column("kb_articles", "folder_id")
    op.drop_index("ix_kb_folders_parent_id", table_name="kb_folders")
    op.drop_table("kb_folders")
