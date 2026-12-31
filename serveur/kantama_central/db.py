"""Connexion asynchrone à PostgreSQL."""

from __future__ import annotations

from collections.abc import AsyncIterator

from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from .config import reglages


class Base(DeclarativeBase):
    pass


_moteur: AsyncEngine | None = None
_fabrique: async_sessionmaker[AsyncSession] | None = None


def moteur() -> AsyncEngine:
    global _moteur, _fabrique
    if _moteur is None:
        _moteur = create_async_engine(reglages().base_url, pool_pre_ping=True)
        _fabrique = async_sessionmaker(_moteur, expire_on_commit=False)
    return _moteur


def fabrique() -> async_sessionmaker[AsyncSession]:
    moteur()
    assert _fabrique is not None
    return _fabrique


async def session() -> AsyncIterator[AsyncSession]:
    """Dépendance FastAPI : une transaction par requête, validée si tout s'est bien passé.

    Toujours déclarée `Depends(session, scope="function")` : la validation doit avoir lieu AVANT
    l'envoi de la réponse. Avec la portée « request » (défaut), le client recevait sa réponse avant le
    commit et pouvait enchaîner trop vite (défi « inconnu », agent pas encore enregistré…)."""
    async with fabrique()() as s:
        try:
            yield s
            await s.commit()
        except BaseException:
            await s.rollback()
            raise


async def fermer() -> None:
    global _moteur, _fabrique
    if _moteur is not None:
        await _moteur.dispose()
    _moteur, _fabrique = None, None
