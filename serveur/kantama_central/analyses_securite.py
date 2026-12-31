"""SecureCode (lot 1) : analyse de sécurité des images et du code des projets, faite PAR L'AGENT.

L'agent lance Trivy (conteneur épinglé par empreinte, sans socket Docker, en lecture seule) sur les images des services
déclarés et sur le dossier du projet, seulement si kantama.yaml déclare `security: {scan: true}` ; il envoie un rapport
normalisé (message « security_report », non signé, par sa file d'envoi). Le central :
  - nettoie et borne ce rapport (liste blanche de champs : aucune valeur de secret ne peut y entrer, même par erreur) ;
  - le garde (`securite_analyses`, les 30 derniers par projet) et l'inscrit au journal (`securite.analyse_recue`) ;
  - juge la règle d'alerte `faille` : une faille CRITIQUE ou un secret absent de l'analyse précédente ouvre une alerte ;
    elle se résout d'elle-même à l'analyse qui ne le montre plus ;
  - relaie « Analyser maintenant » (`security_scan`, lecture seule) : le central ne décide de rien, l'agent analyse
    seulement ce que son kantama.yaml lui permet.
"""

from __future__ import annotations

import hashlib
import re
import time

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, surveillance, webhooks
from .auth import Courant, courant
from .connexions import registre
from .crypto import identifiant, maintenant
from .db import fabrique, session
from .modeles import Agent, Alerte, Projet, SecuriteAnalyse

r = APIRouter(prefix="/v1", tags=["analyses-securite"])

GRAVITES = ("CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN")
GARDEES = 30  # analyses gardées par projet
ALERTES_MAX = 20  # alertes ouvertes par un même rapport (le reste est résumé dans la dernière)
PAR_LISTE = 400
DEMANDES: dict[str, int] = {}  # agent → date de la dernière demande « Analyser maintenant » (en mémoire)
DEMANDE_VALIDE_S = 45 * 60
_URL = re.compile(r"^https?://[^\s\"<>]{1,290}$")


def _t(x, n: int) -> str:
    return "".join(ch if ch >= " " else " " for ch in x[:n]) if isinstance(x, str) else ""


def _n(x, maxi: int = 10**12) -> int:
    return x if isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= maxi else 0


def _g(x) -> str:
    return x if x in GRAVITES else "UNKNOWN"


def _url(x) -> str | None:
    return x if isinstance(x, str) and _URL.match(x) else None


def _liste(x) -> list:
    return [e for e in x[:PAR_LISTE] if isinstance(e, dict)] if isinstance(x, list) else []


def _cible(c: dict) -> dict:
    """Une cible, champ par champ (liste blanche). Un secret : fichier, ligne, règle, gravité — rien d'autre."""
    return {
        "kind": "image" if c.get("kind") == "image" else "code",
        "name": _t(c.get("name"), 120),
        "ref": _t(c.get("ref"), 300),
        "error": _t(c.get("error"), 400) or None,
        "counts": {g: _n((c.get("counts") or {}).get(g) if isinstance(c.get("counts"), dict) else 0, 10**6) for g in GRAVITES},
        "secrets_count": _n(c.get("secrets_count"), 10**6),
        "misconfigs_count": _n(c.get("misconfigs_count"), 10**6),
        "vulnerabilities": [
            {
                "id": _t(v.get("id"), 64),
                "package": _t(v.get("package"), 120),
                "installed": _t(v.get("installed"), 80),
                "fixed": _t(v.get("fixed"), 120),
                "severity": _g(v.get("severity")),
                "title": _t(v.get("title"), 160),
                "url": _url(v.get("url")),
                "in": _t(v.get("in"), 200),
            }
            for v in _liste(c.get("vulnerabilities"))
        ],
        "secrets": [
            {
                "file": _t(x.get("file"), 200),
                "line": _n(x.get("line"), 10**7),
                "rule": _t(x.get("rule"), 80),
                "category": _t(x.get("category"), 60),
                "severity": _g(x.get("severity")),
                "title": _t(x.get("title"), 120),
            }
            for x in _liste(c.get("secrets"))
        ],
        "misconfigurations": [
            {"file": _t(x.get("file"), 200), "id": _t(x.get("id"), 40), "severity": _g(x.get("severity")), "title": _t(x.get("title"), 160), "url": _url(x.get("url"))}
            for x in _liste(c.get("misconfigurations"))
        ],
    }


def propre(brut) -> dict | None:
    """Rapport nettoyé et borné ; None s'il n'a pas la forme attendue."""
    if not isinstance(brut, dict) or not isinstance(brut.get("targets"), list):
        return None
    cibles = [_cible(c) for c in brut["targets"][:50] if isinstance(c, dict)]
    resume = {g: sum(c["counts"][g] for c in cibles) for g in GRAVITES}
    resume["secrets"] = sum(c["secrets_count"] for c in cibles)
    resume["misconfigs"] = sum(c["misconfigs_count"] for c in cibles)
    return {
        "at": _n(brut.get("at")),
        "duration_ms": _n(brut.get("duration_ms")),
        "tool": "trivy",
        "version": _t(brut.get("version"), 40),
        "db_updated_at": _t(brut.get("db_updated_at"), 40),
        "scanner_image": _t(brut.get("scanner_image"), 200),
        "trigger": "request" if brut.get("trigger") == "request" else "schedule",
        "summary": resume,
        "truncated": _n(brut.get("truncated"), 10**7),
        "error": _t(brut.get("error"), 400) or None,
        "targets": cibles,
    }


def constats(x: dict) -> dict[str, tuple[str, str]]:
    """Ce qui ouvre une alerte : failles CRITIQUES et secrets. Clé stable → (titre, détail)."""
    sortie: dict[str, tuple[str, str]] = {}
    for c in x["targets"]:
        lieu = f"{'image' if c['kind'] == 'image' else 'code'} {c['name']}"
        for v in c["vulnerabilities"]:
            if v["severity"] != "CRITICAL":
                continue
            cle = hashlib.sha256(f"v\0{c['kind']}\0{c['ref']}\0{v['id']}\0{v['package']}".encode()).hexdigest()[:16]
            corrige = f" Corrigée en {v['fixed']}." if v["fixed"] else " Pas encore de version corrigée."
            sortie[cle] = (f"Faille critique {v['id']} · {v['package']}", f"{lieu} : {v['package']} {v['installed']}.{corrige} {v['title']}"[:500])
        for sc in c["secrets"]:
            cle = hashlib.sha256(f"s\0{c['kind']}\0{c['ref']}\0{sc['file']}\0{sc['line']}\0{sc['rule']}".encode()).hexdigest()[:16]
            sortie[cle] = (
                f"Secret exposé · {sc['file']}:{sc['line']}",
                f"{lieu} : {sc['title'] or sc['rule']} ({sc['file']}, ligne {sc['line']}). La valeur n'a pas quitté le serveur."[:500],
            )
    return sortie


async def recevoir(agent_id: str, m: dict) -> None:
    """Message « security_report » : rapport gardé, alertes jugées."""
    x = propre(m.get("report"))
    if x is None:
        return
    t = maintenant()
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet = surveillance._projet_de(a)
        if not projet:
            return
        DEMANDES.pop(a.id, None)
        s.add(
            SecuriteAnalyse(
                id=identifiant("sca"),
                espace_id=a.espace_id,
                agent_id=a.id,
                projet=projet,
                recu_le=t,
                recu_ms=time.time_ns() // 1_000_000,
                analyse_le=x["at"] or t,
                duree_ms=x["duration_ms"],
                declencheur=x["trigger"],
                version=x["version"],
                base_le=x["db_updated_at"],
                resume=x["summary"],
                rapport=x,
                erreur=x["error"],
            )
        )
        await s.flush()
        anciennes = (
            (
                await s.execute(
                    select(SecuriteAnalyse.id)
                    .where(SecuriteAnalyse.espace_id == a.espace_id, SecuriteAnalyse.projet == projet)
                    .order_by(SecuriteAnalyse.recu_ms.desc())
                    .offset(GARDEES)
                )
            )
            .scalars()
            .all()
        )
        if anciennes:
            await s.execute(delete(SecuriteAnalyse).where(SecuriteAnalyse.id.in_(anciennes)))
        await journal.inscrire(s, a.espace_id, "securite.analyse_recue", {"agent": a.id, "projet": projet, "resume": x["summary"], "erreur": x["error"]})
        # Règle « faille » : un rapport en échec complet ne résout rien (il n'a rien vu, il n'a pas vu disparaître).
        if not (x["error"] and not x["targets"]):
            prefixe = f"faille:{a.id}:"
            vus = constats(x)
            ouvertes = {
                al.cle
                for al in (
                    await s.execute(
                        select(Alerte).where(Alerte.espace_id == a.espace_id, Alerte.regle == "faille", Alerte.etat != "resolue", Alerte.cle.like(prefixe + "%"))
                    )
                )
                .scalars()
                .all()
            }
            nouvelles = [(k, v) for k, v in vus.items() if prefixe + k not in ouvertes]
            for k, (titre, detail) in nouvelles[:ALERTES_MAX]:
                await surveillance.ouvrir(s, effets, a.espace_id, prefixe + k, "faille", projet, f"{titre} · {projet}"[:200], detail, "alerte", {"agent": a.id})
            if len(nouvelles) > ALERTES_MAX:
                await journal.inscrire(s, a.espace_id, "securite.alertes_resumees", {"agent": a.id, "projet": projet, "non_ouvertes": len(nouvelles) - ALERTES_MAX})
            for cle in ouvertes:
                if cle[len(prefixe) :] not in vus:
                    await surveillance.resoudre(s, effets, a.espace_id, cle, "corrigee")
        await s.commit()
    webhooks.notifier(effets)


def etat_propre(x) -> dict | None:
    """Inventaire « security_scan » de l'agent, nettoyé."""
    if not isinstance(x, dict):
        return None
    return {
        "enabled": x.get("enabled") is True,
        "schedule": x.get("schedule") if x.get("schedule") in ("daily", "weekly") else None,
        "running": x.get("running") is True,
        "version": _t(x.get("version"), 20),
    }


# ── Lectures et demande ─────────────────────────────────────────────────────
async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


def _etat_agent(a: Agent | None) -> dict:
    """Ce que l'agent annonce (inventaire « security_scan ») : analyse déclarée, planning, en cours."""
    inv = (a.inventaire or {}) if a else {}
    e = inv.get("security_scan") if isinstance(inv.get("security_scan"), dict) else None
    demande = DEMANDES.get(a.id) if a else None
    if demande and maintenant() - demande > DEMANDE_VALIDE_S:
        demande = None
    return {
        "agent": a.id if a else None,
        "hote": a.hote if a else None,
        "version_agent": a.version if a else None,
        "connecte": bool(a and registre.connecte(a.id)),
        "annonce": e is not None,
        "active": bool(e and e.get("enabled")),
        "planning": _t((e or {}).get("schedule"), 16) or None,
        "en_cours": bool(e and e.get("running")) or demande is not None,
        "demandee_le": demande,
        "trivy": _t((e or {}).get("version"), 20) or None,
    }


def _ligne(x: SecuriteAnalyse) -> dict:
    return {
        "id": x.id,
        "recu_le": x.recu_le,
        "analyse_le": x.analyse_le,
        "duree_ms": x.duree_ms,
        "declencheur": x.declencheur,
        "version": x.version,
        "base_le": x.base_le,
        "resume": x.resume,
        "erreur": x.erreur,
        "tronques": (x.rapport or {}).get("truncated", 0),
    }


@r.get("/projets/{nom}/analyses-securite")
async def liste(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """État de l'analyse chez l'agent, dernière analyse complète, historique (résumés)."""
    p, a = await _projet(s, c, nom)
    lignes = (
        (
            await s.execute(
                select(SecuriteAnalyse).where(SecuriteAnalyse.espace_id == c.espace_id, SecuriteAnalyse.projet == p.nom).order_by(SecuriteAnalyse.recu_ms.desc())
            )
        )
        .scalars()
        .all()
    )
    derniere = lignes[0] if lignes else None
    return {
        "etat": _etat_agent(a),
        "derniere": None if derniere is None else {**_ligne(derniere), "rapport": derniere.rapport},
        "historique": [_ligne(x) for x in lignes],
    }


@r.get("/projets/{nom}/analyses-securite/{analyse_id}")
async def detail(nom: str, analyse_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, _ = await _projet(s, c, nom)
    x = await s.get(SecuriteAnalyse, analyse_id)
    if x is None or x.espace_id != c.espace_id or x.projet != p.nom:
        raise HTTPException(404, "Analyse inconnue.")
    return {**_ligne(x), "rapport": x.rapport}


@r.post("/projets/{nom}/analyses-securite", status_code=202)
async def analyser_maintenant(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Analyser maintenant » : demande à l'agent une analyse (lecture seule, sans signature). L'agent ne le fait que
    si son kantama.yaml déclare `security: {scan: true}` ; le central ne peut pas l'y obliger."""
    _, a = await _projet(s, c, nom)
    if a is None:
        raise HTTPException(409, {"code": "sans_agent", "message": "Aucun agent ne garde ce projet."})
    e = _etat_agent(a)
    if not e["annonce"]:
        raise HTTPException(
            409,
            {
                "code": "analyse_non_activee",
                "message": "L'agent n'annonce pas d'analyse de sécurité : mettez-le à jour (1.3.0 ou plus) et ajoutez « security: {scan: true} » à kantama.yaml.",
            },
        )
    if e["en_cours"]:
        raise HTTPException(409, {"code": "analyse_en_cours", "message": "Une analyse est déjà en cours."})
    if not await registre.envoyer(a.id, {"type": "security_scan"}):
        raise HTTPException(409, {"code": "agent_hors_ligne", "message": "L'agent n'est pas connecté : il analysera à sa prochaine échéance."})
    DEMANDES[a.id] = maintenant()
    await journal.inscrire(s, c.espace_id, "securite.analyse_demandee", {"projet": nom, "agent": a.id, "par": c.utilisateur.id})
    await s.commit()
    return {"ok": True}
