from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0029_multiple_attachments"
down_revision: str | None = "0028_kb_folder_ts_defaults"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    for constraint in inspector.get_unique_constraints("message_attachments"):
        if constraint["column_names"] == ["message_id"]:
            op.drop_constraint(constraint["name"], "message_attachments", type_="unique")
    op.add_column(
        "message_attachments",
        sa.Column("position", sa.Integer(), nullable=False, server_default="0"),
    )
    op.execute(sa.text(
        "WITH ordered AS ("
        "SELECT id, row_number() OVER (PARTITION BY message_id ORDER BY created_at, id) - 1 "
        "AS position FROM message_attachments WHERE message_id IS NOT NULL"
        ") UPDATE message_attachments AS a SET position = ordered.position "
        "FROM ordered WHERE a.id = ordered.id"
    ))


def downgrade() -> None:
    op.create_unique_constraint(
        "message_attachments_message_id_key", "message_attachments", ["message_id"],
    )
    op.drop_column("message_attachments", "position")
