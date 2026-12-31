"""app mobile : liaison du téléphone, jetons de notification, refus d'un ordre, passkey suspendue

Revision ID: 9e4a1c7b3d25
Revises: 7d2e4b6a8c10
Create Date: 2026-11-15 10:00:00

"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = '9e4a1c7b3d25'
down_revision: str | Sequence[str] | None = '7d2e4b6a8c10'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table('liaisons',
    sa.Column('id', sa.String(length=24), nullable=False),
    sa.Column('espace_id', sa.String(length=24), nullable=False),
    sa.Column('utilisateur_id', sa.String(length=24), nullable=False),
    sa.Column('ticket_sha256', sa.LargeBinary(length=32), nullable=False),
    sa.Column('etat', sa.String(length=12), nullable=False),
    sa.Column('cree_le', sa.BigInteger(), nullable=False),
    sa.Column('expire_le', sa.BigInteger(), nullable=False),
    sa.Column('secret_sha256', sa.LargeBinary(length=32), nullable=True),
    sa.Column('libelle', sa.String(length=120), nullable=True),
    sa.Column('plateforme', sa.String(length=8), nullable=True),
    sa.Column('code', sa.String(length=8), nullable=True),
    sa.Column('scannee_le', sa.BigInteger(), nullable=True),
    sa.Column('approuvee_par', sa.String(length=120), nullable=True),
    sa.Column('defi_id', sa.String(length=32), nullable=True),
    sa.Column('passkey_id', sa.String(length=512), nullable=True),
    sa.ForeignKeyConstraint(['espace_id'], ['espaces.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['utilisateur_id'], ['utilisateurs.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('ticket_sha256')
    )
    op.create_index(op.f('ix_liaisons_espace_id'), 'liaisons', ['espace_id'], unique=False)
    op.create_table('appareils_push',
    sa.Column('passkey_id', sa.String(length=512), nullable=False),
    sa.Column('utilisateur_id', sa.String(length=24), nullable=False),
    sa.Column('jeton', sa.String(length=200), nullable=False),
    sa.Column('plateforme', sa.String(length=8), nullable=False),
    sa.Column('cree_le', sa.BigInteger(), nullable=False),
    sa.Column('maj_le', sa.BigInteger(), nullable=False),
    sa.ForeignKeyConstraint(['passkey_id'], ['passkeys.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['utilisateur_id'], ['utilisateurs.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('passkey_id'),
    sa.UniqueConstraint('jeton')
    )
    op.create_index(op.f('ix_appareils_push_utilisateur_id'), 'appareils_push', ['utilisateur_id'], unique=False)
    op.add_column('passkeys', sa.Column('suspendue_le', sa.BigInteger(), nullable=True))
    op.add_column('ordres', sa.Column('refus', postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    op.drop_column('ordres', 'refus')
    op.drop_column('passkeys', 'suspendue_le')
    op.drop_index(op.f('ix_appareils_push_utilisateur_id'), table_name='appareils_push')
    op.drop_table('appareils_push')
    op.drop_index(op.f('ix_liaisons_espace_id'), table_name='liaisons')
    op.drop_table('liaisons')
