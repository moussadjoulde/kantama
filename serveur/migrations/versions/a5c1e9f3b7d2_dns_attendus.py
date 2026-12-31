"""DNS attendus (lot N10) : dernier relevé de l'agent

Revision ID: a5c1e9f3b7d2
Revises: f4b8d2a6c9e1
Create Date: 2026-11-18 19:30:00

`agents.dns` : dernier message « dns_report » de l'agent (enregistrements déclarés, ce que le serveur résout, conforme ou
non), nettoyé par le central ; `agents.dns_le` : sa date de réception.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "a5c1e9f3b7d2"
down_revision: str | Sequence[str] | None = "f4b8d2a6c9e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("agents", sa.Column("dns", postgresql.JSONB(), nullable=True))
    op.add_column("agents", sa.Column("dns_le", sa.BigInteger(), nullable=True))


def downgrade() -> None:
    op.drop_column("agents", "dns_le")
    op.drop_column("agents", "dns")
