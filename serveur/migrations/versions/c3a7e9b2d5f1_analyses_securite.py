"""SecureCode (lot 1) : rapports d'analyse de sécurité envoyés par l'agent

Revision ID: c3a7e9b2d5f1
Revises: b8d4f1a3c7e2
Create Date: 2026-11-24 13:00:00

`securite_analyses` : un rapport par analyse (images des services et code du projet, par Trivy chez l'agent), nettoyé
et borné par le central ; jamais la valeur d'un secret (fichier, ligne et règle seulement).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "c3a7e9b2d5f1"
down_revision: str | Sequence[str] | None = "b8d4f1a3c7e2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "securite_analyses",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False),
        sa.Column("agent_id", sa.String(24), sa.ForeignKey("agents.id", ondelete="CASCADE"), nullable=False),
        sa.Column("projet", sa.String(64), nullable=False),
        sa.Column("recu_le", sa.BigInteger(), nullable=False),
        sa.Column("recu_ms", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("analyse_le", sa.BigInteger(), nullable=False),
        sa.Column("duree_ms", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("declencheur", sa.String(16), nullable=False, server_default="schedule"),
        sa.Column("version", sa.String(40), nullable=False, server_default=""),
        sa.Column("base_le", sa.String(40), nullable=False, server_default=""),
        sa.Column("resume", postgresql.JSONB(), nullable=False, server_default="{}"),
        sa.Column("rapport", postgresql.JSONB(), nullable=False, server_default="{}"),
        sa.Column("erreur", sa.String(400), nullable=True),
    )
    op.create_index("ix_securite_analyses_espace_id", "securite_analyses", ["espace_id"])
    op.create_index("ix_securite_analyses_agent_id", "securite_analyses", ["agent_id"])
    op.create_index("ix_securite_analyses_projet_recu", "securite_analyses", ["espace_id", "projet", "recu_ms"])


def downgrade() -> None:
    op.drop_table("securite_analyses")
