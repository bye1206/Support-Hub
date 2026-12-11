"""KB article versions, edit locks and explicit graph links.

Revision ID: 0036_kb_versions_links
Revises: 0035_message_notifications
Create Date: 2026-12-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0036_kb_versions_links"
down_revision: str | None = "0035_message_notifications"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "kb_article_versions",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "article_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("kb_articles.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column("title", sa.String(length=200), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("folder_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column(
            "author_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("operators.id", ondelete="SET NULL"), nullable=True,
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False,
            server_default=sa.text("now()"),
        ),
    )
    op.create_index(
        "ix_kb_article_versions_article_created", "kb_article_versions",
        ["article_id", "created_at"],
    )
    op.create_table(
        "kb_article_locks",
        sa.Column(
            "article_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("kb_articles.id", ondelete="CASCADE"), primary_key=True,
        ),
        sa.Column(
            "operator_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("operators.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column("acquired_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        "kb_article_links",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "source_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("kb_articles.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column(
            "target_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("kb_articles.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column(
            "created_by", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("operators.id", ondelete="SET NULL"), nullable=True,
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.UniqueConstraint("source_id", "target_id", name="uq_kb_article_links_pair"),
        sa.CheckConstraint("source_id <> target_id", name="ck_kb_article_links_not_self"),
    )
    op.create_index("ix_kb_article_links_target", "kb_article_links", ["target_id"])


def downgrade() -> None:
    op.drop_index("ix_kb_article_links_target", table_name="kb_article_links")
    op.drop_table("kb_article_links")
    op.drop_table("kb_article_locks")
    op.drop_index(
        "ix_kb_article_versions_article_created", table_name="kb_article_versions"
    )
    op.drop_table("kb_article_versions")
