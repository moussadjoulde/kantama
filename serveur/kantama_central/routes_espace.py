"""Cycle de vie de l'espace (lot D, docs/protocole-central-agent.md §42) : rétention, export, résiliation.

GET  /v1/espace                          état (résilié ?, lecture seule jusqu'à…), agents et leur fermeture
POST /v1/espace/resiliation/preparation  un ordre core.space.close par agent, à signer AVANT de résilier
POST /v1/espace/resiliation              {nom, confirmation} : lecture seule, fermetures transmises
POST /v1/espace/reouverture              {confirmation} : pendant les 30 jours, l'espace revient (Solo)
GET  /v1/activite/export?format=json|csv export de l'Activité (Équipe, Entreprise ; tous en lecture seule)
"""

from __future__ import annotations

import json
import time

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, cycle, domaines, equipe, export, formules, retention
from .auth import Courant, courant
from .crypto import maintenant
from .db import session
from .modeles import Espace
from .relais import transmettre

r = APIRouter(prefix="/v1", tags=["espace"])


class Resiliation(BaseModel):
    nom: str = Field(max_length=64)
    confirmation: confirmations.Confirmation


class Reouverture(BaseModel):
    confirmation: confirmations.Confirmation


@r.get("/espace")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await s.get(Espace, c.espace_id)
    return {**await cycle.vue(s, e, c.utilisateur), "retention": retention.vue(e)}


@r.post("/espace/resiliation/preparation")
async def preparer(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    from .routes_ordres import _vue_ordre

    r_ = await cycle.preparer_fermetures(s, c)

    return {"ordres": [_vue_ordre(o, c.passkey_id) for o in r_["ordres"]], "anciens": r_["anciens"], "rp_id": domaines.rp_id_courant()}


@r.post("/espace/resiliation")
async def resilier(d: Resiliation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id, with_for_update=True)
    pk = await confirmations.verifier(s, c, d.confirmation, "espace.resiliation", e.id)
    r_ = await cycle.resilier(s, c, e, d.nom, pk.id)
    # Après validation : chaque fermeture part à son agent s'il est connecté, sinon à sa reconnexion.
    from .modeles import Ordre

    for oid in r_["retenus"]:
        o = await s.get(Ordre, oid)
        await transmettre(s, o)
    await s.commit()
    return {**await cycle.vue(s, e, c.utilisateur), "anciens": r_["anciens"]}


@r.post("/espace/reouverture")
async def rouvrir(d: Reouverture, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id, with_for_update=True)
    await confirmations.verifier(s, c, d.confirmation, "espace.reouverture", e.id)
    r_ = await cycle.rouvrir(s, c, e)
    return {**await cycle.vue(s, e, c.utilisateur), **r_}


@r.get("/activite/export")
async def exporter(format: str = "json", c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await s.get(Espace, c.espace_id)
    if not export.permis(e):
        d = formules.droits(e)
        raise HTTPException(
            402,
            {
                "code": "limite_formule",
                "ressource": "export",
                "formule": d.nom,
                "message": f"L'export de l'Activité fait partie d'Équipe et d'Entreprise (formule actuelle : {d.libelle}). Essayez Équipe 14 jours.",
            },
        )
    if format not in ("json", "csv"):
        raise HTTPException(422, "format : json ou csv.")
    x = await export.construire(s, e)
    jour = time.strftime("%Y-%m-%d", time.gmtime(maintenant()))
    nom = f"kantama-activite-{e.slug}-{jour}.{format}"
    entetes = {"Content-Disposition": f'attachment; filename="{nom}"', "Cache-Control": "no-store"}
    if format == "csv":
        return Response(export.en_csv(x), media_type="text/csv; charset=utf-8", headers=entetes)
    return Response(json.dumps(x, ensure_ascii=False, indent=1), media_type="application/json; charset=utf-8", headers=entetes)
