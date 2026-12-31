"""dérive : origine du déploiement (reconnaissance des déploiements, §66)

Revision ID: a7d4c2e9f3b8
Revises: e8b3c5d1a9f6
Create Date: 2026-12-12 12:00:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "a7d4c2e9f3b8"
down_revision: str | Sequence[str] | None = "e8b3c5d1a9f6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("derives", sa.Column("origine", postgresql.JSONB(astext_type=sa.Text()), nullable=True))


def downgrade() -> None:
    op.drop_column("derives", "origine")
