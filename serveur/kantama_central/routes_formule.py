"""Formule de l'espace (docs/protocole-central-agent.md §36) : lecture, essai Équipe, retour à Solo, avis.

Comme les autres réglages de l'espace qui ne touchent ni à la confiance ni aux agents (webhook, page de
statut), un changement de formule se fait avec la session, sans passkey (D109) : il ne change ni qui signe,
ni ce qu'un agent accepte, et une limite ne bloque jamais un ordre. Chaque changement est au journal chaîné.
Le passage à Équipe payé passe par la facturation (routes_facturation.py, §41) ; Entreprise, sur devis, par
la commande d'administration (outils/formule.py).
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules
from .auth import Courant, courant
from .db import session
from .modeles import Espace

r = APIRouter(prefix="/v1/formule", tags=["formule"])


async def _espace(s: AsyncSession, c: Courant) -> Espace:
    return await s.get(Espace, c.espace_id, with_for_update=True)


@r.get("")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await formules.vue(s, await s.get(Espace, c.espace_id))


@r.post("/essai", dependencies=[Depends(formules.exiger_payante)])
async def essai(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, c)
    await formules.commencer_essai(s, e, c.utilisateur.id)
    return await formules.vue(s, e)


@r.post("/retour-solo", dependencies=[Depends(formules.exiger_payante)])
async def retour_solo(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, c)
    await formules.demander_retour_solo(s, e, c.utilisateur.id)
    return await formules.vue(s, e)


@r.delete("/programme", dependencies=[Depends(formules.exiger_payante)])
async def annuler_programme(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, c)
    await formules.annuler_retour(s, e, c.utilisateur.id)
    return await formules.vue(s, e)


@r.post("/avis/lu")
async def avis_lu(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, c)
    e.avis_formule = None  # l'avis n'est qu'un rappel : le changement lui-même est déjà au journal
    return await formules.vue(s, e)
