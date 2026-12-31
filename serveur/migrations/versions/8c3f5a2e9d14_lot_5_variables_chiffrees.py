"""lot 5 variables chiffrees de bout en bout

Revision ID: 8c3f5a2e9d14
Revises: 1fb1b2f7bfe0
Create Date: 2026-11-13 18:00:00.000000

"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '8c3f5a2e9d14'
down_revision: str | Sequence[str] | None = '1fb1b2f7bfe0'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('agents', sa.Column('cle_chiffrement', postgresql.JSONB(astext_type=sa.Text()), nullable=True))
    op.create_table('lots_variables',
    sa.Column('ordre_id', sa.String(length=64), nullable=False),
    sa.Column('espace_id', sa.String(length=24), nullable=False),
    sa.Column('projet', sa.String(length=64), nullable=False),
    sa.Column('env', sa.String(length=32), nullable=False),
    sa.Column('service', sa.String(length=64), nullable=False),
    sa.Column('octets', sa.Text(), nullable=False),
    sa.Column('sha256', sa.String(length=64), nullable=False),
    sa.Column('changements', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
    sa.Column('key_id', sa.String(length=16), nullable=False),
    sa.Column('base', sa.Integer(), nullable=False),
    sa.Column('cree_par', sa.String(length=24), nullable=False),
    sa.Column('cree_le', sa.BigInteger(), nullable=False),
    sa.Column('applique_le', sa.BigInteger(), nullable=True),
    sa.ForeignKeyConstraint(['espace_id'], ['espaces.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['ordre_id'], ['ordres.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('ordre_id')
    )
    op.create_index(op.f('ix_lots_variables_espace_id'), 'lots_variables', ['espace_id'], unique=False)
    op.create_table('variables',
    sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
    sa.Column('espace_id', sa.String(length=24), nullable=False),
    sa.Column('projet', sa.String(length=64), nullable=False),
    sa.Column('env', sa.String(length=32), nullable=False),
    sa.Column('service', sa.String(length=64), nullable=False),
    sa.Column('nom', sa.String(length=128), nullable=False),
    sa.Column('version', sa.Integer(), nullable=False),
    sa.Column('chiffre', sa.Text(), nullable=False),
    sa.Column('key_id', sa.String(length=16), nullable=False),
    sa.Column('maj_le', sa.BigInteger(), nullable=False),
    sa.Column('maj_par', sa.String(length=24), nullable=False),
    sa.Column('ordre_id', sa.String(length=64), nullable=False),
    sa.ForeignKeyConstraint(['espace_id'], ['espaces.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('espace_id', 'projet', 'env', 'service', 'nom')
    )
    op.create_index(op.f('ix_variables_espace_id'), 'variables', ['espace_id'], unique=False)


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index(op.f('ix_variables_espace_id'), table_name='variables')
    op.drop_table('variables')
    op.drop_index(op.f('ix_lots_variables_espace_id'), table_name='lots_variables')
    op.drop_table('lots_variables')
    op.drop_column('agents', 'cle_chiffrement')
