"""Back-office V2 : forfaits sur mesure et versions, contrats, dérogations, codes promo, avoirs, invitation du
propriétaire, équipe d'opérateurs.

Revision ID: e8a3c6f1d2b9
Revises: d5f2b8c1e7a3
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "e8a3c6f1d2b9"
down_revision: str | None = "d5f2b8c1e7a3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("espaces", sa.Column("contrat", postgresql.JSONB(), nullable=True))
    op.add_column("espaces", sa.Column("derogations", postgresql.JSONB(), nullable=True))
    op.add_column("invitations", sa.Column("proprietaire", sa.Boolean(), server_default=sa.text("false"), nullable=False))
    op.add_column("invitations", sa.Column("email_prevu", sa.String(length=254), nullable=True))
    op.add_column("factures", sa.Column("avoir_de", sa.String(length=24), nullable=True))
    op.create_table(
        "forfaits",
        sa.Column("id", sa.String(length=24), primary_key=True),
        sa.Column("nom", sa.String(length=48), nullable=False, unique=True),
        sa.Column("libelle", sa.String(length=80), nullable=False),
        sa.Column("base", sa.String(length=16), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("droits", postgresql.JSONB(), nullable=False),
        sa.Column("prix", sa.BigInteger(), nullable=False),
        sa.Column("devise", sa.String(length=3), nullable=False),
        sa.Column("periode", sa.String(length=8), nullable=False),
        sa.Column("mode", sa.String(length=16), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
        sa.Column("archive_le", sa.BigInteger(), nullable=True),
    )
    op.create_table(
        "forfaits_versions",
        sa.Column("forfait_id", sa.String(length=24), sa.ForeignKey("forfaits.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("version", sa.Integer(), primary_key=True),
        sa.Column("libelle", sa.String(length=80), nullable=False),
        sa.Column("base", sa.String(length=16), nullable=False),
        sa.Column("droits", postgresql.JSONB(), nullable=False),
        sa.Column("prix", sa.BigInteger(), nullable=False),
        sa.Column("devise", sa.String(length=3), nullable=False),
        sa.Column("periode", sa.String(length=8), nullable=False),
        sa.Column("mode", sa.String(length=16), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
    )
    op.create_table(
        "contrats",
        sa.Column("id", sa.String(length=24), primary_key=True),
        sa.Column("espace_id", sa.String(length=24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("forfait_id", sa.String(length=24), sa.ForeignKey("forfaits.id", ondelete="RESTRICT"), nullable=False, index=True),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("debut", sa.BigInteger(), nullable=False),
        sa.Column("fin", sa.BigInteger(), nullable=True),
        sa.Column("renouvellement", sa.Boolean(), nullable=False),
        sa.Column("retour", sa.String(length=16), nullable=False),
        sa.Column("reference", sa.String(length=80), nullable=True),
        sa.Column("notes", sa.String(length=500), nullable=True),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
        sa.Column("termine_le", sa.BigInteger(), nullable=True),
        sa.Column("termine_par", sa.String(length=24), nullable=True),
    )
    op.create_table(
        "codes_promo",
        sa.Column("code", sa.String(length=32), primary_key=True),
        sa.Column("genre", sa.String(length=12), nullable=False),
        sa.Column("valeur", sa.BigInteger(), nullable=False),
        sa.Column("devise", sa.String(length=3), nullable=True),
        sa.Column("debut", sa.BigInteger(), nullable=True),
        sa.Column("fin", sa.BigInteger(), nullable=True),
        sa.Column("usages_max", sa.Integer(), nullable=True),
        sa.Column("usages", sa.Integer(), nullable=False),
        sa.Column("formules", postgresql.JSONB(), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
        sa.Column("archive_le", sa.BigInteger(), nullable=True),
    )
    op.create_table(
        "operateurs",
        sa.Column("utilisateur_id", sa.String(length=24), sa.ForeignKey("utilisateurs.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("role", sa.String(length=16), nullable=False),
        sa.Column("ajoute_le", sa.BigInteger(), nullable=False),
        sa.Column("ajoute_par", sa.String(length=24), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("operateurs")
    op.drop_table("codes_promo")
    op.drop_table("contrats")
    op.drop_table("forfaits_versions")
    op.drop_table("forfaits")
    op.drop_column("factures", "avoir_de")
    op.drop_column("invitations", "email_prevu")
    op.drop_column("invitations", "proprietaire")
    op.drop_column("espaces", "derogations")
    op.drop_column("espaces", "contrat")
