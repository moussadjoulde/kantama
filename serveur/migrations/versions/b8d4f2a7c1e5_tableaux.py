"""tableaux enregistrés (lot N11)

Revision ID: b8d4f2a7c1e5
Revises: a5c1e9f3b7d2
Create Date: 2026-11-18 20:00:00

`tableaux` : un tableau par ligne (espace, projet, nom, fenêtre, panneaux) ; chaque panneau vise une série DÉJÀ gardée par le
central dans `mesures` (hôte, requête PromQL déclarée, latence d'une sonde) : rien de nouveau n'est lu sur le serveur.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "b8d4f2a7c1e5"
down_revision: str | Sequence[str] | None = "a5c1e9f3b7d2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "tableaux",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("projet", sa.String(64), nullable=False),
        sa.Column("nom", sa.String(80), nullable=False),
        sa.Column("fenetre", sa.Integer(), nullable=False),
        sa.Column("panneaux", postgresql.JSONB(), nullable=False, server_default="[]"),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(24), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("tableaux")
