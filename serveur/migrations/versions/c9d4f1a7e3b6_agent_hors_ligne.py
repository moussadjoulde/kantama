"""agent hors ligne (lot G) : validité maximale des ordres en différé par espace, ordres appliqués par fichier

Revision ID: c9d4f1a7e3b6
Revises: b3e8c1d5f7a2
Create Date: 2026-11-17 18:00:00

Rien n'est réécrit : un espace sans réglage propose le plafond (72 h) ; aucun ordre existant n'a été appliqué
par fichier.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "c9d4f1a7e3b6"
down_revision: str | Sequence[str] | None = "b3e8c1d5f7a2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("espaces", sa.Column("differe_max_s", sa.Integer(), nullable=True))
    op.add_column("ordres", sa.Column("hors_ligne", postgresql.JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("ordres", "hors_ligne")
    op.drop_column("espaces", "differe_max_s")
