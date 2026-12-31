"""Droits de l'espace (docs/protocole-central-agent.md §36) : lecture seule. Kantama est gratuit (D411) : une seule
formule, « Libre », sans limite ; plus d'essai ni de changement de formule."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules
from .auth import Courant, courant
from .db import session
from .modeles import Espace

r = APIRouter(prefix="/v1/formule", tags=["formule"])


@r.get("")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await formules.vue(s, await s.get(Espace, c.espace_id))
