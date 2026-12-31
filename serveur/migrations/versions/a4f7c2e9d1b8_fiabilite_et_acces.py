"""fiabilité et accès (lot H) : file d'envoi des agents, SCIM, SMS d'alerte

Revision ID: a4f7c2e9d1b8
Revises: c9d4f1a7e3b6
Create Date: 2026-11-17 22:00:00

Rien n'est réécrit : un agent sans file numérotée est traité comme avant ; aucun membre n'est suspendu ; aucune
préférence d'alerte n'est posée (push par défaut, SMS jamais sans numéro vérifié).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "a4f7c2e9d1b8"
down_revision: str | Sequence[str] | None = "c9d4f1a7e3b6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("agents", sa.Column("file_epoque", sa.String(32), nullable=True))
    op.add_column("agents", sa.Column("file_dernier", sa.BigInteger(), nullable=True))
    op.add_column("agents", sa.Column("file_etat", postgresql.JSONB(), nullable=True))
    op.add_column("utilisateurs", sa.Column("scim_externe", sa.String(255), nullable=True))
    op.add_column("utilisateurs", sa.Column("scim_le", sa.BigInteger(), nullable=True))
    op.add_column("utilisateurs", sa.Column("suspendu_le", sa.BigInteger(), nullable=True))
    op.add_column("utilisateurs", sa.Column("alertes", postgresql.JSONB(), nullable=True))
    op.add_column("utilisateurs", sa.Column("telephone", sa.String(20), nullable=True))
    op.add_column("utilisateurs", sa.Column("telephone_verifie_le", sa.BigInteger(), nullable=True))
    op.create_table(
        "scim_jetons",
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("jeton_sha256", sa.LargeBinary(32), nullable=False, unique=True),
        sa.Column("debut", sa.String(16), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(24), nullable=False),
        sa.Column("utilise_le", sa.BigInteger(), nullable=True),
    )
    op.create_table(
        "scim_appels",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False),
        sa.Column("at", sa.BigInteger(), nullable=False),
        sa.Column("methode", sa.String(8), nullable=False),
        sa.Column("chemin", sa.String(200), nullable=False),
        sa.Column("statut", sa.Integer(), nullable=False),
        sa.Column("resume", sa.String(300), nullable=False),
    )
    op.create_index("ix_scim_appels_espace_id", "scim_appels", ["espace_id"])
    op.create_table(
        "sms_envois",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False),
        sa.Column("utilisateur_id", sa.String(24), sa.ForeignKey("utilisateurs.id", ondelete="CASCADE"), nullable=False),
        sa.Column("at", sa.BigInteger(), nullable=False),
        sa.Column("genre", sa.String(12), nullable=False),
        sa.Column("statut", sa.String(12), nullable=False),
        sa.Column("alerte_id", sa.String(24), nullable=True),
        sa.Column("numero", sa.String(20), nullable=False),
        sa.Column("reference", sa.String(64), nullable=True),
        sa.Column("detail", sa.String(200), nullable=True),
    )
    op.create_index("ix_sms_envois_espace_id", "sms_envois", ["espace_id"])
    op.create_index("ix_sms_envois_utilisateur_id", "sms_envois", ["utilisateur_id"])
    op.create_index("ix_sms_envois_at", "sms_envois", ["at"])


def downgrade() -> None:
    op.drop_table("sms_envois")
    op.drop_table("scim_appels")
    op.drop_table("scim_jetons")
    for c in ("telephone_verifie_le", "telephone", "alertes", "suspendu_le", "scim_le", "scim_externe"):
        op.drop_column("utilisateurs", c)
    for c in ("file_etat", "file_dernier", "file_epoque"):
        op.drop_column("agents", c)
