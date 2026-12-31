"""Documentation publique : avis « utile ? » et signalements d'erreur (docs.<principal>).

Additive : deux tables nouvelles. Aucune donnée personnelle hormis le contact laissé volontairement dans un
signalement (ni adresse IP, ni cookie).

Revision ID: b8d4f1a3c7e2
Revises: a7c9e2f4b6d1
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "b8d4f1a3c7e2"
down_revision: str | None = "a7c9e2f4b6d1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "avis_documentation",
        sa.Column("id", sa.BigInteger(), sa.Identity(), primary_key=True),
        sa.Column("page", sa.String(80), nullable=False),
        sa.Column("utile", sa.Boolean(), nullable=False),
        sa.Column("empreinte", sa.String(64), nullable=True),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.UniqueConstraint("page", "empreinte", name="uq_avis_documentation_page_empreinte"),
    )
    op.create_index("ix_avis_documentation_page", "avis_documentation", ["page"])
    op.create_index("ix_avis_documentation_cree_le", "avis_documentation", ["cree_le"])
    op.create_table(
        "signalements_documentation",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("page", sa.String(80), nullable=False),
        sa.Column("message", sa.Text(), nullable=False),
        sa.Column("contact", sa.String(254), nullable=True),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("traite_le", sa.BigInteger(), nullable=True),
        sa.Column("traite_par", sa.String(24), nullable=True),
    )
    op.create_index("ix_signalements_documentation_page", "signalements_documentation", ["page"])
    op.create_index("ix_signalements_documentation_cree_le", "signalements_documentation", ["cree_le"])


def downgrade() -> None:
    op.drop_table("signalements_documentation")
    op.drop_table("avis_documentation")
