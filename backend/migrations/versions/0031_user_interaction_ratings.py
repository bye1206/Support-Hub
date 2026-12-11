from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0031_user_interaction_ratings"
down_revision: str | None = "0030_file_deletions"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "user_interaction_ratings",
        sa.Column("ticket_id", sa.UUID(), sa.ForeignKey("tickets.id"), primary_key=True),
        sa.Column("author_id", sa.UUID(), sa.ForeignKey("operators.id"), nullable=False),
        sa.Column("score", sa.SmallInteger(), nullable=False),
        sa.Column("comment", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.CheckConstraint("score BETWEEN 1 AND 5", name="ck_user_interaction_rating_score"),
    )
    op.execute(
        "CREATE FUNCTION reject_user_interaction_rating_mutation() RETURNS trigger "
        "LANGUAGE plpgsql AS $$ BEGIN "
        "RAISE EXCEPTION 'User interaction ratings are immutable' USING ERRCODE = '23514'; "
        "END $$"
    )
    op.execute(
        "CREATE TRIGGER user_interaction_ratings_immutable "
        "BEFORE UPDATE OR DELETE ON user_interaction_ratings "
        "FOR EACH ROW EXECUTE FUNCTION reject_user_interaction_rating_mutation()"
    )


def downgrade() -> None:
    op.drop_table("user_interaction_ratings")
    op.execute("DROP FUNCTION reject_user_interaction_rating_mutation()")
