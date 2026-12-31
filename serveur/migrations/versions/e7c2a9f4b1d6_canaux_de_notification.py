"""canaux de notification sortante (lot N4) : Telegram, Slack, Discord, webhook générique

Revision ID: e7c2a9f4b1d6
Revises: d4b9f2e6a8c3
Create Date: 2026-11-18 14:00:00

`canaux` : un canal par ligne ; l'adresse (jeton du bot, URL du webhook, secret de signature) est chiffrée par le central
(AES-256-GCM, KANTAMA_CANAUX_CLE) ; seule une forme masquée est lisible.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "e7c2a9f4b1d6"
down_revision: str | Sequence[str] | None = "d4b9f2e6a8c3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "canaux",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("type", sa.String(16), nullable=False),
        sa.Column("libelle", sa.String(80), nullable=False),
        sa.Column("cible", sa.LargeBinary(), nullable=False),
        sa.Column("cible_masquee", sa.String(160), nullable=False),
        sa.Column("projets", postgresql.JSONB(), nullable=False, server_default="[]"),
        sa.Column("gravite_min", sa.String(8), nullable=False),
        sa.Column("resolues", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("actif", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("cree_par", sa.String(24), nullable=False),
        sa.Column("dernier_envoi", sa.BigInteger(), nullable=True),
        sa.Column("dernier_ok", sa.Boolean(), nullable=True),
        sa.Column("derniere_erreur", sa.String(300), nullable=True),
    )


def downgrade() -> None:
    op.drop_table("canaux")
