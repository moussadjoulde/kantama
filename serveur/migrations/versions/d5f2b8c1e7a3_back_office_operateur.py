"""Back-office opérateur : espace suspendu, compte verrouillé, réglages de la plateforme.

Revision ID: d5f2b8c1e7a3
Revises: c3e7a1d9f5b4
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "d5f2b8c1e7a3"
down_revision: str | None = "c3e7a1d9f5b4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("espaces", sa.Column("suspendu_le", sa.BigInteger(), nullable=True))
    op.add_column("espaces", sa.Column("suspendu_motif", sa.String(length=200), nullable=True))
    op.add_column("utilisateurs", sa.Column("verrouille_le", sa.BigInteger(), nullable=True))
    op.create_table(
        "reglages_plateforme",
        sa.Column("cle", sa.String(length=48), primary_key=True),
        sa.Column("valeur", postgresql.JSONB(), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_par", sa.String(length=24), nullable=True),
    )


def downgrade() -> None:
    op.drop_table("reglages_plateforme")
    op.drop_column("utilisateurs", "verrouille_le")
    op.drop_column("espaces", "suspendu_motif")
    op.drop_column("espaces", "suspendu_le")
