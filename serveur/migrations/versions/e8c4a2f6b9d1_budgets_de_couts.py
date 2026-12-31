"""budgets de coûts (lot M) : budgets mensuels par devise, relevés de coûts par jour

Revision ID: e8c4a2f6b9d1
Revises: d5e2b8f4a7c3
Create Date: 2026-11-20 09:00:00

`budgets` : un budget mensuel dans une devise (espace, projet, plateforme, ou plateforme d'un projet), ses seuils
d'alerte et, par mois, ce qui a été constaté (consommé, seuils franchis, projection) ; un budget n'ordonne jamais rien.
`couts_jours` : le dernier montant du mois lu par l'agent chaque jour (UTC), pour repérer un coût qui bondit.
`espaces.budgets` : réglages des anomalies (facteur, jours de comparaison).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "e8c4a2f6b9d1"
down_revision: str | Sequence[str] | None = "d5e2b8f4a7c3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("espaces", sa.Column("budgets", postgresql.JSONB(), nullable=True))
    op.create_table(
        "budgets",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("projet", sa.String(64), nullable=True),
        sa.Column("plateforme", sa.String(24), nullable=True),
        sa.Column("libelle", sa.String(80), nullable=False),
        sa.Column("montant", sa.Numeric(14, 2), nullable=False),
        sa.Column("devise", sa.String(3), nullable=False),
        sa.Column("seuils", postgresql.JSONB(), nullable=False),
        sa.Column("panne_au_depassement", sa.Boolean(), nullable=False),
        sa.Column("etats", postgresql.JSONB(), nullable=False),
        sa.Column("cree_par", sa.String(24), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("modifie_le", sa.BigInteger(), nullable=False),
    )
    op.create_table(
        "couts_jours",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("projet", sa.String(64), nullable=False),
        sa.Column("connecteur", sa.String(32), nullable=False),
        sa.Column("fournisseur", sa.String(16), nullable=False),
        sa.Column("devise", sa.String(8), nullable=False),
        sa.Column("mois", sa.String(7), nullable=False),
        sa.Column("jour", sa.String(10), nullable=False),
        sa.Column("montant", sa.Numeric(14, 2), nullable=False),
        sa.Column("releve_le", sa.BigInteger(), nullable=False),
        sa.UniqueConstraint("espace_id", "projet", "connecteur", "devise", "jour"),
    )


def downgrade() -> None:
    op.drop_table("couts_jours")
    op.drop_table("budgets")
    op.drop_column("espaces", "budgets")
