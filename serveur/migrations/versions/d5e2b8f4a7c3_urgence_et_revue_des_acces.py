"""accès d'urgence et revue des accès (lot L) : revue après coup d'un ordre d'urgence, campagnes de revue des accès

Revision ID: d5e2b8f4a7c3
Revises: c3f9a7d2e5b1
Create Date: 2026-11-19 09:00:00

`ordres.urgence_revue` : la revue obligatoire d'un ordre d'urgence, après coup ({par, nom, at, commentaire}) ; l'ordre
d'urgence lui-même se lit dans ses octets signés (champ `emergency`), sans colonne.
`espaces.revue_acces` : réglages de la revue des accès de l'espace (périodicité, durée, seuils d'inactivité).
`revues_acces` : une campagne (ouverture, échéance, clôture), avec le rapport de revue (octets exacts, SHA-256) et la
confirmation par passkey du gestionnaire qui l'a close.
`revues_acces_elements` : chaque élément revu (rôle, passkey, jeton d'assistant, jeton SCIM), ses signalements et la
décision (confirmé ou retiré), qui ne retire jamais rien de la confiance d'un agent sans ordre signé.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "d5e2b8f4a7c3"
down_revision: str | Sequence[str] | None = "c3f9a7d2e5b1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("ordres", sa.Column("urgence_revue", postgresql.JSONB(), nullable=True))
    op.add_column("espaces", sa.Column("revue_acces", postgresql.JSONB(), nullable=True))
    op.create_table(
        "revues_acces",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("ouverte_le", sa.BigInteger(), nullable=False),
        sa.Column("echeance", sa.BigInteger(), nullable=False),
        sa.Column("ouverte_par", sa.String(24), nullable=True),
        sa.Column("ouverte_par_nom", sa.String(120), nullable=False),
        sa.Column("statut", sa.String(12), nullable=False),
        sa.Column("en_retard_le", sa.BigInteger(), nullable=True),
        sa.Column("close_le", sa.BigInteger(), nullable=True),
        sa.Column("close_par", sa.String(24), nullable=True),
        sa.Column("close_par_nom", sa.String(120), nullable=True),
        sa.Column("rapport", sa.Text(), nullable=True),
        sa.Column("rapport_sha256", sa.String(64), nullable=True),
        sa.Column("confirmation", postgresql.JSONB(), nullable=True),
        sa.Column("resume", postgresql.JSONB(), nullable=False),
    )
    op.create_index("uq_revues_acces_en_cours", "revues_acces", ["espace_id"], unique=True, postgresql_where=sa.text("statut = 'en_cours'"))
    op.create_table(
        "revues_acces_elements",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("revue_id", sa.String(24), sa.ForeignKey("revues_acces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("membre_id", sa.String(24), nullable=True),
        sa.Column("membre_nom", sa.String(120), nullable=False),
        sa.Column("genre", sa.String(12), nullable=False),
        sa.Column("cible", sa.String(512), nullable=False),
        sa.Column("libelle", sa.String(200), nullable=False),
        sa.Column("detail", postgresql.JSONB(), nullable=False),
        sa.Column("signalements", postgresql.JSONB(), nullable=False),
        sa.Column("decision", sa.String(12), nullable=True),
        sa.Column("decide_par", sa.String(24), nullable=True),
        sa.Column("decide_par_nom", sa.String(120), nullable=True),
        sa.Column("decide_le", sa.BigInteger(), nullable=True),
        sa.Column("non_revu_le", sa.BigInteger(), nullable=True),
        sa.Column("suite", postgresql.JSONB(), nullable=True),
    )


def downgrade() -> None:
    op.drop_table("revues_acces_elements")
    op.drop_index("uq_revues_acces_en_cours", table_name="revues_acces")
    op.drop_table("revues_acces")
    op.drop_column("espaces", "revue_acces")
    op.drop_column("ordres", "urgence_revue")
