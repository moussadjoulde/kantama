"""Facturation (docs/protocole-central-agent.md §41) : passage à Équipe payé, factures, webhooks des prestataires.

Points de la console (session ; payer est réservé aux gestionnaires de l'espace, D114) et deux webhooks SANS
session, refusés sans signature valide. Ni la session ni le webhook ne valident un paiement : seule la
revérification auprès du prestataire le fait (facturation.constater).
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, facturation, formules
from .auth import Courant, courant
from .crypto import maintenant
from .db import fabrique, session
from .modeles import Espace, EvenementPrestataire, Facture, Paiement
from .prestataires import PAR_NOM, SignatureInvalide

log = logging.getLogger("kantama.facturation")
r = APIRouter(prefix="/v1/facturation", tags=["facturation"], dependencies=[Depends(formules.exiger_payante)])


class Passage(BaseModel):
    cycle: str
    moyen: str
    code_promo: str | None = Field(default=None, max_length=32)


class Reglement(BaseModel):
    moyen: str


@r.get("")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await facturation.vue(s, await s.get(Espace, c.espace_id), await equipe.gestionnaire(s, c.utilisateur))


@r.post("/passage", status_code=201)
async def passage(corps: Passage, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id, with_for_update=True)
    return await facturation.preparer_passage(s, e, c.utilisateur, corps.cycle, corps.moyen, code_promo=(corps.code_promo or "").strip() or None)


@r.post("/factures/{facture_id}/reglement", status_code=201)
async def reglement(facture_id: str, corps: Reglement, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id, with_for_update=True)
    return await facturation.preparer_reglement(s, e, c.utilisateur, facture_id, corps.moyen)


@r.post("/paiements/{paiement_id}/verification")
async def verification(paiement_id: str, c: Courant = Depends(courant)):
    """Retour du navigateur depuis la page du prestataire : déclenche la revérification, ne prouve rien."""
    async with fabrique()() as s:
        p = await s.get(Paiement, paiement_id)
        if p is None or p.espace_id != c.espace_id:
            raise HTTPException(404, "Paiement inconnu.")
    await facturation.constater(paiement_id, "retour")
    async with fabrique()() as s:
        p = await s.get(Paiement, paiement_id)
        return facturation.resume_paiement(p)


async def _facture(s: AsyncSession, c: Courant, facture_id: str) -> Facture:
    f = await s.get(Facture, facture_id)
    if f is None or f.espace_id != c.espace_id or not f.numero:
        raise HTTPException(404, "Facture inconnue.")
    return f


@r.get("/factures/{facture_id}")
async def facture(facture_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return facturation.resume_facture(await _facture(s, c, facture_id))


@r.get("/factures/{facture_id}/document", response_class=HTMLResponse)
async def document(facture_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    f = await _facture(s, c, facture_id)
    paiements = list((await s.execute(select(Paiement).where(Paiement.facture_id == f.id).order_by(Paiement.cree_le))).scalars().all())
    return HTMLResponse(
        facturation.document(f, paiements),
        headers={"Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"},
    )


# ── Webhooks (sans session) ────────────────────────────────────────────────
async def _webhook(nom: str, req: Request) -> dict:
    prest = PAR_NOM[nom]
    if not prest.disponible():
        raise HTTPException(404, "Prestataire non configuré.")
    corps = await req.body()
    try:
        ev = prest.lire_webhook(corps, {k.lower(): v for k, v in req.headers.items()})
    except SignatureInvalide as x:
        log.warning("webhook %s refusé : %s", nom, x)
        raise HTTPException(400, "Signature du webhook invalide.") from None
    if not ev.id:
        raise HTTPException(400, "Événement sans identifiant.")
    async with fabrique()() as s:
        nouveau = (
            await s.execute(
                insert(EvenementPrestataire)
                .values(prestataire=nom, evenement_id=ev.id[:128], type=ev.type[:64], recu_le=maintenant())
                .on_conflict_do_nothing()
                .returning(EvenementPrestataire.evenement_id)
            )
        ).scalar_one_or_none()
        paiement_id = None
        if nouveau:
            p = await s.get(Paiement, ev.paiement) if ev.paiement else None
            if p is None and ev.reference:
                p = (
                    await s.execute(select(Paiement).where(Paiement.prestataire == nom, (Paiement.reference == ev.reference) | (Paiement.intention == ev.reference)))
                ).scalar_one_or_none()
            if p is not None and p.prestataire == nom:
                paiement_id = p.id
        await s.commit()
    if not nouveau:
        return {"recu": True, "deja_traite": True}
    if paiement_id:
        # Le webhook ne fait que réveiller : on relit la transaction chez le prestataire.
        await facturation.constater(paiement_id, "webhook")
    return {"recu": True}


@r.post("/webhooks/stripe")
async def webhook_stripe(req: Request):
    return await _webhook("stripe", req)


@r.post("/webhooks/djomy")
async def webhook_djomy(req: Request):
    return await _webhook("djomy", req)
