"""procédures proposées par les alertes (lot N12)

Revision ID: c3e7a1d9f5b4
Revises: b8d4f2a7c1e5
Create Date: 2026-11-18 20:30:00

`runbooks` : une règle d'alerte d'un projet (et, facultativement, un motif sur le titre de l'alerte) pointe vers une procédure
déclarée (lot J). La console la propose sur l'alerte ; la préparer reste un geste, la signer reste obligatoire.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c3e7a1d9f5b4"
down_revision: str | Sequence[str] | None = "b8d4f2a7c1e5"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "runbooks",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("projet", sa.String(64), nullable=False),
        sa.Column("regle", sa.String(24), nullable=False),
        sa.Column("motif", sa.String(80), nullable=True),
        sa.Column("procedure", sa.String(48), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(24), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("runbooks")
