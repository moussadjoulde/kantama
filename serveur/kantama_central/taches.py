"""Lot 5 : signaux des tâches planifiées, à la manière de healthchecks.io (docs/protocole-central-agent.md §12).

Une tâche est DÉCLARÉE dans kantama.yaml (bloc jobs : every ou cron UTC, grace) et annoncée par l'agent.
L'APPLICATION signale elle-même son exécution à une URL secrète du central (aucun ordre, aucune signature :
un signal ne fait rien sur un serveur) :

  GET|POST {url}/start    début             GET|POST {url}        réussite
  GET|POST {url}/fail     échec             GET|POST {url}/<code> code de sortie (0 : réussite, sinon échec)

États : sans_url (pas encore d'URL) → nouvelle (URL créée, aucun signal) → ok | en_cours | en_retard | echec.
Règle d'alerte « tache » :
  - en retard : aucune fin attendue reçue à l'échéance + grace (échéance : dernière fin + every, ou occurrence
    cron suivant la dernière fin), ou commencée sans fin depuis plus que grace → alerte (ambre) ;
  - échec signalé → panne (rouge) ;
  - résolue par la réussite suivante (« reussite ») ou la tâche retirée du manifeste (« retiree »).
Une tâche « nouvelle » n'alerte pas tant qu'elle n'a jamais signalé (comme healthchecks.io).
"""

from __future__ import annotations

import re
import secrets

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, surveillance, webhooks
from .config import reglages
from .cron import Cron, CronInvalide
from .crypto import identifiant, maintenant, sha256
from .db import fabrique
from .modeles import Agent, Espace, SignalTache, Tache

SIGNAUX_GARDES = 100
_DUREE = re.compile(r"(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)")
_UNITES = {"ns": 1e-9, "us": 1e-6, "µs": 1e-6, "ms": 1e-3, "s": 1, "m": 60, "h": 3600}


def duree_go(texte: str | None) -> int | None:
    """Durée au format Go (« 1h30m », « 5m0s ») en secondes ; None si illisible."""
    if not texte or not isinstance(texte, str):
        return None
    pos, total = 0, 0.0
    for m in _DUREE.finditer(texte):
        if m.start() != pos:
            return None
        total += float(m.group(1)) * _UNITES[m.group(2)]
        pos = m.end()
    return int(total) if pos == len(texte) and total > 0 else None


def url_de_base() -> str:
    g = reglages()
    return (g.url_reception or g.url_publique).rstrip("/")


def nouveau_jeton() -> tuple[str, bytes]:
    j = secrets.token_urlsafe(18)
    return j, sha256(j.encode())


# ── Déclarations (inventaire de l'agent) ────────────────────────────────────
async def synchroniser(s: AsyncSession, effets: surveillance.Effets, a: Agent, projet: str, jobs: list) -> None:
    t = maintenant()
    existantes = {x.nom: x for x in (await s.execute(select(Tache).where(Tache.espace_id == a.espace_id, Tache.projet == projet))).scalars().all()}
    vues: set[str] = set()
    for j in jobs[:100]:
        if not isinstance(j, dict) or not isinstance(j.get("name"), str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", j["name"]):
            continue
        nom = j["name"]
        vues.add(nom)
        x = existantes.get(nom)
        if x is None:
            x = Tache(id=identifiant("tch"), espace_id=a.espace_id, projet=projet, nom=nom, etat="sans_url", cree_le=t)
            s.add(x)
        x.agent_id, x.active = a.id, True
        x.libelle = str(j["label"])[:120] if j.get("label") else None
        x.env = str(j.get("env") or "")[:32]
        x.every_s = duree_go(j.get("every"))
        cron = str(j.get("cron") or "")[:100] or None
        if cron:
            try:
                Cron(cron)
            except CronInvalide:
                cron = None
        x.cron = cron
        x.grace_s = duree_go(j.get("grace")) or 300
    for nom, x in existantes.items():
        if nom not in vues and x.active and x.agent_id == a.id:
            x.active = False
            await surveillance.resoudre(s, effets, a.espace_id, f"tache:{x.id}", "retiree")
    await s.flush()


# ── Échéances et états ──────────────────────────────────────────────────────
def en_cours(x: Tache) -> bool:
    return x.debut_le is not None and (x.fin_le is None or x.debut_le > x.fin_le)


def attendue(x: Tache) -> int | None:
    """Instant où la prochaine fin est attendue (sans la grâce) ; None tant qu'aucune fin n'est connue."""
    if x.fin_le is None:
        return None
    if x.cron:
        try:
            return Cron(x.cron).suivante(x.fin_le)
        except CronInvalide:
            return None
    return x.fin_le + x.every_s if x.every_s else None


def etat_de(x: Tache, t: int) -> str:
    if x.jeton_sha256 is None:
        return "sans_url"
    if x.signal_le is None:
        return "nouvelle"
    if en_cours(x):
        return "en_retard" if t > (x.debut_le or t) + x.grace_s else "en_cours"
    if x.resultat == "fail":
        return "echec"
    e = attendue(x)
    return "en_retard" if e is not None and t > e + x.grace_s else "ok"


async def _appliquer(s: AsyncSession, effets: surveillance.Effets, x: Tache, t: int, cause_reussite: bool = False) -> None:
    """Met à jour l'état et la règle d'alerte de la tâche."""
    avant, x.etat = x.etat, etat_de(x, t)
    sujet = f"tache:{x.id}"
    nom = f"{x.projet} · {x.libelle or x.nom}"
    if x.etat == "en_retard" and avant != "en_retard":
        detail = (
            f"commencée à {x.debut_le} sans fin depuis plus de {x.grace_s // 60} min"
            if en_cours(x)
            else f"aucune fin depuis {x.fin_le} ; attendue avant {(attendue(x) or 0) + x.grace_s} (UTC, grâce comprise)"
        )
        await surveillance.ouvrir(s, effets, x.espace_id, sujet, "tache", x.projet, f"{nom} : tâche en retard", detail, "alerte", {"tache": x.id, "nom": x.nom})
        await journal.inscrire(s, x.espace_id, "tache.en_retard", {"tache": x.id, "projet": x.projet, "nom": x.nom})
    elif x.etat == "echec" and avant != "echec":
        await surveillance.ouvrir(
            s, effets, x.espace_id, sujet, "tache", x.projet, f"{nom} : tâche en échec", "échec signalé par l'application", "panne", {"tache": x.id, "nom": x.nom}
        )
    elif x.etat == "ok" and cause_reussite:
        await surveillance.resoudre(s, effets, x.espace_id, sujet, "reussite")


TYPES = {"start", "success", "fail"}


async def signal(jeton: str, type_: str, code: int | None) -> bool:
    """Signal de l'application. Renvoie False si le jeton est inconnu (ou la tâche retirée)."""
    t = maintenant()
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        x = (await s.execute(select(Tache).where(Tache.jeton_sha256 == sha256(jeton.encode())).with_for_update())).scalar_one_or_none()
        if x is None or not x.active:
            return False
        e = await s.get(Espace, x.espace_id)
        if e is None or e.resilie_le is not None:  # lot D : espace résilié, plus aucun signal n'est reçu
            return False
        duree = None
        x.signal_le = t
        if type_ == "start":
            x.debut_le = t
        else:
            if en_cours(x):
                duree = (t - (x.debut_le or t)) * 1000
            x.fin_le, x.duree_ms, x.resultat = t, duree, type_
            if type_ == "success":
                x.succes_le = t
            else:
                x.echec_le = t
        s.add(SignalTache(tache_id=x.id, at=t, type=type_, code=code, duree_ms=duree))
        await s.flush()
        await _appliquer(s, effets, x, t, cause_reussite=type_ == "success")
        if type_ == "fail":
            await journal.inscrire(s, x.espace_id, "tache.echec", {"tache": x.id, "projet": x.projet, "nom": x.nom, "code": code})
        # Seuls les 100 derniers signaux restent.
        anciens = (
            (await s.execute(select(SignalTache.id).where(SignalTache.tache_id == x.id).order_by(SignalTache.at.desc(), SignalTache.id.desc()).offset(SIGNAUX_GARDES)))
            .scalars()
            .all()
        )
        if anciens:
            await s.execute(delete(SignalTache).where(SignalTache.id.in_(anciens)))
        await s.commit()
    webhooks.notifier(effets)
    return True


async def verifier() -> None:
    """Passe du central : tâches en retard (aucun signal attendu reçu)."""
    t = maintenant()
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        lignes = (await s.execute(select(Tache).where(Tache.active.is_(True), Tache.jeton_sha256.is_not(None)).with_for_update())).scalars().all()
        for x in lignes:
            if etat_de(x, t) != x.etat:
                await _appliquer(s, effets, x, t)
        await s.commit()
    webhooks.notifier(effets)


def vue(x: Tache, t: int) -> dict:
    e = attendue(x)
    return {
        "id": x.id,
        "projet": x.projet,
        "nom": x.nom,
        "libelle": x.libelle,
        "env": x.env,
        "every_s": x.every_s,
        "cron": x.cron,
        "grace_s": x.grace_s,
        "active": x.active,
        "etat": etat_de(x, t) if x.active else x.etat,
        "url": bool(x.jeton_sha256),
        "jeton_debut": x.jeton_debut,
        "jeton_cree_le": x.jeton_cree_le,
        "debut_le": x.debut_le,
        "succes_le": x.succes_le,
        "echec_le": x.echec_le,
        "fin_le": x.fin_le,
        "signal_le": x.signal_le,
        "duree_ms": x.duree_ms,
        "attendue_le": e,
        "limite_le": (e + x.grace_s) if e is not None else ((x.debut_le or 0) + x.grace_s if en_cours(x) else None),
    }
