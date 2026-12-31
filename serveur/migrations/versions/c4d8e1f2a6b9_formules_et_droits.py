"""formules et droits : formule de l'espace, essai Équipe, changement programmé, projets en attente de place

Revision ID: c4d8e1f2a6b9
Revises: 9e4a1c7b3d25
Create Date: 2026-11-15 18:00:00

"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = 'c4d8e1f2a6b9'
down_revision: str | Sequence[str] | None = '9e4a1c7b3d25'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Tout espace existant devient Solo (défaut) : rien n'est supprimé ; ce qui dépasse est seulement signalé.
    op.add_column('espaces', sa.Column('formule', sa.String(length=16), server_default=sa.text("'solo'"), nullable=False))
    op.add_column('espaces', sa.Column('formule_origine', sa.String(length=16), server_default=sa.text("'defaut'"), nullable=False))
    op.add_column('espaces', sa.Column('formule_depuis', sa.BigInteger(), nullable=True))
    op.add_column('espaces', sa.Column('essai_debut_le', sa.BigInteger(), nullable=True))
    op.add_column('espaces', sa.Column('essai_fin_le', sa.BigInteger(), nullable=True))
    op.add_column('espaces', sa.Column('periode_payee_jusqua', sa.BigInteger(), nullable=True))
    op.add_column('espaces', sa.Column('formule_suivante', sa.String(length=16), nullable=True))
    op.add_column('espaces', sa.Column('formule_suivante_le', sa.BigInteger(), nullable=True))
    op.add_column('espaces', sa.Column('avis_formule', postgresql.JSONB(astext_type=sa.Text()), nullable=True))
    op.add_column('projets', sa.Column('en_attente_le', sa.BigInteger(), nullable=True))


def downgrade() -> None:
    op.drop_column('projets', 'en_attente_le')
    for c in ('avis_formule', 'formule_suivante_le', 'formule_suivante', 'periode_payee_jusqua', 'essai_fin_le', 'essai_debut_le', 'formule_depuis', 'formule_origine', 'formule'):
        op.drop_column('espaces', c)
