"""domaine et marque personnalisés (lot E) : domaine vérifié par espace, marque, RP ID des passkeys, hôte des sessions

Revision ID: a7d3f9b2c6e1
Revises: f2c8a4e6b0d3
Create Date: 2026-11-17 01:00:00

Rien n'est réécrit : les passkeys et les sessions existantes restent sur le RP ID principal (NULL).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "a7d3f9b2c6e1"
down_revision: str | Sequence[str] | None = "f2c8a4e6b0d3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("passkeys", sa.Column("rp_id", sa.String(length=253), nullable=True))
    op.add_column("sessions", sa.Column("hote", sa.String(length=253), nullable=True))
    op.create_table(
        "domaines",
        sa.Column("id", sa.String(length=24), primary_key=True),
        sa.Column("espace_id", sa.String(length=24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, unique=True),
        sa.Column("nom", sa.String(length=253), nullable=False),
        sa.Column("jeton", sa.String(length=64), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
        sa.Column("verifie_le", sa.BigInteger(), nullable=True),
        sa.Column("verification", postgresql.JSONB(), nullable=True),
        sa.Column("actif_le", sa.BigInteger(), nullable=True),
        sa.Column("actif_par", sa.String(length=24), nullable=True),
    )
    op.create_index("ix_domaines_nom", "domaines", ["nom"])
    op.create_index("ix_domaines_nom_verifie", "domaines", ["nom"], unique=True, postgresql_where=sa.text("verifie_le IS NOT NULL"))
    op.create_table(
        "marques",
        sa.Column("espace_id", sa.String(length=24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("nom", sa.String(length=40), nullable=True),
        sa.Column("couleur", sa.String(length=7), nullable=True),
        sa.Column("logo", sa.LargeBinary(), nullable=True),
        sa.Column("logo_type", sa.String(length=32), nullable=True),
        sa.Column("logo_sha256", sa.String(length=64), nullable=True),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_par", sa.String(length=24), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("marques")
    op.drop_index("ix_domaines_nom_verifie", table_name="domaines")
    op.drop_index("ix_domaines_nom", table_name="domaines")
    op.drop_table("domaines")
    op.drop_column("sessions", "hote")
    op.drop_column("passkeys", "rp_id")
