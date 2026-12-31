"""facturation : abonnements, factures numérotées, paiements revérifiés, webhooks déjà traités

Revision ID: e5a9c3d7b1f4
Revises: d7b3e5f1a9c2
Create Date: 2026-11-16 18:00:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "e5a9c3d7b1f4"
down_revision: str | Sequence[str] | None = "d7b3e5f1a9c2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "abonnements",
        sa.Column("id", sa.String(length=24), nullable=False),
        sa.Column("espace_id", sa.String(length=24), nullable=False),
        sa.Column("formule", sa.String(length=16), nullable=False),
        sa.Column("cycle", sa.String(length=8), nullable=False),
        sa.Column("devise", sa.String(length=3), nullable=False),
        sa.Column("moyen", sa.String(length=16), nullable=False),
        sa.Column("etat", sa.String(length=16), nullable=False),
        sa.Column("periode_debut", sa.BigInteger(), nullable=False),
        sa.Column("periode_fin", sa.BigInteger(), nullable=False),
        sa.Column("membres_factures", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("grace_jusqua", sa.BigInteger(), nullable=True),
        sa.Column("stripe_client", sa.String(length=64), nullable=True),
        sa.Column("stripe_moyen", sa.String(length=64), nullable=True),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
        sa.Column("fin_motif", sa.String(length=120), nullable=True),
        sa.ForeignKeyConstraint(["espace_id"], ["espaces.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("espace_id"),
    )
    op.create_table(
        "factures",
        sa.Column("id", sa.String(length=24), nullable=False),
        sa.Column("espace_id", sa.String(length=24), nullable=False),
        sa.Column("genre", sa.String(length=16), nullable=False),
        sa.Column("numero", sa.String(length=24), nullable=True),
        sa.Column("annee", sa.Integer(), nullable=True),
        sa.Column("rang", sa.Integer(), nullable=True),
        sa.Column("etat", sa.String(length=16), nullable=False),
        sa.Column("formule", sa.String(length=16), nullable=False),
        sa.Column("cycle", sa.String(length=8), nullable=False),
        sa.Column("devise", sa.String(length=3), nullable=False),
        sa.Column("total", sa.BigInteger(), nullable=False),
        sa.Column("periode_debut", sa.BigInteger(), nullable=True),
        sa.Column("periode_fin", sa.BigInteger(), nullable=True),
        sa.Column("lignes", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("membres", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("emetteur", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("client", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("emise_le", sa.BigInteger(), nullable=True),
        sa.Column("payee_le", sa.BigInteger(), nullable=True),
        sa.Column("annulee_le", sa.BigInteger(), nullable=True),
        sa.Column("motif", sa.String(length=200), nullable=True),
        sa.ForeignKeyConstraint(["espace_id"], ["espaces.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("numero"),
        sa.UniqueConstraint("annee", "rang", name="uq_factures_annee_rang"),
    )
    op.create_index(op.f("ix_factures_espace_id"), "factures", ["espace_id"], unique=False)
    op.create_table(
        "paiements",
        sa.Column("id", sa.String(length=24), nullable=False),
        sa.Column("espace_id", sa.String(length=24), nullable=False),
        sa.Column("facture_id", sa.String(length=24), nullable=False),
        sa.Column("prestataire", sa.String(length=16), nullable=False),
        sa.Column("moyen", sa.String(length=16), nullable=False),
        sa.Column("reference", sa.String(length=128), nullable=True),
        sa.Column("intention", sa.String(length=128), nullable=True),
        sa.Column("etat", sa.String(length=16), nullable=False),
        sa.Column("montant", sa.BigInteger(), nullable=False),
        sa.Column("devise", sa.String(length=3), nullable=False),
        sa.Column("recu", sa.BigInteger(), nullable=True),
        sa.Column("statut_prestataire", sa.String(length=40), nullable=True),
        sa.Column("detail", sa.String(length=300), nullable=True),
        sa.Column("hors_session", sa.Boolean(), nullable=False),
        sa.Column("par", sa.String(length=24), nullable=True),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
        sa.Column("verifie_le", sa.BigInteger(), nullable=True),
        sa.ForeignKeyConstraint(["espace_id"], ["espaces.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["facture_id"], ["factures.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("prestataire", "reference", name="uq_paiements_reference"),
    )
    op.create_index(op.f("ix_paiements_espace_id"), "paiements", ["espace_id"], unique=False)
    op.create_index(op.f("ix_paiements_facture_id"), "paiements", ["facture_id"], unique=False)
    op.create_table(
        "evenements_prestataires",
        sa.Column("prestataire", sa.String(length=16), nullable=False),
        sa.Column("evenement_id", sa.String(length=128), nullable=False),
        sa.Column("type", sa.String(length=64), nullable=False),
        sa.Column("recu_le", sa.BigInteger(), nullable=False),
        sa.PrimaryKeyConstraint("prestataire", "evenement_id"),
    )


def downgrade() -> None:
    op.drop_table("evenements_prestataires")
    op.drop_index(op.f("ix_paiements_facture_id"), table_name="paiements")
    op.drop_index(op.f("ix_paiements_espace_id"), table_name="paiements")
    op.drop_table("paiements")
    op.drop_index(op.f("ix_factures_espace_id"), table_name="factures")
    op.drop_table("factures")
    op.drop_table("abonnements")
