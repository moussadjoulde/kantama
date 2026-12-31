"""sondes extérieures (§67)

Revision ID: b2e6f1a8c4d7
Revises: a7d4c2e9f3b8
Create Date: 2026-12-13 12:00:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "b2e6f1a8c4d7"
down_revision: str | Sequence[str] | None = "a7d4c2e9f3b8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "sondes_externes",
        sa.Column("id", sa.String(length=24), nullable=False),
        sa.Column("espace_id", sa.String(length=24), nullable=False),
        sa.Column("projet", sa.String(length=64), nullable=False),
        sa.Column("url", sa.String(length=500), nullable=False),
        sa.Column("nom", sa.String(length=60), nullable=False),
        sa.Column("attendu", sa.String(length=64), nullable=False),
        sa.Column("mot_cle", sa.String(length=100), nullable=True),
        sa.Column("intervalle", sa.Integer(), nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("ok", sa.Boolean(), nullable=True),
        sa.Column("code", sa.Integer(), nullable=True),
        sa.Column("latence_ms", sa.Integer(), nullable=True),
        sa.Column("erreur", sa.String(length=200), nullable=True),
        sa.Column("echecs", sa.Integer(), nullable=False),
        sa.Column("depuis", sa.BigInteger(), nullable=False),
        sa.Column("derniere", sa.BigInteger(), nullable=False),
        sa.Column("cert_expire_le", sa.BigInteger(), nullable=True),
        sa.Column("recentes", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
        sa.ForeignKeyConstraint(["espace_id"], ["espaces.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_sondes_externes_espace_id"), "sondes_externes", ["espace_id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_sondes_externes_espace_id"), table_name="sondes_externes")
    op.drop_table("sondes_externes")
