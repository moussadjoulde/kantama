"""politiques signées (lot I) : pièce jointe d'un ordre core.policy.set

Revision ID: b8e3d6a1f5c7
Revises: a4f7c2e9d1b8
Create Date: 2026-11-17 23:30:00

La politique elle-même vit chez l'agent (politique.json) ; le central n'en garde que le reflet de l'inventaire
(agents.inventaire, déjà là) et, le temps de la signature, la pièce jointe dont l'ordre signe l'empreinte.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "b8e3d6a1f5c7"
down_revision: str | Sequence[str] | None = "a4f7c2e9d1b8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("ordres", sa.Column("piece_jointe", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("ordres", "piece_jointe")
