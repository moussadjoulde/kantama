"""Lot 5 : sauvegardes (projet et vue d'ensemble) et tâches planifiées (signaux).

Lancer une sauvegarde ou une restauration d'essai reste un ORDRE SIGNÉ (core.backup.run, core.backup.test),
préparé par /v1/ordres/preparation : ces routes ne font que lire. Les signaux des tâches n'ordonnent rien :
ils ne font que dater ce que l'application a fait.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import PlainTextResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, sauvegardes, taches
from .auth import Courant, courant
from .config import reglages
from .crypto import maintenant
from .db import session
from .modeles import Agent, Projet, Sauvegarde, SignalTache, Tache

r = APIRouter(prefix="/v1", tags=["sauvegardes et tâches"])
JOUR = 86400


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


def _agent(a: Agent | None, t: int) -> dict | None:
    if a is None:
        return None
    return {
        "id": a.id,
        "hote": a.hote,
        "statut": a.statut,
        "empreinte": a.empreinte,
        "dernier_signe": a.dernier_signe,
        "muet": a.dernier_signe is None or t - a.dernier_signe > reglages().muet_s,
    }


# ── Sauvegardes ─────────────────────────────────────────────────────────────
@r.get("/projets/{nom}/sauvegardes")
async def sauvegardes_projet(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Sauvegardes déclarées par le projet (inventaire de l'agent) et leur historique (100 dernières lignes)."""
    p, a = await _projet(s, c, nom)
    t = maintenant()
    hist = []
    if a is not None:
        hist = (
            (
                await s.execute(
                    select(Sauvegarde).where(Sauvegarde.agent_id == a.id, Sauvegarde.projet == p.nom).order_by(Sauvegarde.at.desc(), Sauvegarde.id.desc()).limit(100)
                )
            )
            .scalars()
            .all()
        )
    return {
        "projet": p.nom,
        "libelle": p.libelle or p.nom,
        "environnements": p.environnements,
        "agent": _agent(a, t),
        "inventaire_le": a.inventaire_le if a else None,
        "sauvegardes": sauvegardes.declarees(a),
        "historique": [sauvegardes.vue_ligne(x) for x in hist],
    }


@r.get("/sauvegardes")
async def sauvegardes_espace(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Vue d'ensemble : chaque sauvegarde déclarée de chaque projet, et la taille sur 30 jours."""
    t = maintenant()
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id).order_by(Projet.nom))).scalars().all()
    lignes = []
    for p in projets:
        a = await s.get(Agent, p.agent_id) if p.agent_id else None
        for b in sauvegardes.declarees(a):
            copies = [x for x in (b.get("copies") or []) if isinstance(x, dict)]
            lignes.append(
                {
                    "projet": p.nom,
                    "agent": _agent(a, t),
                    "nom": b.get("name"),
                    "kind": b.get("kind"),
                    "service": b.get("service"),
                    "database": b.get("database"),
                    "path": b.get("path"),
                    "volume": b.get("volume"),
                    "env": b.get("env"),
                    "every": b.get("every"),
                    "keep": b.get("keep"),
                    "next_at": b.get("next_at"),
                    "next_test_at": b.get("next_test_at"),
                    "running": b.get("running"),
                    "copies": len(copies),
                    "derniere": copies[0] if copies else None,
                    "stockage": sum(x.get("size") or 0 for x in copies if isinstance(x.get("size"), int)),
                    "dernier_essai": b.get("last_test"),
                    "derniere_erreur": b.get("last_error"),
                }
            )
    hist = (await s.execute(select(Sauvegarde).where(Sauvegarde.espace_id == c.espace_id, Sauvegarde.at >= t - 31 * JOUR).order_by(Sauvegarde.at))).scalars().all()
    # Taille par jour et par projet : somme, sur ses sauvegardes, de la dernière taille réussie du jour.
    par_jour: dict[tuple[str, int], dict[str, int]] = {}
    for x in hist:
        if x.sorte == "sauvegarde" and x.statut == "succeeded" and x.taille:
            par_jour.setdefault((x.projet, x.at // JOUR * JOUR), {})[x.nom] = x.taille
    tailles = [{"projet": k[0], "jour": k[1], "octets": sum(v.values())} for k, v in sorted(par_jour.items(), key=lambda kv: (kv[0][1], kv[0][0]))]
    essais = [x for x in hist if x.sorte == "essai"]
    return {
        "sauvegardes": lignes,
        "tailles": tailles,
        "dernier_essai": sauvegardes.vue_ligne(essais[-1]) if essais else None,
        "faites_24h": sum(1 for x in hist if x.sorte == "sauvegarde" and x.statut == "succeeded" and x.at >= t - JOUR),
        "echecs_24h": sum(1 for x in hist if x.statut == "failed" and x.at >= t - JOUR),
    }


# ── Tâches planifiées ───────────────────────────────────────────────────────
@r.get("/projets/{nom}/taches")
async def taches_projet(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a = await _projet(s, c, nom)
    t = maintenant()
    lignes = (await s.execute(select(Tache).where(Tache.espace_id == c.espace_id, Tache.projet == p.nom).order_by(Tache.active.desc(), Tache.nom))).scalars().all()
    sortie = []
    for x in lignes:
        signaux = (
            (await s.execute(select(SignalTache).where(SignalTache.tache_id == x.id).order_by(SignalTache.at.desc(), SignalTache.id.desc()).limit(30))).scalars().all()
        )
        sortie.append({**taches.vue(x, t), "signaux": [{"at": g.at, "type": g.type, "code": g.code, "duree_ms": g.duree_ms} for g in signaux]})
    return {"projet": p.nom, "agent": _agent(a, t), "url_base": f"{taches.url_de_base()}/v1/signal/", "taches": sortie}


@r.post("/taches/{tache_id}/url")
async def creer_url(tache_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Crée (ou remplace) l'URL de signal d'une tâche ; le jeton est renvoyé CETTE FOIS seulement.
    L'ancienne URL cesse aussitôt de fonctionner."""
    x = (await s.execute(select(Tache).where(Tache.id == tache_id).with_for_update())).scalar_one_or_none()
    if x is None or x.espace_id != c.espace_id:
        raise HTTPException(404, "Tâche inconnue.")
    if not x.active:
        raise HTTPException(409, "Cette tâche n'est plus déclarée dans kantama.yaml.")
    jeton, empreinte = taches.nouveau_jeton()
    remplacee = x.jeton_sha256 is not None
    t = maintenant()
    x.jeton_sha256, x.jeton_debut, x.jeton_cree_le = empreinte, jeton[:6], t
    # Une nouvelle URL repart de zéro : rien n'est attendu avant le premier signal.
    x.signal_le = x.debut_le = x.fin_le = x.succes_le = x.echec_le = x.duree_ms = x.resultat = None
    x.etat = "nouvelle"
    await journal.inscrire(
        s, c.espace_id, "tache.url_remplacee" if remplacee else "tache.url_creee", {"tache": x.id, "projet": x.projet, "nom": x.nom, "par": c.utilisateur.id}
    )
    return {"url": f"{taches.url_de_base()}/v1/signal/{jeton}", "jeton_debut": jeton[:6], "cree_le": t}


# ── Signal (public : l'application appelle cette URL ; aucune session) ──────
def _type_signal(suite: str) -> tuple[str, int | None] | None:
    if suite in ("", "success"):
        return "success", None
    if suite in ("start", "fail"):
        return suite, None
    if suite.isdigit() and int(suite) <= 255:
        return ("success" if int(suite) == 0 else "fail"), int(suite)
    return None


async def _signaler(jeton: str, suite: str) -> PlainTextResponse:
    quoi = _type_signal(suite)
    if quoi is None or not 16 <= len(jeton) <= 64:
        return PlainTextResponse("signal inconnu\n", status_code=404)
    if not await taches.signal(jeton, *quoi):
        return PlainTextResponse("URL inconnue\n", status_code=404)
    return PlainTextResponse("OK\n")


@r.api_route("/signal/{jeton}", methods=["GET", "POST", "HEAD"], tags=["public"], include_in_schema=True)
async def signal_reussite(jeton: str, req: Request):
    """Réussite. Le corps éventuel n'est ni lu ni gardé."""
    return await _signaler(jeton, "")


@r.api_route("/signal/{jeton}/{suite}", methods=["GET", "POST", "HEAD"], tags=["public"])
async def signal_autre(jeton: str, suite: str, req: Request):
    """`start`, `fail`, ou un code de sortie (0 : réussite, 1 à 255 : échec)."""
    return await _signaler(jeton, suite)
