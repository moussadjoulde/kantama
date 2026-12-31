"""Lot 6 : coûts consolidés, par projet, plateforme et mois.

Deux sources, toujours affichées avec chaque chiffre :
- « api »   : montant lu par l'AGENT dans l'API de facturation du fournisseur (Vercel, GitHub), avec le
              jeton qu'il est seul à connaître ; le central en garde l'historique (couts_releves) ;
- « saisi » : coût mensuel fixe saisi dans la console (donnée non secrète), quand aucune API ne le donne.

Aucun chiffre n'est inventé, estimé ni converti : montant et devise tels que fournis ; un total ne
s'additionne que dans une même devise.

  GET    /v1/couts                          tous les projets de l'espace
  GET    /v1/projets/{nom}/couts            un projet
  POST   /v1/projets/{nom}/couts            saisir un coût mensuel fixe
  POST   /v1/projets/{nom}/couts/{id}/fin   le terminer à un mois donné (inclus)
  DELETE /v1/projets/{nom}/couts/{id}       le retirer (saisie erronée)
"""

from __future__ import annotations

import re
import time
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import connecteurs, journal
from .auth import Courant, courant
from .crypto import identifiant, maintenant
from .db import session
from .modeles import Agent, CoutReleve, CoutSaisi, Projet, Utilisateur

r = APIRouter(prefix="/v1", tags=["coûts"])

PLATEFORMES = (*connecteurs.FOURNISSEURS, "serveur", "autre")
RE_MOIS = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
RE_MONTANT = re.compile(r"^\d{1,12}([.,]\d{1,2})?$")
RE_DEVISE = re.compile(r"^[A-Z]{3}$")
MOIS_MAX = 24


class SaisieCout(BaseModel):
    plateforme: str = Field(max_length=24)
    libelle: str = Field(max_length=80)
    montant: str = Field(max_length=16, description="montant mensuel, « 12.50 » ou « 12,50 »")
    devise: str = Field(max_length=8, description="code ISO 4217 tel que facturé (EUR, USD, GNF…)")
    depuis: str = Field(max_length=7, description="premier mois facturé, AAAA-MM")
    jusqua: str | None = Field(default=None, max_length=7, description="dernier mois facturé, AAAA-MM (vide : en cours)")


class FinCout(BaseModel):
    jusqua: str = Field(max_length=7)


def mois_courant(t: int | None = None) -> str:
    return time.strftime("%Y-%m", time.gmtime(t if t is not None else maintenant()))


def mois_precedents(fin: str, n: int) -> list[str]:
    """Les n mois se terminant par `fin` (AAAA-MM), du plus ancien au plus récent."""
    a, m = int(fin[:4]), int(fin[5:])
    sortie = []
    for _ in range(n):
        sortie.append(f"{a:04d}-{m:02d}")
        a, m = (a, m - 1) if m > 1 else (a - 1, 12)
    return sortie[::-1]


def _montant(d: Decimal) -> str:
    return format(d.quantize(Decimal("0.01")), "f")


async def _projet(s: AsyncSession, c: Courant, nom: str) -> Projet:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None:
        raise HTTPException(404, "Projet inconnu.")
    return p


async def _vue(s: AsyncSession, c: Courant, projets: list[Projet], n: int) -> dict:
    n = min(max(n, 1), MOIS_MAX)
    courant_ = mois_courant()
    mois = mois_precedents(courant_, n)
    noms = [p.nom for p in projets]
    auteurs = {u.id: u.nom for u in (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == c.espace_id))).scalars().all()}
    releves = (
        (await s.execute(select(CoutReleve).where(CoutReleve.espace_id == c.espace_id, CoutReleve.projet.in_(noms), CoutReleve.mois >= mois[0]))).scalars().all()
        if noms
        else []
    )
    saisis = (
        (await s.execute(select(CoutSaisi).where(CoutSaisi.espace_id == c.espace_id, CoutSaisi.projet.in_(noms)).order_by(CoutSaisi.cree_le))).scalars().all()
        if noms
        else []
    )
    plateformes = []
    for p in projets:
        a = await s.get(Agent, p.agent_id) if p.agent_id else None
        for cn in (a.inventaire or {}).get("connectors", []) if a else []:
            plateformes.append(
                {
                    "projet": p.nom,
                    "name": cn.get("name"),
                    "label": cn.get("label"),
                    "provider": cn.get("provider"),
                    "token_set": cn.get("token_set"),
                    "costs_mode": cn.get("costs_mode"),
                    "costs_error": cn.get("costs_error"),
                    "costs_at": cn.get("costs_at"),
                }
            )
    libelles = {(c["projet"], c["name"]): c["label"] for c in plateformes if c.get("label")}
    lignes: list[dict] = []
    totaux: dict[str, dict[str, Decimal]] = {m: {} for m in mois}

    def compter(m: str, devise: str, montant: Decimal) -> None:
        if m in totaux:
            totaux[m][devise] = totaux[m].get(devise, Decimal(0)) + montant

    # Lus par API : une ligne par (projet, connecteur, devise).
    par_cle: dict[tuple, dict] = {}
    for x in sorted(releves, key=lambda x: (x.projet, x.connecteur, x.devise, x.mois)):
        cle = (x.projet, x.connecteur, x.devise)
        ligne = par_cle.get(cle)
        if ligne is None:
            ligne = {
                "projet": x.projet,
                "plateforme": x.fournisseur,
                "connecteur": x.connecteur,
                "libelle": libelles.get((x.projet, x.connecteur)) or x.connecteur,
                "source": "api",
                "devise": x.devise,
                "montants": {},
                "details": {},
                "releve_le": x.releve_le,
                "saisi_id": None,
            }
            par_cle[cle] = ligne
            lignes.append(ligne)
        ligne["montants"][x.mois] = _montant(x.montant)
        ligne["details"][x.mois] = x.detail
        ligne["releve_le"] = max(ligne["releve_le"], x.releve_le)
        compter(x.mois, x.devise, x.montant)
    # Saisis : le même montant chaque mois de la période (jamais au-delà du mois en cours).
    for x in saisis:
        fin = min(x.jusqua or courant_, courant_)
        montants = {m: _montant(x.montant) for m in mois if x.depuis <= m <= fin}
        for m in montants:
            compter(m, x.devise, x.montant)
        lignes.append(
            {
                "projet": x.projet,
                "plateforme": x.plateforme,
                "connecteur": None,
                "libelle": x.libelle,
                "source": "saisi",
                "devise": x.devise,
                "montants": montants,
                "details": {},
                "saisi_par": auteurs.get(x.cree_par),
                "saisi_le": x.cree_le,
                "saisi_id": x.id,
            }
        )
    return {
        "mois": mois,
        "mois_courant": courant_,
        "projets": noms,
        "lignes": lignes,
        "totaux": {m: {d: _montant(v) for d, v in sorted(t.items())} for m, t in totaux.items()},
        "saisis": [
            {
                "id": x.id,
                "projet": x.projet,
                "plateforme": x.plateforme,
                "libelle": x.libelle,
                "montant": _montant(x.montant),
                "devise": x.devise,
                "depuis": x.depuis,
                "jusqua": x.jusqua,
                "par": auteurs.get(x.cree_par),
                "le": x.cree_le,
            }
            for x in saisis
        ],
        "connecteurs": plateformes,
        "plateformes_saisissables": list(PLATEFORMES),
    }


@r.get("/couts")
async def couts_espace(mois: int = 6, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id).order_by(Projet.nom))).scalars().all()
    return await _vue(s, c, list(projets), mois)


@r.get("/projets/{nom}/couts")
async def couts_projet(nom: str, mois: int = 6, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await _vue(s, c, [await _projet(s, c, nom)], mois)


@r.post("/projets/{nom}/couts", status_code=201)
async def saisir(nom: str, e: SaisieCout, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p = await _projet(s, c, nom)
    erreurs = {}
    if e.plateforme not in PLATEFORMES:
        erreurs["plateforme"] = "plateforme inconnue"
    libelle = " ".join(e.libelle.split())
    if not libelle:
        erreurs["libelle"] = "libellé obligatoire"
    if not RE_MONTANT.match(e.montant.strip()):
        erreurs["montant"] = "montant attendu : chiffres, deux décimales au plus (12,50)"
    if not RE_DEVISE.match(e.devise):
        erreurs["devise"] = "devise attendue : code ISO à trois lettres majuscules (EUR, USD, GNF)"
    if not RE_MOIS.match(e.depuis):
        erreurs["depuis"] = "mois attendu : AAAA-MM"
    if e.jusqua and (not RE_MOIS.match(e.jusqua) or e.jusqua < e.depuis):
        erreurs["jusqua"] = "mois attendu : AAAA-MM, pas avant le premier mois"
    if erreurs:
        raise HTTPException(422, {"champ": next(iter(erreurs)), "champs": erreurs, "message": " ; ".join(f"{k} : {v}" for k, v in erreurs.items())})
    montant = Decimal(e.montant.strip().replace(",", "."))
    x = CoutSaisi(
        id=identifiant("cou"),
        espace_id=c.espace_id,
        projet=p.nom,
        plateforme=e.plateforme,
        libelle=libelle,
        montant=montant,
        devise=e.devise,
        depuis=e.depuis,
        jusqua=e.jusqua or None,
        cree_par=c.utilisateur.id,
        cree_le=maintenant(),
    )
    s.add(x)
    await journal.inscrire(
        s,
        c.espace_id,
        "cout.saisi",
        {
            "id": x.id,
            "projet": p.nom,
            "plateforme": x.plateforme,
            "libelle": libelle,
            "montant": _montant(montant),
            "devise": x.devise,
            "depuis": x.depuis,
            "jusqua": x.jusqua,
            "par": c.utilisateur.id,
        },
    )
    await _budgets(s, c)
    return {"id": x.id}


async def _budgets(s: AsyncSession, c: Courant) -> None:
    """Lot M (§51) : un coût saisi, terminé ou retiré réévalue aussitôt les budgets de l'espace (seuils, alertes)."""
    from . import budgets, surveillance, webhooks

    await s.flush()
    effets: surveillance.Effets = []
    await budgets.evaluer_espace(s, effets, c.espace_id, maintenant())
    await s.commit()
    if effets:
        webhooks.notifier(effets)


async def _saisi(s: AsyncSession, c: Courant, nom: str, id_: str) -> CoutSaisi:
    p = await _projet(s, c, nom)
    x = await s.get(CoutSaisi, id_)
    if x is None or x.espace_id != c.espace_id or x.projet != p.nom:
        raise HTTPException(404, "Coût inconnu.")
    return x


@r.post("/projets/{nom}/couts/{id_}/fin")
async def terminer(nom: str, id_: str, f: FinCout, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    x = await _saisi(s, c, nom, id_)
    if not RE_MOIS.match(f.jusqua) or f.jusqua < x.depuis:
        raise HTTPException(422, "Mois attendu : AAAA-MM, pas avant le premier mois facturé.")
    x.jusqua = f.jusqua
    await journal.inscrire(s, c.espace_id, "cout.termine", {"id": x.id, "projet": x.projet, "libelle": x.libelle, "jusqua": f.jusqua, "par": c.utilisateur.id})
    await _budgets(s, c)
    return {"id": x.id, "jusqua": x.jusqua}


@r.delete("/projets/{nom}/couts/{id_}")
async def retirer(nom: str, id_: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    x = await _saisi(s, c, nom, id_)
    await journal.inscrire(
        s, c.espace_id, "cout.retire", {"id": x.id, "projet": x.projet, "libelle": x.libelle, "montant": _montant(x.montant), "devise": x.devise, "par": c.utilisateur.id}
    )
    await s.delete(x)
    await _budgets(s, c)
    return {"id": id_}
