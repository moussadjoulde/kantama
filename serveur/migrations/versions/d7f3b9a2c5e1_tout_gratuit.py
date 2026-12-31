"""tout gratuit (D411) : formule unique « Libre »

Revision ID: d7f3b9a2c5e1
Revises: c4a9e2d7b1f3
Create Date: 2026-12-31 12:00:00

Les espaces passent en « libre », sans essai ni changement programmé ; les projets gardés en attente faute de place
sont admis. Les tables de facturation (abonnements, paiements, factures, forfaits, contrats, codes promo) restent en
base, non lues : rien n'est effacé.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "d7f3b9a2c5e1"
down_revision: str | Sequence[str] | None = "c4a9e2d7b1f3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.alter_column("espaces", "formule", server_default=sa.text("'libre'"))
    op.execute(
        "UPDATE espaces SET formule = 'libre', formule_origine = 'defaut', formule_suivante = NULL, formule_suivante_le = NULL, "
        "avis_formule = NULL, essai_fin_le = CASE WHEN essai_fin_le IS NOT NULL AND essai_fin_le > extract(epoch FROM now()) "
        "THEN extract(epoch FROM now())::bigint ELSE essai_fin_le END"
    )
    op.execute("UPDATE projets SET en_attente_le = NULL WHERE en_attente_le IS NOT NULL AND retire_le IS NULL")


def downgrade() -> None:
    op.alter_column("espaces", "formule", server_default=sa.text("'solo'"))
    op.execute("UPDATE espaces SET formule = 'solo' WHERE formule = 'libre'")
