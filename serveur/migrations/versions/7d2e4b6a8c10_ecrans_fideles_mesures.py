"""écrans fidèles : mesures (conteneurs, requêtes, sondes), pause et retrait du projet

Revision ID: 7d2e4b6a8c10
Revises: b7e4d2a9c513
Create Date: 2026-11-13 20:00:00

"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = '7d2e4b6a8c10'
down_revision: str | Sequence[str] | None = 'b7e4d2a9c513'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table('mesures',
    sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
    sa.Column('espace_id', sa.String(length=24), nullable=False),
    sa.Column('agent_id', sa.String(length=24), nullable=False),
    sa.Column('projet', sa.String(length=64), nullable=False),
    sa.Column('cle', sa.String(length=16), nullable=False),
    sa.Column('service', sa.String(length=64), nullable=False),
    sa.Column('env', sa.String(length=32), nullable=False),
    sa.Column('etiquette', sa.String(length=160), nullable=False),
    sa.Column('at', sa.BigInteger(), nullable=False),
    sa.Column('valeur', sa.Float(), nullable=False),
    sa.ForeignKeyConstraint(['espace_id'], ['espaces.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('ix_mesures_projet_at', 'mesures', ['espace_id', 'projet', 'at'], unique=False)
    op.add_column('projets', sa.Column('en_pause', sa.Boolean(), server_default=sa.text('false'), nullable=False))
    op.add_column('projets', sa.Column('retire_le', sa.BigInteger(), nullable=True))


def downgrade() -> None:
    op.drop_column('projets', 'retire_le')
    op.drop_column('projets', 'en_pause')
    op.drop_index('ix_mesures_projet_at', table_name='mesures')
    op.drop_table('mesures')
