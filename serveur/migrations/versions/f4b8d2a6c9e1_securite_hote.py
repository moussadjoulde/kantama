"""sécurité de l'hôte (lot N9) : dernier relevé de l'agent

Revision ID: f4b8d2a6c9e1
Revises: e7c2a9f4b1d6
Create Date: 2026-11-18 19:00:00

`agents.securite` : dernier message « host_security » de l'agent (mises à jour, redémarrage requis, connexions SSH aux
adresses tronquées, configuration SSH, ufw), nettoyé par le central ; `agents.securite_le` : sa date de réception.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "f4b8d2a6c9e1"
down_revision: str | Sequence[str] | None = "e7c2a9f4b1d6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("agents", sa.Column("securite", postgresql.JSONB(), nullable=True))
    op.add_column("agents", sa.Column("securite_le", sa.BigInteger(), nullable=True))


def downgrade() -> None:
    op.drop_column("agents", "securite_le")
    op.drop_column("agents", "securite")
