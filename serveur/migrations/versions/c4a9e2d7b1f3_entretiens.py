"""entretiens planifiés (§68)

Revision ID: c4a9e2d7b1f3
Revises: b2e6f1a8c4d7
Create Date: 2026-12-13 14:00:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c4a9e2d7b1f3"
down_revision: str | Sequence[str] | None = "b2e6f1a8c4d7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "entretiens",
        sa.Column("id", sa.String(length=24), nullable=False),
        sa.Column("espace_id", sa.String(length=24), nullable=False),
        sa.Column("projet", sa.String(length=64), nullable=False),
        sa.Column("debut", sa.BigInteger(), nullable=False),
        sa.Column("fin", sa.BigInteger(), nullable=False),
        sa.Column("termine_le", sa.BigInteger(), nullable=True),
        sa.Column("motif", sa.String(length=200), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
        sa.Column("cree_par_nom", sa.String(length=120), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.ForeignKeyConstraint(["espace_id"], ["espaces.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_entretiens_espace_projet", "entretiens", ["espace_id", "projet"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_entretiens_espace_projet", table_name="entretiens")
    op.drop_table("entretiens")
