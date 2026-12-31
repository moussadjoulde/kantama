"""codes de secours (planche v8 : C:appareils, C:connexion « Appareil perdu ? »)

Revision ID: b7e4d2a9c513
Revises: 6c1f0a2b9d37
Create Date: 2026-11-13 21:00:00

"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = 'b7e4d2a9c513'
down_revision: str | Sequence[str] | None = '6c1f0a2b9d37'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table('codes_secours',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('utilisateur_id', sa.String(length=24), nullable=False),
    sa.Column('code_sha256', sa.LargeBinary(length=32), nullable=False),
    sa.Column('rang', sa.Integer(), nullable=False),
    sa.Column('cree_le', sa.BigInteger(), nullable=False),
    sa.Column('utilise_le', sa.BigInteger(), nullable=True),
    sa.ForeignKeyConstraint(['utilisateur_id'], ['utilisateurs.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('code_sha256')
    )
    op.create_index(op.f('ix_codes_secours_utilisateur_id'), 'codes_secours', ['utilisateur_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_codes_secours_utilisateur_id'), table_name='codes_secours')
    op.drop_table('codes_secours')
