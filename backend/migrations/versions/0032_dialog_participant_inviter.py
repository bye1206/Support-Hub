from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0032_dialog_participant_inviter"
down_revision: str | None = "0031_user_interaction_ratings"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "dialog_participants",
        sa.Column("invited_by_operator_id", sa.UUID(), nullable=True),
    )
    op.create_foreign_key(
        "fk_dialog_participant_inviter", "dialog_participants", "operators",
        ["invited_by_operator_id"], ["id"], ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint(
        "fk_dialog_participant_inviter", "dialog_participants", type_="foreignkey"
    )
    op.drop_column("dialog_participants", "invited_by_operator_id")
