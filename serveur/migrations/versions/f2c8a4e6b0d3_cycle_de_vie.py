"""cycle de vie de l'espace : résiliation (lecture seule 30 jours), suppression définitive

Revision ID: f2c8a4e6b0d3
Revises: e5a9c3d7b1f4
Create Date: 2026-11-16 22:00:00

La rétention de l'Activité (points de reprise du journal chaîné) ne demande aucune colonne : le point de
reprise est lui-même un événement du journal (« journal.reprise »).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "f2c8a4e6b0d3"
down_revision: str | Sequence[str] | None = "e5a9c3d7b1f4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("espaces", sa.Column("resilie_le", sa.BigInteger(), nullable=True))
    op.add_column("espaces", sa.Column("resilie_par", sa.String(length=24), nullable=True))
    op.add_column("espaces", sa.Column("supprime_le", sa.BigInteger(), nullable=True))
    op.create_index("ix_journal_espace_at", "journal", ["espace_id", "at"])


def downgrade() -> None:
    op.drop_index("ix_journal_espace_at", table_name="journal")
    op.drop_column("espaces", "supprime_le")
    op.drop_column("espaces", "resilie_par")
    op.drop_column("espaces", "resilie_le")
