from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0040_helped_offers"
down_revision: str | None = "0039_ticket_assigned_at"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "helped_offers",
        sa.Column("message_id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("ticket_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("conversation_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("post_id", sa.String(255)),
        sa.Column("active", sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column("choice", sa.String(3)),
        sa.Column("consumed_at", sa.DateTime(timezone=True)),
        sa.Column("stats_started_at", sa.DateTime(timezone=True)),
        sa.Column(
            "created_at", sa.DateTime(timezone=True),
            server_default=sa.func.now(), nullable=False,
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True),
            server_default=sa.func.now(), nullable=False,
        ),
        sa.ForeignKeyConstraint(["ticket_id"], ["tickets.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(
            ["conversation_id", "message_id"],
            ["messages.conversation_id", "messages.id"],
            ondelete="RESTRICT",
            name="fk_helped_offer_message_conversation",
        ),
        sa.CheckConstraint(
            "choice IS NULL OR choice IN ('yes', 'no')", name="ck_helped_offer_choice"
        ),
    )
    op.add_column("ai_processing_runs", sa.Column("indicator_post_id", sa.String(255)))


def downgrade() -> None:
    op.drop_column("ai_processing_runs", "indicator_post_id")
    op.drop_table("helped_offers")
