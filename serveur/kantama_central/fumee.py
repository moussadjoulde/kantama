"""Tests de fumée après un déploiement compose (source.smoke).

L'agent lance les vérifications déclarées depuis le serveur, après un core.compose.deploy réussi ; le rapport est dans
le bilan signé (compose.smoke). L'ordre reste « réussi » : le commit tourne bien. Le central :
  - échec : alerte « fumee » (les canaux de l'espace, Telegram…, sont prévenus comme pour toute alerte), avec, dans ses
    données, de quoi PROPOSER le retour arrière au commit d'avant (services et gestes après déploiement du bilan) ;
  - réussite : l'alerte se résout (déploiement suivant, retour arrière, ou vérifications relancées à la demande).
Rien ne revient en arrière tout seul : l'ordre core.compose.rollback se prépare au clic (« Relire et signer le retour
arrière »), pré-rempli, et se signe comme tout ordre. « Relancer les vérifications » envoie « smoke_check » à l'agent
(lecture seule, sans signature) ; son rapport revient par « smoke_report ».
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from . import compose, journal, surveillance, webhooks
from .auth import Courant, courant
from .connexions import registre
from .db import fabrique, session
from .modeles import Agent, Ordre, Projet

r = APIRouter(prefix="/v1", tags=["fumee"])

REGLE = "fumee"


def etat_propre(x: object) -> dict | None:
    """Inventaire « smoke » : les noms des vérifications déclarées (rien d'autre)."""
    if not isinstance(x, dict) or not isinstance(x.get("checks"), list):
        return None
    return {"checks": [n[:48] for n in x["checks"][:20] if isinstance(n, str) and n]}


def cle_alerte(agent_id: str) -> str:
    return f"{REGLE}:{agent_id}"


def _bilans(resultat: dict) -> list[dict]:
    """Les bilans compose d'un résultat : celui de l'ordre, ou ceux des étapes d'une procédure (dans l'ordre)."""
    sortie = []
    if isinstance(resultat.get("compose"), dict):
        sortie.append(resultat["compose"])
    for e in resultat.get("steps") or []:
        if isinstance(e, dict) and isinstance(e.get("compose"), dict):
            sortie.append(e["compose"])
    return sortie


def _echecs(rapport: dict) -> list[dict]:
    return [v for v in rapport.get("checks") or [] if not v.get("ok")]


def _detail(rapport: dict) -> str:
    morceaux = [f"{v.get('name')} : {v.get('reason') or 'en échec'}" for v in _echecs(rapport)]
    return (" · ".join(morceaux) or "Vérifications en échec.")[:500]


async def juger_ordre(s: AsyncSession, effets: surveillance.Effets, a: Agent, o: Ordre) -> None:
    """Après le résultat d'un ordre : le dernier bilan compose porteur de tests de fumée décide de l'alerte."""
    bilan = next((b for b in reversed(_bilans(o.resultat or {})) if isinstance(b.get("smoke"), dict)), None)
    if bilan is None:
        return
    rapport = bilan["smoke"]
    projet = o.projet or surveillance._projet_de(a)
    cle = cle_alerte(a.id)
    commit = bilan.get("commit") or ""
    if rapport.get("status") == "passed":
        await surveillance.resoudre(s, effets, a.espace_id, cle, "retour" if bilan.get("rollback") else "fumee_passee")
        await journal.inscrire(s, a.espace_id, "fumee.passee", {"agent": a.id, "projet": projet, "ordre": o.id, "commit": commit})
        return
    gestes = ",".join(g["action"] for g in bilan.get("after_deploy") or [] if g.get("action"))
    retour = None
    if bilan.get("previous") and not bilan.get("rollback") and bilan.get("services"):
        retour = {"commit": bilan["previous"], "services": ",".join(bilan["services"]), "after_deploy": gestes}
    titre = f"Tests de fumée en échec après le déploiement de {commit[:7]} · {projet}"
    await surveillance.ouvrir(
        s,
        effets,
        a.espace_id,
        cle,
        REGLE,
        projet,
        titre,
        _detail(rapport),
        "panne",
        {"agent": a.id, "ordre": o.id, "env": o.env, "commit": commit, "retour": retour, "rapport": rapport},
    )
    await journal.inscrire(
        s,
        a.espace_id,
        "fumee.echec",
        {"agent": a.id, "projet": projet, "ordre": o.id, "commit": commit, "echecs": [v.get("name") for v in _echecs(rapport)], "retour_propose": retour is not None},
    )


async def recevoir_rapport(agent_id: str, m: dict) -> None:
    """« smoke_report » (vérifications relancées à la demande) : réussite → l'alerte se résout ; échec → elle est mise à
    jour (le retour arrière proposé reste celui du déploiement)."""
    rapport = compose.fumee_propre(m.get("report"))
    if rapport is None:
        return
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet = surveillance._projet_de(a)
        cle = cle_alerte(a.id)
        al = await surveillance.active(s, a.espace_id, cle)
        if rapport["status"] == "passed":
            await surveillance.resoudre(s, effets, a.espace_id, cle, "verification")
        elif al is not None:
            al.detail = _detail(rapport)
            al.donnees = {**(al.donnees or {}), "rapport": rapport}
        await journal.inscrire(s, a.espace_id, "fumee.verification", {"agent": a.id, "projet": projet, "statut": rapport["status"]})
        await s.commit()
    webhooks.notifier(effets)


# ── Console ─────────────────────────────────────────────────────────────────
async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    from sqlalchemy import select

    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


def _declares(a: Agent | None) -> list[str]:
    x = ((a.inventaire or {}).get("smoke") if a else None) or {}
    return [str(n)[:48] for n in (x.get("checks") or [])][:20] if isinstance(x, dict) else []


@r.get("/projets/{nom}/fumee")
async def etat(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Vérifications déclarées, et l'échec en cours (alerte ouverte) avec le retour arrière proposé."""
    p, a = await _projet(s, c, nom)
    al = await surveillance.active(s, c.espace_id, cle_alerte(a.id)) if a else None
    echec = None
    if al is not None:
        d = al.donnees or {}
        echec = {
            "alerte": al.id,
            "titre": al.titre,
            "detail": al.detail,
            "commit": d.get("commit"),
            "env": d.get("env"),
            "ordre": d.get("ordre"),
            "retour": d.get("retour"),
            "rapport": d.get("rapport"),
            "ouverte_le": al.ouverte_le,
        }
    return {"agent": a.id if a else None, "declares": _declares(a), "echec": echec}


@r.post("/projets/{nom}/fumee/verification", status_code=202)
async def relancer(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Relancer les vérifications » : lecture seule, sans signature ; le rapport revient par la file de l'agent."""
    p, a = await _projet(s, c, nom)
    if a is None or not _declares(a):
        raise HTTPException(409, {"code": "fumee_non_declaree", "message": "Aucun test de fumée déclaré (source.smoke), ou agent à mettre à jour (1.6.0)."})
    if not await registre.envoyer(a.id, {"type": "smoke_check"}):
        raise HTTPException(409, {"code": "agent_hors_ligne", "message": "L'agent n'est pas connecté."})
    await journal.inscrire(s, c.espace_id, "fumee.verification_demandee", {"projet": p.nom, "par": c.utilisateur.id})
    await s.commit()
    return {"ok": True}


@r.post("/projets/{nom}/fumee/retour", status_code=201)
async def preparer_retour(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Relire et signer le retour arrière » : prépare MAINTENANT un core.compose.rollback vers le commit d'avant, avec
    les services et gestes du déploiement en échec ; il reste à le relire et à le signer (règles habituelles)."""
    from .routes_ordres import Preparation, _vue_ordre, attente, preparer_ordre

    p, a = await _projet(s, c, nom)
    al = await surveillance.active(s, c.espace_id, cle_alerte(a.id)) if a else None
    retour = (al.donnees or {}).get("retour") if al else None
    if not retour:
        raise HTTPException(409, {"code": "sans_retour", "message": "Aucun retour arrière à proposer : pas d'échec en cours, ou commit d'avant inconnu."})
    params = {k: v for k, v in retour.items() if v != "" or k != "after_deploy"}
    o, decl = await preparer_ordre(s, c, Preparation(projet=p.nom, env=(al.donnees or {}).get("env") or "", action=compose.REVENIR, params=params))
    await journal.inscrire(s, c.espace_id, "fumee.retour_prepare", {"projet": p.nom, "ordre": o.id, "commit": retour["commit"], "par": c.utilisateur.id})
    at = await attente(s, c, o, decl, p.environnements or [])
    return {**_vue_ordre(o, c.passkey_id, at["membres_requis"]), **at, "declaration": decl}
