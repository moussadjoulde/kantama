"""lot 6 couts consolides (saisis et releves par les connecteurs)

Revision ID: 6c1f0a2b9d37
Revises: 6a1c0e3d9b72
Create Date: 2026-11-13 14:00:00

"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '6c1f0a2b9d37'
down_revision: str | Sequence[str] | None = '6a1c0e3d9b72'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table('couts_saisis',
    sa.Column('id', sa.String(length=24), nullable=False),
    sa.Column('espace_id', sa.String(length=24), nullable=False),
    sa.Column('projet', sa.String(length=64), nullable=False),
    sa.Column('plateforme', sa.String(length=24), nullable=False),
    sa.Column('libelle', sa.String(length=80), nullable=False),
    sa.Column('montant', sa.Numeric(precision=14, scale=2), nullable=False),
    sa.Column('devise', sa.String(length=8), nullable=False),
    sa.Column('depuis', sa.String(length=7), nullable=False),
    sa.Column('jusqua', sa.String(length=7), nullable=True),
    sa.Column('cree_par', sa.String(length=24), nullable=False),
    sa.Column('cree_le', sa.BigInteger(), nullable=False),
    sa.ForeignKeyConstraint(['espace_id'], ['espaces.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index(op.f('ix_couts_saisis_espace_id'), 'couts_saisis', ['espace_id'], unique=False)
    op.create_table('couts_releves',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('espace_id', sa.String(length=24), nullable=False),
    sa.Column('projet', sa.String(length=64), nullable=False),
    sa.Column('connecteur', sa.String(length=32), nullable=False),
    sa.Column('fournisseur', sa.String(length=16), nullable=False),
    sa.Column('mois', sa.String(length=7), nullable=False),
    sa.Column('devise', sa.String(length=8), nullable=False),
    sa.Column('montant', sa.Numeric(precision=14, scale=2), nullable=False),
    sa.Column('detail', sa.String(length=200), nullable=False),
    sa.Column('releve_le', sa.BigInteger(), nullable=False),
    sa.ForeignKeyConstraint(['espace_id'], ['espaces.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('espace_id', 'projet', 'connecteur', 'mois', 'devise')
    )
    op.create_index(op.f('ix_couts_releves_espace_id'), 'couts_releves', ['espace_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_couts_releves_espace_id'), table_name='couts_releves')
    op.drop_table('couts_releves')
    op.drop_index(op.f('ix_couts_saisis_espace_id'), table_name='couts_saisis')
    op.drop_table('couts_saisis')
