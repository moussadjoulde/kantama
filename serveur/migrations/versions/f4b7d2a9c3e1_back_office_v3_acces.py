"""Back-office V3 : historique des connexions, sessions situées (IP, navigateur, dernière activité), passkey désactivée
par l'exploitant, nouvel enrôlement exigé, webhook désactivé, blocages d'adresses IP, notes et étiquettes du support.

Migration ADDITIVE (aucune colonne ni table retirée). Elle pose le réglage « suivi_acces_depuis » : les connexions et
les adresses ne sont connues qu'à partir de cette date, rien n'est reconstitué.

Revision ID: f4b7d2a9c3e1
Revises: e8a3c6f1d2b9
"""

import time
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "f4b7d2a9c3e1"
down_revision: str | None = "e8a3c6f1d2b9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("utilisateurs", sa.Column("reenrolement_le", sa.BigInteger(), nullable=True))
    op.add_column("passkeys", sa.Column("desactivee_le", sa.BigInteger(), nullable=True))
    op.add_column("passkeys", sa.Column("desactivee_motif", sa.String(length=200), nullable=True))
    op.add_column("sessions", sa.Column("ip", sa.String(length=64), nullable=True))
    op.add_column("sessions", sa.Column("navigateur", sa.String(length=200), nullable=True))
    op.add_column("sessions", sa.Column("vu_le", sa.BigInteger(), nullable=True))
    op.add_column("webhooks", sa.Column("desactive_le", sa.BigInteger(), nullable=True))
    op.create_table(
        "connexions",
        sa.Column("id", sa.BigInteger(), sa.Identity(), primary_key=True),
        sa.Column("at", sa.BigInteger(), nullable=False, index=True),
        sa.Column("utilisateur_id", sa.String(length=24), sa.ForeignKey("utilisateurs.id", ondelete="SET NULL"), nullable=True, index=True),
        sa.Column("espace_id", sa.String(length=24), sa.ForeignKey("espaces.id", ondelete="SET NULL"), nullable=True, index=True),
        sa.Column("ip", sa.String(length=64), nullable=True, index=True),
        sa.Column("navigateur", sa.String(length=200), nullable=True),
        sa.Column("methode", sa.String(length=16), nullable=False),
        sa.Column("succes", sa.Boolean(), nullable=False),
        sa.Column("raison", sa.String(length=64), nullable=True),
    )
    op.create_table(
        "blocages_ip",
        sa.Column("id", sa.String(length=24), primary_key=True),
        sa.Column("plage", sa.String(length=64), nullable=False),
        sa.Column("motif", sa.String(length=200), nullable=False),
        sa.Column("agents", sa.Boolean(), server_default=sa.text("false"), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
        sa.Column("fin_le", sa.BigInteger(), nullable=True),
        sa.Column("retire_le", sa.BigInteger(), nullable=True),
        sa.Column("refus", sa.BigInteger(), server_default=sa.text("0"), nullable=False),
    )
    op.create_table(
        "notes_operateur",
        sa.Column("id", sa.String(length=24), primary_key=True),
        sa.Column("cible_type", sa.String(length=12), nullable=False),
        sa.Column("cible_id", sa.String(length=24), nullable=False, index=True),
        sa.Column("texte", sa.String(length=2000), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
    )
    op.create_table(
        "etiquettes_operateur",
        sa.Column("cible_type", sa.String(length=12), primary_key=True),
        sa.Column("cible_id", sa.String(length=24), primary_key=True),
        sa.Column("etiquette", sa.String(length=32), primary_key=True),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
    )
    reglages = sa.table("reglages_plateforme", sa.column("cle", sa.String), sa.column("valeur", postgresql.JSONB), sa.column("maj_le", sa.BigInteger))
    t = int(time.time())
    op.bulk_insert(reglages, [{"cle": "suivi_acces_depuis", "valeur": {"v": t}, "maj_le": t}])


def downgrade() -> None:
    op.execute("DELETE FROM reglages_plateforme WHERE cle = 'suivi_acces_depuis'")
    op.drop_table("etiquettes_operateur")
    op.drop_table("notes_operateur")
    op.drop_table("blocages_ip")
    op.drop_table("connexions")
    op.drop_column("webhooks", "desactive_le")
    op.drop_column("sessions", "vu_le")
    op.drop_column("sessions", "navigateur")
    op.drop_column("sessions", "ip")
    op.drop_column("passkeys", "desactivee_motif")
    op.drop_column("passkeys", "desactivee_le")
    op.drop_column("utilisateurs", "reenrolement_le")
