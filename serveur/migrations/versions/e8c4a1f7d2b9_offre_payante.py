"""offre payante sur kantama.app (KANTAMA_OFFRE) : les espaces « libre » redeviennent « solo »

Revision ID: e8c4a1f7d2b9
Revises: d7f3b9a2c5e1
Create Date: 2027-01-01 12:00:00

Sans risque pour un central auto-hébergé : en offre libre (le défaut), la formule gardée en base n'est pas lue
(formules.droits rend LIBRE). En offre payante, « libre » n'existe pas : l'espace part de Solo, comme avant D411.
Rien n'est effacé ; une limite de Solo n'empêche que d'AJOUTER (règle de formules.py).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "e8c4a1f7d2b9"
down_revision: str | Sequence[str] | None = "d7f3b9a2c5e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.alter_column("espaces", "formule", server_default=sa.text("'solo'"))
    op.execute("UPDATE espaces SET formule = 'solo' WHERE formule = 'libre'")


def downgrade() -> None:
    op.alter_column("espaces", "formule", server_default=sa.text("'libre'"))
