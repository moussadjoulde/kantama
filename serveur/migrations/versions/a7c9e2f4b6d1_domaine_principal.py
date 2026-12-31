"""Changement de domaine principal : domaine épinglé par chaque agent (agents.rp_principal).

Additive : une colonne nullable. Elle est remplie par domaines.synchroniser() à la première requête servie (avec le
principal mémorisé dans reglages_plateforme « rp_principal »), puis à chaque approbation d'agent.

Revision ID: a7c9e2f4b6d1
Revises: f4b7d2a9c3e1
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "a7c9e2f4b6d1"
down_revision: str | None = "f4b7d2a9c3e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("agents", sa.Column("rp_principal", sa.String(253), nullable=True))


def downgrade() -> None:
    op.drop_column("agents", "rp_principal")
