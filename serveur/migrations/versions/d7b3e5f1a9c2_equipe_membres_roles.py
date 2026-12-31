"""équipe : membres de l'espace, invitations à usage unique, rôles par environnement

Revision ID: d7b3e5f1a9c2
Revises: c4d8e1f2a6b9
Create Date: 2026-11-16 12:00:00

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "d7b3e5f1a9c2"
down_revision: str | Sequence[str] | None = "c4d8e1f2a6b9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Tout utilisateur existant est le propriétaire actif de son espace (un espace n'avait qu'un utilisateur).
    op.add_column("utilisateurs", sa.Column("role_espace", sa.String(length=16), server_default=sa.text("'proprietaire'"), nullable=False))
    op.add_column("utilisateurs", sa.Column("etat", sa.String(length=16), server_default=sa.text("'actif'"), nullable=False))
    op.add_column("utilisateurs", sa.Column("invite_par", sa.String(length=24), nullable=True))
    op.add_column("utilisateurs", sa.Column("code_approbation", sa.String(length=8), nullable=True))
    op.add_column("utilisateurs", sa.Column("approuve_le", sa.BigInteger(), nullable=True))
    op.add_column("utilisateurs", sa.Column("approuve_par", sa.String(length=24), nullable=True))
    op.add_column("utilisateurs", sa.Column("retire_le", sa.BigInteger(), nullable=True))
    op.create_table(
        "invitations",
        sa.Column("id", sa.String(length=24), nullable=False),
        sa.Column("espace_id", sa.String(length=24), nullable=False),
        sa.Column("code_sha256", sa.LargeBinary(length=32), nullable=False),
        sa.Column("nom_prevu", sa.String(length=120), nullable=True),
        sa.Column("roles", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("cree_par", sa.String(length=24), nullable=False),
        sa.Column("cree_le", sa.BigInteger(), nullable=False),
        sa.Column("expire_le", sa.BigInteger(), nullable=False),
        sa.Column("utilisee_le", sa.BigInteger(), nullable=True),
        sa.Column("utilisateur_id", sa.String(length=24), nullable=True),
        sa.Column("revoquee_le", sa.BigInteger(), nullable=True),
        sa.ForeignKeyConstraint(["cree_par"], ["utilisateurs.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["espace_id"], ["espaces.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("code_sha256"),
    )
    op.create_index(op.f("ix_invitations_espace_id"), "invitations", ["espace_id"], unique=False)
    op.create_table(
        "roles",
        sa.Column("espace_id", sa.String(length=24), nullable=False),
        sa.Column("utilisateur_id", sa.String(length=24), nullable=False),
        sa.Column("env", sa.String(length=32), nullable=False),
        sa.Column("role", sa.String(length=16), nullable=False),
        sa.Column("maj_le", sa.BigInteger(), nullable=False),
        sa.Column("maj_par", sa.String(length=24), nullable=True),
        sa.ForeignKeyConstraint(["espace_id"], ["espaces.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["utilisateur_id"], ["utilisateurs.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("espace_id", "utilisateur_id", "env"),
    )


def downgrade() -> None:
    op.drop_table("roles")
    op.drop_index(op.f("ix_invitations_espace_id"), table_name="invitations")
    op.drop_table("invitations")
    for c in ("retire_le", "approuve_par", "approuve_le", "code_approbation", "invite_par", "etat", "role_espace"):
        op.drop_column("utilisateurs", c)
