"""ressources de l'hôte (lot N1) : dernier relevé du serveur, seuils par projet

Revision ID: c1a8e5d3f7b2
Revises: b7d3f9a1c5e2
Create Date: 2026-11-18 10:00:00

`agents.ressources` : dernier champ « host » du message metrics (processeur, mémoire, charge, disques, réseau), tel que
nettoyé par le central ; `agents.ressources_le` : sa date. Les séries sont dans `mesures` (clés `h_*`, 8 jours).
`projets.seuils_hote` : seuils d'alerte réglés par un gestionnaire (NULL : valeurs par défaut).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "c1a8e5d3f7b2"
down_revision: str | Sequence[str] | None = "b7d3f9a1c5e2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("agents", sa.Column("ressources", postgresql.JSONB(), nullable=True))
    op.add_column("agents", sa.Column("ressources_le", sa.BigInteger(), nullable=True))
    op.add_column("projets", sa.Column("seuils_hote", postgresql.JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("projets", "seuils_hote")
    op.drop_column("agents", "ressources_le")
    op.drop_column("agents", "ressources")
