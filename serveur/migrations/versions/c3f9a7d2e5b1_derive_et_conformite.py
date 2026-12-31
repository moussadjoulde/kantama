"""dérive et conformité (lot K) : dérives signées par l'agent, rapports de conformité, preuve des avis de sauvegarde

Revision ID: c3f9a7d2e5b1
Revises: b8e3d6a1f5c7
Create Date: 2026-11-18 09:00:00

`derives` : une ligne par dérive constatée par un agent (ouverte puis close), avec les avis signés tels quels (octets +
signature Ed25519 de l'agent) : le central ne peut ni en fabriquer ni en effacer une sans que la vérification le voie.
`rapports_conformite` : les rapports générés (octets exacts du JSON, son SHA-256 inscrit au journal chaîné).
`sauvegardes.preuve` : octets et signature de l'avis d'une opération planifiée (avant : seul son SHA-256 était gardé),
pour que le rapport de conformité prouve aussi les essais de restauration planifiés.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "c3f9a7d2e5b1"
down_revision: str | Sequence[str] | None = "b8e3d6a1f5c7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "derives",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("agent_id", sa.String(24), sa.ForeignKey("agents.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("projet", sa.String(64), nullable=False),
        sa.Column("cle", sa.String(16), nullable=False),
        sa.Column("sujet", sa.String(200), nullable=False),
        sa.Column("controle", sa.String(16), nullable=False),
        sa.Column("gravite", sa.String(8), nullable=False),
        sa.Column("attendu", postgresql.JSONB(), nullable=False),
        sa.Column("observe", postgresql.JSONB(), nullable=False),
        sa.Column("empreinte_observee", sa.String(16), nullable=False),
        sa.Column("detail", sa.String(500), nullable=False),
        sa.Column("depuis", sa.BigInteger(), nullable=False),
        sa.Column("ouverte_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
        sa.Column("etat", sa.String(8), nullable=False),
        sa.Column("close_le", sa.BigInteger(), nullable=True),
        sa.Column("resolution", sa.String(16), nullable=True),
        sa.Column("ordre_id", sa.String(64), nullable=True),
        sa.Column("avis", postgresql.JSONB(), nullable=False),
    )
    op.create_index("uq_derives_ouverte", "derives", ["agent_id", "cle"], unique=True, postgresql_where=sa.text("etat = 'ouverte'"))
    op.create_table(
        "rapports_conformite",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("debut", sa.BigInteger(), nullable=False),
        sa.Column("fin", sa.BigInteger(), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(24), nullable=False),
        sa.Column("cree_par_nom", sa.String(120), nullable=False),
        sa.Column("octets", sa.Text(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("taille", sa.Integer(), nullable=False),
        sa.Column("resume", postgresql.JSONB(), nullable=False),
    )
    op.add_column("sauvegardes", sa.Column("preuve", postgresql.JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("sauvegardes", "preuve")
    op.drop_table("rapports_conformite")
    op.drop_index("uq_derives_ouverte", table_name="derives")
    op.drop_table("derives")
