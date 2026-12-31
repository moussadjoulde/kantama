"""lot 6 serveur MCP : jetons d'accès des assistants, ordres préparés par un assistant

Revision ID: 6a1c0e3d9b72
Revises: 0b8f2477835d
Create Date: 2026-11-13 18:00:00.000000

"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '6a1c0e3d9b72'
down_revision: str | Sequence[str] | None = '0b8f2477835d'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table('jetons_mcp',
    sa.Column('id', sa.String(length=24), nullable=False),
    sa.Column('espace_id', sa.String(length=24), nullable=False),
    sa.Column('utilisateur_id', sa.String(length=24), nullable=False),
    sa.Column('nom', sa.String(length=60), nullable=False),
    sa.Column('portee', sa.String(length=12), nullable=False),
    sa.Column('jeton_sha256', sa.LargeBinary(length=32), nullable=False),
    sa.Column('debut', sa.String(length=16), nullable=False),
    sa.Column('cree_le', sa.BigInteger(), nullable=False),
    sa.Column('expire_le', sa.BigInteger(), nullable=False),
    sa.Column('revoque_le', sa.BigInteger(), nullable=True),
    sa.Column('revoque_par', sa.String(length=24), nullable=True),
    sa.Column('utilise_le', sa.BigInteger(), nullable=True),
    sa.Column('appels', sa.BigInteger(), server_default=sa.text('0'), nullable=False),
    sa.ForeignKeyConstraint(['espace_id'], ['espaces.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['utilisateur_id'], ['utilisateurs.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('jeton_sha256')
    )
    op.create_index(op.f('ix_jetons_mcp_espace_id'), 'jetons_mcp', ['espace_id'], unique=False)
    op.create_index(op.f('ix_jetons_mcp_utilisateur_id'), 'jetons_mcp', ['utilisateur_id'], unique=False)
    op.add_column('ordres', sa.Column('assistant', postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('ordres', 'assistant')
    op.drop_index(op.f('ix_jetons_mcp_utilisateur_id'), table_name='jetons_mcp')
    op.drop_index(op.f('ix_jetons_mcp_espace_id'), table_name='jetons_mcp')
    op.drop_table('jetons_mcp')
