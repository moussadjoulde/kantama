"""branchements à la pile de suivi (lot N2) : dernière lecture des sources par l'agent

Revision ID: d4b9f2e6a8c3
Revises: c1a8e5d3f7b2
Create Date: 2026-11-18 13:00:00

`agents.suivi` : dernier message « observability » de l'agent (Prometheus, Loki, GlitchTip, Uptime Kuma, Umami), nettoyé
par le central ; `agents.suivi_le` : sa date de réception. Les valeurs des requêtes PromQL et l'état des moniteurs sont
dans `mesures` (clés `prom`, `kuma`, 8 jours). Aucun jeton n'est gardé : ils vivent chez l'agent.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "d4b9f2e6a8c3"
down_revision: str | Sequence[str] | None = "c1a8e5d3f7b2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("agents", sa.Column("suivi", postgresql.JSONB(), nullable=True))
    op.add_column("agents", sa.Column("suivi_le", sa.BigInteger(), nullable=True))


def downgrade() -> None:
    op.drop_column("agents", "suivi_le")
    op.drop_column("agents", "suivi")
