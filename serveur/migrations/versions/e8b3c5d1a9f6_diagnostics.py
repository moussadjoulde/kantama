"""Assistant de diagnostic : demandes d'explication et réponses

Revision ID: e8b3c5d1a9f6
Revises: d6e1a9c4b7f2
Create Date: 2026-11-27 14:00:00

`diagnostics` : une demande d'explication (ordre en échec, alerte, dérive) relayée à l'agent, et la réponse nettoyée de
l'assistant (résumé, causes, vérifications, actions suggérées filtrées). Le contexte envoyé à Anthropic n'y est jamais.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "e8b3c5d1a9f6"
down_revision: str | Sequence[str] | None = "d6e1a9c4b7f2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "diagnostics",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False),
        sa.Column("agent_id", sa.String(24), sa.ForeignKey("agents.id", ondelete="CASCADE"), nullable=False),
        sa.Column("projet", sa.String(64), nullable=False),
        sa.Column("sujet", sa.String(8), nullable=False),
        sa.Column("ref", sa.String(64), nullable=False),
        sa.Column("question", sa.String(1000), nullable=False, server_default=""),
        sa.Column("statut", sa.String(12), nullable=False),
        sa.Column("resultat", postgresql.JSONB(), nullable=True),
        sa.Column("erreur", sa.String(400), nullable=True),
        sa.Column("code", sa.String(24), nullable=True),
        sa.Column("modele", sa.String(64), nullable=False, server_default=""),
        sa.Column("usage", postgresql.JSONB(), nullable=False, server_default="{}"),
        sa.Column("par", sa.String(24), nullable=True),
        sa.Column("demande_le", sa.BigInteger(), nullable=False),
        sa.Column("recu_le", sa.BigInteger(), nullable=True),
    )
    op.create_index("ix_diagnostics_espace_id", "diagnostics", ["espace_id"])
    op.create_index("ix_diagnostics_agent_id", "diagnostics", ["agent_id"])
    op.create_index("ix_diagnostics_projet", "diagnostics", ["espace_id", "projet", "demande_le"])


def downgrade() -> None:
    op.drop_table("diagnostics")
