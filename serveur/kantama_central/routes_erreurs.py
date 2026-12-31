"""Lot 5 : réception des erreurs au format Sentry (public, par DSN) et page Erreurs de la console."""

from __future__ import annotations

import json
import secrets
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import erreurs, journal, surveillance, taches, webhooks
from .auth import Courant, courant
from .config import reglages
from .crypto import maintenant
from .db import session
from .modeles import CompteErreur, EvenementErreur, GroupeErreur, Projet, ReceptionErreurs

r = APIRouter(prefix="/v1", tags=["erreurs"])
ETATS = ("non_resolue", "resolue", "ignoree")
# Les SDK des navigateurs envoient depuis l'origine de l'application : réponses lisibles de partout (la
# clé du DSN est publique par nature ; rien d'autre n'est renvoyé qu'un identifiant d'événement).
CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Content-Encoding, X-Sentry-Auth",
    "Access-Control-Max-Age": "3600",
}


class ChangementEtat(BaseModel):
    etat: str


# ── Réception (public) ──────────────────────────────────────────────────────
def _cle(req: Request) -> str | None:
    """`X-Sentry-Auth: Sentry sentry_key=…, sentry_version=7` ou `?sentry_key=…`."""
    entete = req.headers.get("x-sentry-auth", "")
    if entete:
        for morceau in entete.removeprefix("Sentry").split(","):
            k, _, v = morceau.strip().partition("=")
            if k == "sentry_key":
                return v.strip()
    return req.query_params.get("sentry_key")


async def _corps(req: Request) -> bytes:
    maxi = reglages().erreur_corps_max
    if int(req.headers.get("content-length") or 0) > maxi:
        raise erreurs.Refus(413, "corps trop grand")
    morceaux, n = [], 0
    async for m in req.stream():
        n += len(m)
        if n > maxi:
            raise erreurs.Refus(413, "corps trop grand")
        morceaux.append(m)
    return erreurs.decompresser(b"".join(morceaux), req.headers.get("content-encoding"))


async def _recevoir(req: Request, numero: int, sorte: str) -> Response:
    try:
        corps = await _corps(req)
        if sorte == "envelope":
            evenements = erreurs.enveloppe(corps)
        else:
            if len(corps) > reglages().erreur_evenement_max:
                raise erreurs.Refus(413, "événement trop grand")
            try:
                ev = json.loads(corps)
            except ValueError as x:
                raise erreurs.Refus(400, "événement illisible") from x
            evenements = [ev] if isinstance(ev, dict) else []
        ids = await erreurs.recevoir(numero, _cle(req), evenements)
    except erreurs.Refus as e:
        entetes = dict(CORS)
        if e.retry_after:
            entetes["Retry-After"] = str(e.retry_after)
        return JSONResponse({"detail": e.message}, status_code=e.statut, headers=entetes)
    return JSONResponse({"id": ids[0] if ids else None}, headers=CORS)


@r.post("/sentry/api/{numero}/envelope/", tags=["public"])
@r.post("/sentry/api/{numero}/envelope", tags=["public"], include_in_schema=False)
async def enveloppe(numero: int, req: Request):
    return await _recevoir(req, numero, "envelope")


@r.post("/sentry/api/{numero}/store/", tags=["public"])
@r.post("/sentry/api/{numero}/store", tags=["public"], include_in_schema=False)
async def store(numero: int, req: Request):
    return await _recevoir(req, numero, "store")


@r.options("/sentry/api/{numero}/{sorte}/", include_in_schema=False)
@r.options("/sentry/api/{numero}/{sorte}", include_in_schema=False)
async def pre_vol(numero: int, sorte: str):
    return Response(status_code=204, headers=CORS)


# ── Console ─────────────────────────────────────────────────────────────────
def dsn(rec: ReceptionErreurs) -> str:
    u = urlsplit(taches.url_de_base())
    return f"{u.scheme}://{rec.cle}@{u.netloc}{u.path.rstrip('/')}/v1/sentry/{rec.id}"


async def _projet(s: AsyncSession, c: Courant, nom: str) -> Projet:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None:
        raise HTTPException(404, "Projet inconnu.")
    return p


def regles() -> dict:
    g = reglages()
    return {
        "recrudescence": g.erreur_recrudescence,
        "debit_min": g.erreur_debit_min,
        "corps_max": g.erreur_corps_max,
        "evenement_max": g.erreur_evenement_max,
        "retention_j": g.erreur_retention_j,
        "groupe_retention_j": g.erreur_groupe_retention_j,
    }


@r.get("/projets/{nom}/erreurs")
async def erreurs_projet(nom: str, etat: str = "non_resolue", c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p = await _projet(s, c, nom)
    rec = (await s.execute(select(ReceptionErreurs).where(ReceptionErreurs.espace_id == c.espace_id, ReceptionErreurs.projet == p.nom))).scalar_one_or_none()
    q = select(GroupeErreur).where(GroupeErreur.espace_id == c.espace_id, GroupeErreur.projet == p.nom)
    if etat in ETATS:
        q = q.where(GroupeErreur.etat == etat)
    groupes = (await s.execute(q.order_by(GroupeErreur.derniere.desc()).limit(200))).scalars().all()
    comptes = dict(
        (
            await s.execute(
                select(GroupeErreur.etat, func.count()).where(GroupeErreur.espace_id == c.espace_id, GroupeErreur.projet == p.nom).group_by(GroupeErreur.etat)
            )
        ).all()
    )
    t = maintenant()
    debut = t // 3600 * 3600 - 23 * 3600
    ids = [g.id for g in groupes]
    heures: dict[str, dict[int, int]] = {}
    if ids:
        for gid, h, n in (
            await s.execute(select(CompteErreur.groupe_id, CompteErreur.debut, CompteErreur.n).where(CompteErreur.groupe_id.in_(ids), CompteErreur.debut >= debut))
        ).all():
            heures.setdefault(gid, {})[h] = n
    total = (
        await s.execute(
            select(func.coalesce(func.sum(CompteErreur.n), 0))
            .join(GroupeErreur, GroupeErreur.id == CompteErreur.groupe_id)
            .where(GroupeErreur.espace_id == c.espace_id, GroupeErreur.projet == p.nom, CompteErreur.debut >= debut)
        )
    ).scalar_one()
    return {
        "projet": p.nom,
        "dsn": {"dsn": dsn(rec), "numero": rec.id, "cree_le": rec.cree_le} if rec else None,
        "erreurs": [{**erreurs.vue_groupe(g), "heures": [heures.get(g.id, {}).get(debut + k * 3600, 0) for k in range(24)]} for g in groupes],
        "comptes": {e: comptes.get(e, 0) for e in ETATS},
        "occurrences_24h": int(total),
        "debut_24h": debut,
        "regles": regles(),
    }


@r.post("/projets/{nom}/erreurs/dsn")
async def creer_dsn(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Crée le point de réception du projet, ou remplace sa clé (l'ancien DSN cesse aussitôt de fonctionner)."""
    p = await _projet(s, c, nom)
    rec = (await s.execute(select(ReceptionErreurs).where(ReceptionErreurs.espace_id == c.espace_id, ReceptionErreurs.projet == p.nom))).scalar_one_or_none()
    cle, t = secrets.token_hex(16), maintenant()
    if rec is None:
        rec = ReceptionErreurs(espace_id=c.espace_id, projet=p.nom, cle=cle, cree_le=t, cree_par=c.utilisateur.id)
        s.add(rec)
        evenement = "erreurs.dsn_cree"
    else:
        rec.cle, rec.cree_le, rec.cree_par = cle, t, c.utilisateur.id
        evenement = "erreurs.dsn_remplace"
    await s.flush()
    await journal.inscrire(s, c.espace_id, evenement, {"projet": p.nom, "numero": rec.id, "par": c.utilisateur.id})
    return {"dsn": dsn(rec), "numero": rec.id, "cree_le": t}


async def _groupe(s: AsyncSession, c: Courant, erreur_id: str) -> GroupeErreur:
    g = (await s.execute(select(GroupeErreur).where(GroupeErreur.id == erreur_id).with_for_update())).scalar_one_or_none()
    if g is None or g.espace_id != c.espace_id:
        raise HTTPException(404, "Erreur inconnue.")
    return g


@r.get("/erreurs/{erreur_id}")
async def detail(erreur_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    g = await _groupe(s, c, erreur_id)
    occ = (await s.execute(select(EvenementErreur).where(EvenementErreur.groupe_id == g.id).order_by(EvenementErreur.id.desc()))).scalars().all()
    t = maintenant()
    debut = t // 3600 * 3600 - 47 * 3600
    h = dict((await s.execute(select(CompteErreur.debut, CompteErreur.n).where(CompteErreur.groupe_id == g.id, CompteErreur.debut >= debut))).all())
    return {
        "erreur": erreurs.vue_groupe(g),
        "occurrences": [{"id": o.event_id, "at": o.at, "env": o.env, "version": o.version, "niveau": o.niveau, "contenu": o.contenu} for o in occ],
        "heures": [[debut + k * 3600, h.get(debut + k * 3600, 0)] for k in range(48)],
        "debut": debut,
    }


@r.post("/erreurs/{erreur_id}/etat")
async def changer_etat(erreur_id: str, d: ChangementEtat, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Résoudre, ignorer ou rouvrir. Résoudre ou ignorer clôt l'alerte de cette erreur."""
    if d.etat not in ETATS:
        raise HTTPException(422, "État : non_resolue, resolue ou ignoree.")
    g = await _groupe(s, c, erreur_id)
    if g.etat == d.etat:
        return erreurs.vue_groupe(g)
    t = maintenant()
    g.etat, g.resolue_le = d.etat, (t if d.etat == "resolue" else None)
    effets: surveillance.Effets = []
    if d.etat in ("resolue", "ignoree"):
        await surveillance.resoudre(s, effets, c.espace_id, f"erreur:{g.id}", "erreur_resolue" if d.etat == "resolue" else "erreur_ignoree")
    nom = {"resolue": "erreur.resolue", "ignoree": "erreur.ignoree", "non_resolue": "erreur.rouverte"}[d.etat]
    await journal.inscrire(s, c.espace_id, nom, {"erreur": g.id, "projet": g.projet, "titre": g.titre, "par": c.utilisateur.id})
    await s.commit()
    webhooks.notifier(effets)
    return erreurs.vue_groupe(g)
