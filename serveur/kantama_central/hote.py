"""Lot N1 : ressources de l'hôte (docs/protocole-central-agent.md §53, décisions D308 à D316).

L'agent lit lui-même `/proc` et `statfs` sur le serveur et joint le champ `host` à son message « metrics » (non signé,
toutes les 30 s). Le central :
  - nettoie ce champ (types, bornes) et garde le dernier relevé sur l'agent (`agents.ressources`) ;
  - en tire des points (table `mesures`, clés `h_*`, 8 jours) servis en 60 cases ;
  - juge les seuils du projet (règle d'alerte `hote`) : disque et inodes sur le relevé courant ; processeur, mémoire
    et charge seulement s'ils restent au-dessus pendant toute la durée de soutien ;
  - prévoit « disque plein dans N jours » par moindres carrés sur la moyenne horaire de l'espace utilisé (7 jours au
    plus), sans rien estimer quand les mesures ne suffisent pas.

Rien ici n'ordonne quoi que ce soit : une alerte prévient, agir reste un ordre signé.
"""

from __future__ import annotations

import math

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from . import cycle, equipe, formules, journal, surveillance
from .auth import Courant, courant
from .crypto import maintenant
from .db import session
from .modeles import Agent, Alerte, Espace, Projet

r = APIRouter(prefix="/v1", tags=["hote"])

CLES = ("h_cpu", "h_mem", "h_swap", "h_load1", "h_load5", "h_load15", "h_disk", "h_disk_o", "h_inode", "h_rx", "h_tx")
DEFAUTS: dict[str, float] = {
    "disque": 85,  # % utilisé : alerte
    "disque_panne": 95,  # % utilisé : panne
    "inodes": 90,  # % utilisés : alerte
    "memoire": 90,  # % utilisé, soutenu : alerte
    "processeur": 95,  # % occupé, soutenu : alerte
    "charge": 2.0,  # charge sur 1 min PAR CŒUR, soutenue : alerte
    "soutien_s": 300,  # durée pendant laquelle processeur, mémoire ou charge doivent rester au-dessus
    "prevision_j": 14,  # disque plein dans 14 jours ou moins : alerte
    "prevision_panne_j": 3,  # 3 jours ou moins : panne
}
BORNES: dict[str, tuple[float, float]] = {
    "disque": (50, 99),
    "disque_panne": (50, 100),
    "inodes": (50, 100),
    "memoire": (50, 100),
    "processeur": (50, 100),
    "charge": (0.5, 20),
    "soutien_s": (60, 3600),
    "prevision_j": (1, 90),
    "prevision_panne_j": (1, 30),
}
LIBELLES = {
    "disque": "disque (alerte)",
    "disque_panne": "disque (panne)",
    "inodes": "inodes",
    "memoire": "mémoire",
    "processeur": "processeur",
    "charge": "charge par cœur",
    "soutien_s": "durée de soutien",
    "prevision_j": "prévision (alerte)",
    "prevision_panne_j": "prévision (panne)",
}
HYSTERESE = 2.0  # points de % sous le seuil avant de fermer une alerte de disque ou d'inodes
PREVISION_JOURS = 7  # fenêtre de la régression
PREVISION_HEURES_MIN = 12  # heures relevées au moins
PREVISION_COUVERTURE_S = 86400  # de la première à la dernière heure relevée, au moins
PREVISION_PERIODE_S = 3600  # une prévision (et son alerte) au plus par heure et par agent
_previsions_le: dict[str, int] = {}


# ── Nettoyage du champ « host » ────────────────────────────────────────────
def _n(x, maxi: float = 1e18) -> float | None:
    if isinstance(x, bool) or not isinstance(x, int | float) or isinstance(x, float) and not math.isfinite(x):
        return None
    return float(x) if 0 <= x <= maxi else None


def _txt(x, n: int) -> str:
    return x[:n] if isinstance(x, str) else ""


def propre(h) -> dict | None:
    """Le champ `host` réduit à ce que le central accepte (types, bornes, tailles) ; None s'il n'est pas un objet."""
    if not isinstance(h, dict):
        return None
    v: dict = {}
    entiers = ("cores", "uptime", "mem_total", "mem_available", "swap_total", "swap_free")
    for cle, maxi in (("cpu", 100), ("mem_pct", 100), ("swap_pct", 100), ("load1", 1e5), ("load5", 1e5), ("load15", 1e5), ("cores", 4096), ("uptime", 1e10)):
        x = _n(h.get(cle), maxi)
        v[cle] = None if x is None else int(x) if cle in entiers else round(x, 2)
    for cle in entiers[2:]:
        x = _n(h.get(cle), 1e16)
        v[cle] = None if x is None else int(x)
    disques = []
    for d in (h.get("disks") or [])[:16] if isinstance(h.get("disks"), list) else []:
        if not isinstance(d, dict) or not _txt(d.get("mount"), 200).startswith("/"):
            continue
        x = {"mount": _txt(d["mount"], 200), "fs": _txt(d.get("fs"), 32)}
        for cle, maxi in (("total", 1e18), ("free", 1e18), ("avail", 1e18), ("used", 1e18), ("inodes", 1e15), ("inodes_free", 1e15)):
            y = _n(d.get(cle), maxi)
            x[cle] = int(y) if y is not None else None
        for cle in ("used_pct", "inodes_pct"):
            y = _n(d.get(cle), 100)
            x[cle] = round(y, 2) if y is not None else None
        if x["total"]:
            disques.append(x)
    reseau = []
    for i in (h.get("net") or [])[:8] if isinstance(h.get("net"), list) else []:
        if isinstance(i, dict) and _txt(i.get("iface"), 32):
            rx, tx = _n(i.get("rx"), 1e12), _n(i.get("tx"), 1e12)
            reseau.append({"iface": _txt(i["iface"], 32), "rx": rx, "tx": tx})
    v["disks"], v["net"] = disques, reseau
    v["errors"] = [_txt(e, 120) for e in (h.get("errors") or [])[:10] if isinstance(e, str)] if isinstance(h.get("errors"), list) else []
    v["unavailable"] = _txt(h.get("unavailable"), 200) or None
    return v


def points(h: dict) -> list[tuple[str, str, float]]:
    """(clé, étiquette, valeur) d'un relevé nettoyé. Étiquette : point de montage ou interface."""
    p: list[tuple[str, str, float]] = []
    for cle, champ in (("h_cpu", "cpu"), ("h_mem", "mem_pct"), ("h_swap", "swap_pct"), ("h_load1", "load1"), ("h_load5", "load5"), ("h_load15", "load15")):
        if h.get(champ) is not None and not (champ == "swap_pct" and not h.get("swap_total")):
            p.append((cle, "", float(h[champ])))
    for d in h.get("disks") or []:
        if d.get("used_pct") is not None:
            p.append(("h_disk", d["mount"], d["used_pct"]))
        if d.get("used") is not None:
            p.append(("h_disk_o", d["mount"], float(d["used"])))
        if d.get("inodes") and d.get("inodes_pct") is not None:
            p.append(("h_inode", d["mount"], d["inodes_pct"]))
    for i in h.get("net") or []:
        if i.get("rx") is not None:
            p.append(("h_rx", i["iface"], i["rx"]))
        if i.get("tx") is not None:
            p.append(("h_tx", i["iface"], i["tx"]))
    return p


# ── Seuils ──────────────────────────────────────────────────────────────────
def seuils_de(p: Projet | None) -> dict:
    v = dict(DEFAUTS)
    for k, x in ((p.seuils_hote if p else None) or {}).items():
        if k in DEFAUTS and _n(x) is not None:
            v[k] = x
    return v


def valider_seuils(saisie: dict, actuels: dict) -> dict:
    """Seuils complets après saisie partielle ; 422 {champ, message} au premier hors bornes ou incohérent."""
    v = dict(actuels)
    for k, x in saisie.items():
        if x is None:
            continue
        if k not in BORNES:
            raise HTTPException(422, {"champ": k, "message": "réglage inconnu"})
        lo, hi = BORNES[k]
        if isinstance(x, bool) or not isinstance(x, int | float) or not lo <= x <= hi:
            raise HTTPException(422, {"champ": k, "message": f"{LIBELLES[k]} : de {lo:g} à {hi:g}"})
        v[k] = int(x) if k in ("soutien_s", "prevision_j", "prevision_panne_j") else round(float(x), 2)
    if v["disque_panne"] <= v["disque"]:
        raise HTTPException(422, {"champ": "disque_panne", "message": "le seuil de panne du disque doit dépasser celui d'alerte"})
    if v["prevision_panne_j"] >= v["prevision_j"]:
        raise HTTPException(422, {"champ": "prevision_panne_j", "message": "la prévision de panne doit être plus courte que celle d'alerte"})
    return v


# ── Prévision « disque plein » ─────────────────────────────────────────────
def prevision(heures: list[tuple[int, float]], disponible: int | None, t: int) -> dict:
    """Moindres carrés sur des moyennes horaires (début de l'heure, octets utilisés). Fonction pure.

    « insuffisant » : moins de 12 heures relevées ou moins de 24 h couvertes ; « stable » : pente nulle ou négative ;
    « croissance » : jours = disponible ÷ pente quotidienne, date pleine = t + jours."""
    pts = sorted((h, y) for h, y in heures if y is not None)
    base = {"methode": "moindres carrés sur la moyenne horaire de l'espace utilisé, 7 jours au plus", "heures": len(pts)}
    if len(pts) < 2:
        return {**base, "etat": "insuffisant", "couverture_h": 0}
    couverture = pts[-1][0] - pts[0][0] + 3600
    base["couverture_h"] = round(couverture / 3600, 1)
    if len(pts) < PREVISION_HEURES_MIN or couverture < PREVISION_COUVERTURE_S or disponible is None:
        return {**base, "etat": "insuffisant"}
    xs = [(h - pts[0][0]) / 86400 for h, _ in pts]
    ys = [y for _, y in pts]
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True))
    syy = sum((y - my) ** 2 for y in ys)
    pente = sxy / sxx if sxx else 0.0
    r2 = (sxy * sxy) / (sxx * syy) if sxx and syy else 0.0
    base.update(pente_octets_j=round(pente), r2=round(r2, 3))
    if pente <= 0:
        return {**base, "etat": "stable"}
    jours = disponible / pente
    return {**base, "etat": "croissance", "jours": round(jours, 1), "plein_le": int(t + jours * 86400)}


async def previsions(s: AsyncSession, espace_id: str, agent_id: str, releve: dict | None, t: int) -> dict[str, dict]:
    """Prévision de chaque disque du dernier relevé, sur les points `h_disk_o` de l'agent."""
    if not releve:
        return {}
    lignes = (
        await s.execute(
            text(
                """SELECT etiquette, (at / 3600) * 3600 AS h, AVG(valeur) FROM mesures
                WHERE espace_id = :espace AND agent_id = :agent AND cle = 'h_disk_o' AND at >= :debut
                GROUP BY etiquette, h"""
            ),
            {"espace": espace_id, "agent": agent_id, "debut": t - PREVISION_JOURS * 86400},
        )
    ).all()
    par: dict[str, list[tuple[int, float]]] = {}
    for etq, h, moy in lignes:
        par.setdefault(etq, []).append((int(h), float(moy)))
    return {d["mount"]: prevision(par.get(d["mount"], []), d.get("avail"), t) for d in releve.get("disks") or []}


# ── Alertes (règle « hote ») ────────────────────────────────────────────────
def _octets(v: float | None) -> str:
    if v is None:
        return "?"
    for u, f in (("To", 1 << 40), ("Go", 1 << 30), ("Mo", 1 << 20)):
        if v >= f:
            return f"{v / f:.1f} {u}".replace(".", ",")
    return f"{int(v)} o"


def _pct(v: float) -> str:
    return f"{v:.1f}".replace(".", ",") + " %"


async def _ouvrir(
    s: AsyncSession, effets: surveillance.Effets, espace_id: str, cle: str, regle: str, projet: str, titre: str, detail: str, gravite: str, donnees: dict
) -> None:
    """`surveillance.ouvrir`, plus l'atténuation : des seuils desserrés (ou une prévision qui s'allonge) ramènent une
    panne déjà ouverte à « alerte » sans la fermer ni la rouvrir (l'aggravation reste annoncée par `ouvrir`)."""
    a = await surveillance.ouvrir(s, effets, espace_id, cle, regle, projet, titre, detail, gravite, donnees)
    if surveillance.RANG.get(gravite, 0) < surveillance.RANG.get(a.gravite, 0):
        a.gravite, a.maj_le = gravite, maintenant()


async def evaluer(s: AsyncSession, effets: surveillance.Effets, a: Agent, p: Projet, h: dict, t: int) -> None:
    """Seuils du projet sur le relevé `h` (déjà enregistré) et les points récents de l'agent."""
    sv = seuils_de(p)
    nom = p.nom
    base = f"hote:{a.id}"
    # Disque et inodes : le relevé courant (un disque ne se vide ni ne se remplit en 30 s par accident).
    for d in h.get("disks") or []:
        m = d["mount"]
        pct = d.get("used_pct")
        cle = f"{base}:disque:{m}"
        if pct is not None and pct >= sv["disque"]:
            grave = "panne" if pct >= sv["disque_panne"] else "alerte"
            await _ouvrir(
                s,
                effets,
                a.espace_id,
                cle,
                "hote",
                nom,
                f"{nom} · disque {m} à {_pct(pct)}",
                f"{_octets(d.get('avail'))} disponibles sur {_octets(d.get('total'))} · seuil {_pct(sv['disque'] if grave == 'alerte' else sv['disque_panne'])}",
                grave,
                {"mesure": "disque", "point": m, "valeur": pct, "agent": a.id},
            )
        elif pct is not None and pct < sv["disque"] - HYSTERESE:
            await surveillance.resoudre(s, effets, a.espace_id, cle, "retour")
        ip = d.get("inodes_pct")
        cle = f"{base}:inodes:{m}"
        if ip is not None and d.get("inodes") and ip >= sv["inodes"]:
            await _ouvrir(
                s,
                effets,
                a.espace_id,
                cle,
                "hote",
                nom,
                f"{nom} · inodes de {m} à {_pct(ip)}",
                f"{d.get('inodes_free')} inodes libres · seuil {_pct(sv['inodes'])} (des fichiers ne pourront plus être créés)",
                "alerte",
                {"mesure": "inodes", "point": m, "valeur": ip, "agent": a.id},
            )
        elif ip is not None and ip < sv["inodes"] - HYSTERESE:
            await surveillance.resoudre(s, effets, a.espace_id, cle, "retour")
    # Processeur, mémoire, charge : au-dessus pendant TOUTE la durée de soutien (au moins 3 relevés), fermée sous le seuil.
    lignes = (
        await s.execute(
            text(
                """SELECT cle, MIN(valeur), AVG(valeur), COUNT(*), MIN(at) FROM mesures
                WHERE espace_id = :espace AND agent_id = :agent AND cle IN ('h_cpu', 'h_mem', 'h_load1') AND at > :debut
                GROUP BY cle"""
            ),
            {"espace": a.espace_id, "agent": a.id, "debut": t - int(sv["soutien_s"])},
        )
    ).all()
    stats = {c: (float(mn), float(moy), int(n), int(debut)) for c, mn, moy, n, debut in lignes}
    coeurs = h.get("cores") or 1
    minutes = round(sv["soutien_s"] / 60)
    for cle_m, mesure, seuil, libelle in (
        ("h_cpu", "processeur", sv["processeur"], "processeur"),
        ("h_mem", "memoire", sv["memoire"], "mémoire"),
        ("h_load1", "charge", sv["charge"] * coeurs, "charge"),
    ):
        if cle_m not in stats:
            continue
        mn, moy, n, debut = stats[cle_m]
        cle = f"{base}:{mesure}"
        soutenu = n >= 3 and debut <= t - sv["soutien_s"] * 0.8
        if soutenu and mn >= seuil:
            valeur = f"{moy:.2f}".replace(".", ",") if mesure == "charge" else _pct(moy)
            borne = f"{seuil:.2f}".replace(".", ",") + f" ({sv['charge']:g} × {coeurs} cœurs)" if mesure == "charge" else _pct(seuil)
            await _ouvrir(
                s,
                effets,
                a.espace_id,
                cle,
                "hote",
                nom,
                f"{nom} · {libelle} du serveur à {valeur}",
                f"au-dessus de {borne} depuis {minutes} min ({n} relevés)",
                "alerte",
                {"mesure": mesure, "valeur": round(moy, 2), "agent": a.id},
            )
        elif moy < seuil:
            await surveillance.resoudre(s, effets, a.espace_id, cle, "retour")
    # Prévision : une fois par heure et par agent.
    if t - _previsions_le.get(a.id, 0) >= PREVISION_PERIODE_S:
        _previsions_le[a.id] = t
        for m, pv in (await previsions(s, a.espace_id, a.id, h, t)).items():
            cle = f"{base}:prevision:{m}"
            if pv["etat"] == "croissance" and pv["jours"] <= sv["prevision_j"]:
                grave = "panne" if pv["jours"] <= sv["prevision_panne_j"] else "alerte"
                jours = f"{pv['jours']:.1f}".replace(".", ",")
                await _ouvrir(
                    s,
                    effets,
                    a.espace_id,
                    cle,
                    "hote",
                    nom,
                    f"{nom} · disque {m} plein dans {jours} jours",
                    f"+{_octets(pv['pente_octets_j'])} par jour sur {pv['heures']} heures relevées (R² {pv['r2']:.2f})".replace(".", ","),
                    grave,
                    {"mesure": "prevision", "point": m, "jours": pv["jours"], "agent": a.id},
                )
            elif pv["etat"] != "insuffisant":
                await surveillance.resoudre(s, effets, a.espace_id, cle, "retour")


async def recevoir(s: AsyncSession, a: Agent, projet: str, at: int, h: dict, t: int) -> surveillance.Effets:
    """Relevé nettoyé (`propre`) d'un message metrics, dont les points sont déjà ajoutés : relevé gardé, seuils jugés.
    Un relevé ancien (remonté après une coupure) complète l'historique sans juger les seuils."""
    effets: surveillance.Effets = []
    if a.ressources_le is None or at >= a.ressources_le:
        a.ressources, a.ressources_le = h, at
    if abs(t - at) > 180 or h.get("unavailable"):
        return effets
    p = (await s.execute(select(Projet).where(Projet.espace_id == a.espace_id, Projet.nom == projet))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        return effets
    await s.flush()
    await evaluer(s, effets, a, p, h, t)
    return effets


# ── Routes ──────────────────────────────────────────────────────────────────
async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


@r.get("/projets/{nom}/hote")
async def vue(
    nom: str,
    fenetre: int = Query(21600, ge=900, le=8 * 86400),
    fin: int | None = None,
    c: Courant = Depends(courant),
    s: AsyncSession = Depends(session, scope="function"),
):
    """Dernier relevé, séries en 60 cases (moyenne et maximum par case), prévision de chaque disque, seuils, alertes."""
    p, a = await _projet(s, c, nom)
    e = await s.get(Espace, c.espace_id)
    t = maintenant()
    fin = min(fin or t + 1, t + 1)  # le relevé de cette seconde compte
    debut, cases = fin - fenetre, 60
    pas = fenetre // cases
    series: dict[tuple, dict] = {}
    if a is not None:
        for cle, etq, b, moy, maxi in (
            await s.execute(
                text(
                    f"""SELECT cle, etiquette, LEAST(FLOOR((at - :debut) / :pas)::int, {cases - 1}) AS b, AVG(valeur), MAX(valeur)
                    FROM mesures WHERE espace_id = :espace AND agent_id = :agent AND cle LIKE 'h\\_%' AND at >= :debut AND at < :fin
                    GROUP BY cle, etiquette, b"""
                ),
                {"debut": debut, "fin": fin, "pas": pas, "espace": c.espace_id, "agent": a.id},
            )
        ).all():
            x = series.setdefault((cle, etq), {"cle": cle, "etiquette": etq, "moy": [None] * cases, "max": [None] * cases})
            x["moy"][b], x["max"][b] = round(float(moy), 3), round(float(maxi), 3)
    alertes = (
        await s.execute(select(Alerte).where(Alerte.espace_id == c.espace_id, Alerte.projet == p.nom, Alerte.regle == "hote", Alerte.etat.in_(surveillance.ACTIVES)))
    ).scalars()
    releve = a.ressources if a is not None else None
    return {
        "agent": {"id": a.id, "hote": a.hote, "version": a.version, "systeme": a.systeme} if a is not None else None,
        "releve": releve,
        "releve_le": a.ressources_le if a is not None else None,
        "debut": debut,
        "fin": fin,
        "pas": pas,
        "cases": cases,
        "series": list(series.values()),
        "previsions": await previsions(s, c.espace_id, a.id, releve, t) if a is not None else {},
        "seuils": seuils_de(p),
        "defauts": DEFAUTS,
        "bornes": {k: list(v) for k, v in BORNES.items()},
        "droit": formules.droits(e).ressources_hote,
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
        "alertes": [surveillance.vue_alerte(x) for x in alertes],
    }


class SaisieSeuils(BaseModel):
    model_config = ConfigDict(extra="forbid")
    disque: float | None = None
    disque_panne: float | None = None
    inodes: float | None = None
    memoire: float | None = None
    processeur: float | None = None
    charge: float | None = None
    soutien_s: int | None = None
    prevision_j: int | None = None
    prevision_panne_j: int | None = None
    defauts: bool = False  # revenir aux valeurs par défaut


@r.put("/projets/{nom}/hote/seuils")
async def regler(nom: str, x: SaisieSeuils, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Seuils du projet, par un gestionnaire (§38). Le relevé suivant de l'agent est jugé avec eux."""
    p, _ = await _projet(s, c, nom)
    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    if not formules.droits(e).ressources_hote:
        d = formules.droits(e)
        message = f"Seuils de l'hôte indisponibles avec {d.libelle}."
        raise HTTPException(402, {"code": "limite_formule", "ressource": "ressources_hote", "formule": d.nom, "message": message})
    saisie = x.model_dump(exclude={"defauts"})
    v = dict(DEFAUTS) if x.defauts else valider_seuils(saisie, seuils_de(p))
    p.seuils_hote = None if x.defauts else {k: v[k] for k in DEFAUTS if v[k] != DEFAUTS[k]} or None
    await journal.inscrire(s, c.espace_id, "hote.seuils", {"projet": p.nom, "seuils": v, "par": c.utilisateur.id})
    _previsions_le.pop(p.agent_id or "", None)  # la prévision se rejuge au relevé suivant
    return {"seuils": seuils_de(p)}
