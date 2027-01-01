"""Vue d'ensemble de l'espace (planche v8 : C:accueil, T:accueil) : ce que la console montre d'un coup d'œil.

Lecture seule, tirée de ce que le central garde déjà : sondes de l'agent (disponibilité par jour, latence
p95 des dernières mesures), inventaire (dernier déploiement, plateformes lues par un connecteur), ordres,
erreurs reçues et sauvegardes annoncées. Rien n'est estimé : une valeur sans mesure vaut None.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, sauvegardes
from .auth import Courant, courant
from .config import reglages
from .crypto import maintenant
from .db import session
from .modeles import Agent, AgregatSonde, CompteErreur, Derive, GroupeErreur, Ordre, Projet, Sonde

r = APIRouter(prefix="/v1", tags=["vue d'ensemble"])
JOUR = 86400
JOURS = 30
# Un ordre « signé » a atteint le nombre de signatures requis (transmis ou au-delà).
SIGNES = ("waiting", "sent", "accepted", "refused", "succeeded", "failed")


def _p95(valeurs: list[int]) -> int | None:
    if not valeurs:
        return None
    v = sorted(valeurs)
    return v[min(len(v) - 1, max(0, -(-95 * len(v) // 100) - 1))]


def _plateforme(a: Agent | None) -> dict | None:
    """Où tourne le projet : la plateforme gérée lue par un connecteur, sinon le serveur de l'agent."""
    if a is None:
        return None
    geres = ("vercel", "cloudflare", "supabase")
    fournisseurs = [x.get("provider") for x in (a.inventaire or {}).get("connectors", []) if isinstance(x, dict) and x.get("provider") in geres]
    if fournisseurs:
        return {"sorte": fournisseurs[0], "nom": {"vercel": "Vercel", "cloudflare": "Cloudflare", "supabase": "Supabase"}[fournisseurs[0]]}
    return {"sorte": "serveur", "nom": a.hote}


@r.get("/vue-ensemble")
async def vue_ensemble(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    jour0 = t // JOUR * JOUR - (JOURS - 1) * JOUR
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id).order_by(Projet.nom))).scalars().all()
    sondes = (await s.execute(select(Sonde).where(Sonde.espace_id == c.espace_id, Sonde.active.is_(True)))).scalars().all()
    agregats = (
        (await s.execute(select(AgregatSonde).where(AgregatSonde.sonde_id.in_([x.id for x in sondes] or [""]), AgregatSonde.pas == JOUR, AgregatSonde.debut >= jour0)))
        .scalars()
        .all()
    )
    erreurs = dict(
        (
            await s.execute(
                select(GroupeErreur.projet, func.coalesce(func.sum(CompteErreur.n), 0))
                .join(CompteErreur, CompteErreur.groupe_id == GroupeErreur.id)
                .where(GroupeErreur.espace_id == c.espace_id, CompteErreur.debut >= t - JOUR)
                .group_by(GroupeErreur.projet)
            )
        ).all()
    )
    signes_24h = (
        await s.execute(select(func.count()).select_from(Ordre).where(Ordre.espace_id == c.espace_id, Ordre.statut.in_(SIGNES), Ordre.cree_le >= t - JOUR))
    ).scalar_one()

    # Lot K : dérives ouvertes (signées par les agents), par agent.
    derives = (await s.execute(select(Derive.agent_id, Derive.gravite).where(Derive.espace_id == c.espace_id, Derive.etat == "ouverte"))).all()
    # Lot M (§51) : jauge du budget de chaque projet (budget du projet entier), telle que la dernière évaluation l'a constatée.
    from .budgets import jauge

    jauges = await jauge(s, c.espace_id, t)
    lignes, declarees, testees, agents_en_ligne, plateformes = [], 0, 0, set(), set()
    for p in projets:
        a = await s.get(Agent, p.agent_id) if p.agent_id else None
        siennes = [x for x in sondes if a is not None and x.agent_id == a.id and x.projet == p.nom]
        par_jour: dict[int, list[int]] = {}
        for g in agregats:
            if any(g.sonde_id == x.id for x in siennes):
                m = par_jour.setdefault(g.debut, [0, 0])
                m[0] += g.mesures
                m[1] += g.echecs
        jours = []
        for k in range(JOURS):
            d = jour0 + k * JOUR
            m = par_jour.get(d)
            jours.append({"debut": d, "dispo": None if not m or not m[0] else round((m[0] - m[1]) / m[0], 5)})
        mesures = sum(m[0] for m in par_jour.values())
        # Temps de réponse : les sondes HTTP seulement. Une sonde « docker/<service> » (health.docker) mesure la durée
        # d'un « docker compose ps » sur le serveur, pas une réponse de l'application : la compter gonflait le p95
        # (plusieurs secondes sur un serveur chargé) sans rien dire de ce que voient les visiteurs.
        latences = [
            int(x[2]) for sd in siennes if not sd.cle.startswith("docker/") for x in (sd.recentes or []) if len(x) >= 3 and x[1] and isinstance(x[2], int)
        ]
        deploiements = [d for d in ((a.inventaire or {}).get("deployments", []) if a else []) if isinstance(d, dict)]
        deploye = [d["current"]["at"] for d in deploiements if isinstance(d.get("current"), dict) and isinstance(d["current"].get("at"), int)]
        # Déploiement compose : le dernier déploiement réussi de l'agent.
        src = (a.inventaire or {}).get("source") if a else None
        deploye += [h["at"] for h in ((src or {}).get("history") or [])[:20] if h.get("status") == "succeeded" and isinstance(h.get("at"), int)][:1]
        q = select(Ordre).where(Ordre.espace_id == c.espace_id, Ordre.projet == p.nom).order_by(Ordre.cree_le.desc()).limit(1)
        dernier = (await s.execute(q)).scalar_one_or_none()
        b = sauvegardes.declarees(a)
        declarees += len(b)
        testees += sum(1 for x in b if isinstance(x.get("last_test"), dict) and x["last_test"].get("status") == "succeeded")
        muet = a is None or not a.dernier_signe or t - a.dernier_signe > 60
        if a is not None and a.statut == "approved" and not muet:
            agents_en_ligne.add(a.id)
        pl = _plateforme(a)
        if pl:
            plateformes.add(pl["sorte"] + ("" if pl["sorte"] != "serveur" else ":" + pl["nom"]))
        lignes.append(
            {
                "nom": p.nom,
                "plateforme": pl,
                "jours": jours,
                "dispo": None if not mesures else round((mesures - sum(m[1] for m in par_jour.values())) / mesures, 5),
                "p95_ms": _p95(latences),
                "sondes": len(siennes),
                "erreurs_24h": int(erreurs.get(p.nom, 0)),
                "deploye_le": max(deploye) if deploye else None,
                "derive": {
                    "surveille": isinstance((a.inventaire or {}).get("drift") if a else None, dict),
                    "ouvertes": sum(1 for x in derives if a is not None and x.agent_id == a.id),
                    "pannes": sum(1 for x in derives if a is not None and x.agent_id == a.id and x.gravite == "outage"),
                    "verifie_le": ((a.inventaire or {}).get("drift") or {}).get("last_check") if a else None,
                },
                "budget": jauges.get(p.nom),
                "dernier_ordre": None
                if dernier is None
                else {
                    "id": dernier.id,
                    "action": dernier.action,
                    "statut": dernier.statut,
                    "cree_le": dernier.cree_le,
                    "signees": len(dernier.approbations or []),
                    "requises": 2 if dernier.niveau == "double" else 1,
                },
            }
        )
    return {
        "a": t,
        "projets": lignes,
        "plateformes": len(plateformes),
        "agents_en_ligne": len(agents_en_ligne),
        "erreurs_24h": int(sum(erreurs.values())),
        "ordres_signes_24h": signes_24h,
        "sauvegardes": {"declarees": declarees, "testees": testees},
        "derives_ouvertes": len(derives),
    }


class Retour(BaseModel):
    texte: str = Field(min_length=1, max_length=2000)


@r.post("/retours", status_code=201)
async def retour(x: Retour, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Retours » du cadre : le mot est gardé dans le journal chaîné de l'espace (aucun service tiers)."""
    texte = x.texte.strip()
    if not texte:
        raise HTTPException(422, "Retour vide.")
    await journal.inscrire(s, c.espace_id, "retour.envoye", {"par": c.utilisateur.id, "nom": c.utilisateur.nom, "texte": texte})
    return {"ok": True}


@r.get("/sondes/{sonde_id}/historique")
async def historique_sonde(sonde_id: str, fenetre: int = 6 * 3600, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Mesures d'une sonde sur une fenêtre (alertes, planche C:alertes) : chaque mesure gardée pour une heure
    au plus, sinon les agrégats horaires (8 jours). Points [début, mesures, échecs, latence moyenne en ms]."""
    x = await s.get(Sonde, sonde_id)
    if x is None or x.espace_id != c.espace_id:
        raise HTTPException(404, "Sonde inconnue.")
    t = maintenant()
    fenetre = max(600, min(fenetre, 8 * JOUR))
    if fenetre <= 3600:
        pts = [[int(m[0]), 1, 0 if m[1] else 1, int(m[2] or 0)] for m in (x.recentes or []) if len(m) >= 3 and m[0] >= t - fenetre]
        return {"pas": x.intervalle, "debut": t - fenetre, "fin": t, "points": pts}
    q = select(AgregatSonde).where(AgregatSonde.sonde_id == x.id, AgregatSonde.pas == 3600, AgregatSonde.debut >= t - fenetre).order_by(AgregatSonde.debut)
    lignes = (await s.execute(q)).scalars().all()
    pts = [[g.debut, g.mesures, g.echecs, round(g.latence_somme / g.mesures) if g.mesures else 0] for g in lignes]
    return {"pas": 3600, "debut": t - fenetre, "fin": t, "points": pts}


@r.get("/agents-battements")
async def battements(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Écart entre battements de chaque agent de l'espace (mesuré par le central, en mémoire depuis son démarrage)."""
    from .ws import BATTEMENTS

    ids = (await s.execute(select(Agent.id).where(Agent.espace_id == c.espace_id))).scalars().all()
    return {"attendu_ms": reglages().battement_s * 1000, "agents": {i: BATTEMENTS.get(i, []) for i in ids}}
