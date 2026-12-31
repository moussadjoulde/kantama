"""authentification unique (lot F) : fournisseur OIDC par espace, identité SSO des membres, passkeys en attente

Revision ID: b3e8c1d5f7a2
Revises: a7d3f9b2c6e1
Create Date: 2026-11-17 12:00:00

Rien n'est réécrit : les membres existants n'ont pas d'identité SSO (rattachée à leur première connexion par SSO),
les passkeys existantes ne sont pas en attente.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "b3e8c1d5f7a2"
down_revision: str | Sequence[str] | None = "a7d3f9b2c6e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("utilisateurs", sa.Column("sso_emetteur", sa.String(length=512), nullable=True))
    op.add_column("utilisateurs", sa.Column("sso_sub", sa.String(length=255), nullable=True))
    op.create_index("uq_utilisateurs_sso", "utilisateurs", ["sso_emetteur", "sso_sub"], unique=True, postgresql_where=sa.text("sso_sub IS NOT NULL"))
    op.add_column("passkeys", sa.Column("en_attente_le", sa.BigInteger(), nullable=True))
    op.add_column("passkeys", sa.Column("code_approbation", sa.String(length=8), nullable=True))
    op.create_table(
        "sso_fournisseurs",
        sa.Column("espace_id", sa.String(length=24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("nom", sa.String(length=60), nullable=False),
        sa.Column("emetteur", sa.String(length=512), nullable=False),
        sa.Column("client_id", sa.String(length=255), nullable=False),
        sa.Column("secret_chiffre", sa.LargeBinary(), nullable=True),
        sa.Column("domaines", postgresql.JSONB(), nullable=False),
        sa.Column("actif", sa.Boolean(), nullable=False),
        sa.Column("obligatoire", sa.Boolean(), nullable=False),
        sa.Column("provisionnement", sa.Boolean(), nullable=False),
        sa.Column("session_duree_s", sa.Integer(), nullable=False),
        sa.Column("decouverte", postgresql.JSONB(), nullable=False),
        sa.Column("empreinte", sa.String(length=64), nullable=False),
        sa.Column("teste_le", sa.BigInteger(), nullable=True),
        sa.Column("test", postgresql.JSONB(), nullable=True),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_par", sa.String(length=24), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("sso_fournisseurs")
    op.drop_column("passkeys", "code_approbation")
    op.drop_column("passkeys", "en_attente_le")
    op.drop_index("uq_utilisateurs_sso", table_name="utilisateurs")
    op.drop_column("utilisateurs", "sso_sub")
    op.drop_column("utilisateurs", "sso_emetteur")
