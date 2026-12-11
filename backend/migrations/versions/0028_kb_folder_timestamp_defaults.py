from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0028_kb_folder_ts_defaults"
down_revision: str | None = "0027_kb_folders"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    for column in ("created_at", "updated_at"):
        op.alter_column(
            "kb_folders", column,
            existing_type=sa.DateTime(timezone=True),
            existing_nullable=False,
            server_default=sa.text("now()"),
        )


def downgrade() -> None:
    pass
