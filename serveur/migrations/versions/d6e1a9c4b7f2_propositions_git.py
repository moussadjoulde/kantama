"""Déploiement préparé à partir de Git : commits proposés par l'agent

Revision ID: d6e1a9c4b7f2
Revises: c3a7e9b2d5f1
Create Date: 2026-11-27 10:00:00

`propositions_git` : un commit de la branche suivie (source.watch) annoncé par l'agent, avec l'état de sa CI et les
services à reconstruire. Le central présente la proposition ; l'ordre se prépare au clic et se signe.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "d6e1a9c4b7f2"
down_revision: str | Sequence[str] | None = "c3a7e9b2d5f1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "propositions_git",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("espace_id", sa.String(24), sa.ForeignKey("espaces.id", ondelete="CASCADE"), nullable=False),
        sa.Column("agent_id", sa.String(24), sa.ForeignKey("agents.id", ondelete="CASCADE"), nullable=False),
        sa.Column("projet", sa.String(64), nullable=False),
        sa.Column("branche", sa.String(255), nullable=False),
        sa.Column("commit", sa.String(40), nullable=False),
        sa.Column("precedent", sa.String(40), nullable=False, server_default=""),
        sa.Column("titre", sa.String(200), nullable=False, server_default=""),
        sa.Column("auteur", sa.String(100), nullable=False, server_default=""),
        sa.Column("url", sa.String(300), nullable=True),
        sa.Column("ci_etat", sa.String(16), nullable=False),
        sa.Column("ci_url", sa.String(300), nullable=True),
        sa.Column("ci_details", sa.String(300), nullable=False, server_default=""),
        sa.Column("services", postgresql.JSONB(), nullable=False, server_default="[]"),
        sa.Column("raison", sa.String(300), nullable=False, server_default=""),
        sa.Column("procedure", sa.String(64), nullable=False),
        sa.Column("env", sa.String(32), nullable=False),
        sa.Column("after_deploy", sa.String(1024), nullable=False, server_default=""),
        sa.Column("statut", sa.String(16), nullable=False),
        sa.Column("recu_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
    )
    op.create_index("ix_propositions_git_espace_id", "propositions_git", ["espace_id"])
    op.create_index("ix_propositions_git_agent_id", "propositions_git", ["agent_id"])
    op.create_index("ix_propositions_git_projet", "propositions_git", ["espace_id", "projet", "maj_le"])
    op.create_index("ux_propositions_git_commit", "propositions_git", ["agent_id", "commit"], unique=True)


def downgrade() -> None:
    op.drop_table("propositions_git")
