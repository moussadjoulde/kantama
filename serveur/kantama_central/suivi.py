"""Lot N2 : branchements à la pile de suivi existante (docs/protocole-central-agent.md §54, décisions D317 à D326).

L'agent lit LUI-MÊME, en local, les sources déclarées dans `kantama.yaml` (bloc `observability`) : Prometheus (requêtes
PromQL déclarées), Loki (recherche à la demande dans un flux déclaré), GlitchTip, Uptime Kuma, Umami. Le central :
  - garde la dernière lecture de chaque source (`agents.suivi`), nettoyée et bornée ;
  - garde la valeur de chaque requête PromQL et l'état de chaque moniteur dans `mesures` (clés `prom`, `kuma`, 8 jours) ;
  - juge les alertes (règle `suivi`) : seuils `warn` / `critical` d'une requête, moniteur en panne, source injoignable
    trois fois de suite ;
  - relaie une recherche Loki de la console à l'agent et la réponse (masquée par l'agent) à la console, sans la garder.

Aucune requête ne part du central vers la pile de suivi, et il ne voit aucun jeton (variables chiffrées pour l'agent).
"""

from __future__ import annotations

import asyncio
import contextlib
import math
import secrets as _secrets

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, surveillance, webhooks
from .auth import Courant, courant
from .connexions import registre
from .crypto import maintenant
from .db import fabrique, session
from .modeles import Agent, Alerte, Espace, Mesure, Projet

r = APIRouter(prefix="/v1", tags=["suivi"])

GENRES = ("prometheus", "loki", "glitchtip", "uptime_kuma", "umami")
ECHECS_ALERTE = 3  # lectures en échec de suite avant l'alerte « source injoignable »
FRAICHEUR = 600  # une lecture plus ancienne ne juge plus rien
DELAI_LOKI = 20.0


def _n(x, borne: float = 1e15) -> float | None:
    if isinstance(x, bool) or not isinstance(x, int | float) or isinstance(x, float) and not math.isfinite(x):
        return None
    return float(x) if -borne <= x <= borne else None


def _t(x, n: int) -> str:
    return x[:n] if isinstance(x, str) else ""


def _requete(q: dict) -> dict:
    series = (
        [{"labels": _t(x.get("labels"), 300), "value": _n(x.get("value"))} for x in (q.get("series") or [])[:10] if isinstance(x, dict)]
        if isinstance(q.get("series"), list)
        else []
    )
    return {
        "id": _t(q.get("id"), 48),
        "label": _t(q.get("label"), 80),
        "unit": _t(q.get("unit"), 12),
        "warn": _n(q.get("warn")),
        "critical": _n(q.get("critical")),
        "below": q.get("below") is True,
        "value": _n(q.get("value")),
        "series": series,
        "error": _t(q.get("error"), 300) or None,
    }


def propre_source(x: dict) -> dict | None:
    """Une source du message « observability », réduite à ce que le central accepte."""
    if not isinstance(x, dict) or x.get("kind") not in GENRES or not _t(x.get("name"), 32):
        return None
    k = x["kind"]
    v = {
        "name": _t(x["name"], 32),
        "label": _t(x.get("label"), 80),
        "kind": k,
        "url": _t(x.get("url"), 200),
        "env": _t(x.get("env"), 32),
        "token": _t(x.get("token"), 128) or None,  # NOM de la variable, jamais sa valeur
        "every": int(_n(x.get("every"), 86400) or 0),
        "at": int(_n(x.get("at"), 1e11) or 0),
        "ok": x.get("ok") is True,
        "error": _t(x.get("error"), 300) or None,
        "latency_ms": _n(x.get("latency_ms"), 1e7),
    }
    d = x.get(k) if isinstance(x.get(k), dict) else {}
    if k == "prometheus":
        v["queries"] = [_requete(q) for q in (d.get("queries") or [])[:20] if isinstance(q, dict) and _t(q.get("id"), 48)]
    elif k == "uptime_kuma":
        v["monitors"] = [
            {
                "id": int(_n(m.get("id"), 1e9) or 0),
                "name": _t(m.get("name"), 120),
                "status": m.get("status") if m.get("status") in ("up", "down", "pending", "maintenance") else "inconnu",
                "ping": _n(m.get("ping"), 1e7),
                "uptime_24h": _n(m.get("uptime_24h"), 1),
                "msg": _t(m.get("msg"), 200),
                "time": _t(m.get("time"), 40),
            }
            for m in (d.get("monitors") or [])[:50]
            if isinstance(m, dict)
        ]
    elif k == "glitchtip":
        v["issues"] = [
            {
                "id": _t(i.get("id"), 40),
                "short_id": _t(i.get("short_id"), 40),
                "title": _t(i.get("title"), 300),
                "culprit": _t(i.get("culprit"), 200),
                "count": int(_n(i.get("count")) or 0),
                "users": int(_n(i.get("users")) or 0),
                "level": _t(i.get("level"), 16),
                "first_seen": _t(i.get("first_seen"), 40),
                "last_seen": _t(i.get("last_seen"), 40),
                "project": _t(i.get("project"), 64),
            }
            for i in (d.get("issues") or [])[:20]
            if isinstance(i, dict)
        ]
    elif k == "umami":
        v["umami"] = {c: _n(d.get(c)) for c in ("pageviews", "visitors", "visits", "bounces", "totaltime", "active")}
    elif k == "loki":
        v["streams"] = [_t(f, 300) for f in (d.get("streams") or [])[:10] if isinstance(f, str)]
    return v


def depasse(q: dict) -> str | None:
    """« panne », « alerte » ou None : la valeur d'une requête au regard de ses seuils, franchis strictement (au-dessus ;
    `below` : au-dessous, pour une disponibilité ou un nombre de cibles en ligne)."""
    v = q.get("value")
    if v is None:
        return None
    au_dela = (lambda s: v < s) if q.get("below") else (lambda s: v > s)  # franchi = strictement au-delà
    if q.get("critical") is not None and au_dela(q["critical"]):
        return "panne"
    if q.get("warn") is not None and au_dela(q["warn"]):
        return "alerte"
    return None


def _nombre(v: float | None, unite: str) -> str:
    if v is None:
        return "?"
    s = f"{v:.4g}".replace(".", ",")
    return f"{s} {unite}".strip()


async def recevoir(agent_id: str, m: dict) -> None:
    """Message « observability » : dernière lecture gardée, points ajoutés, alertes jugées."""
    t = maintenant()
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet = surveillance._projet_de(a)
        if not projet:
            return
        sources = [x for x in (propre_source(y) for y in (m.get("sources") or [])[:10]) if x]
        avant = {x["name"]: x for x in ((a.suivi or {}).get("sources") or [])}
        points: list[Mesure] = []
        base = {"espace_id": a.espace_id, "agent_id": a.id, "projet": projet, "service": "", "env": ""}
        for x in sources:
            prec = avant.get(x["name"])
            x["echecs"] = 0 if x["ok"] else ((prec or {}).get("echecs", 0) + (1 if not prec or prec.get("at") != x["at"] else 0))
            frais = abs(t - x["at"]) <= FRAICHEUR
            nouveau = not prec or prec.get("at") != x["at"]
            if nouveau:
                for q in x.get("queries") or []:
                    if q["value"] is not None:
                        points.append(Mesure(cle="prom", etiquette=f"{x['name']}/{q['id']}"[:160], at=x["at"] or t, valeur=q["value"], **base))
                for mo in x.get("monitors") or []:
                    if mo["status"] in ("up", "down"):
                        points.append(
                            Mesure(cle="kuma", etiquette=f"{x['name']}/{mo['name']}"[:160], at=x["at"] or t, valeur=1.0 if mo["status"] == "up" else 0.0, **base)
                        )
            if frais and nouveau:
                await _juger(s, effets, a, projet, x)
        s.add_all(points[:400])
        a.suivi, a.suivi_le = {"sources": sources, "at": int(_n(m.get("at"), 1e11) or t)}, t
        # Une source qui n'est plus déclarée : ses alertes se ferment.
        noms = {x["name"] for x in sources}
        for al in (
            await s.execute(
                select(Alerte).where(Alerte.espace_id == a.espace_id, Alerte.regle == "suivi", Alerte.etat.in_(surveillance.ACTIVES), Alerte.cle.like(f"suivi:{a.id}:%"))
            )
        ).scalars():
            if al.cle.split(":")[2] not in noms:
                await surveillance.resoudre(s, effets, a.espace_id, al.cle, "retiree")
        await s.commit()
    if effets:
        webhooks.notifier(effets)


async def _juger(s: AsyncSession, effets: surveillance.Effets, a: Agent, projet: str, x: dict) -> None:
    nom, base = x["name"], f"suivi:{a.id}:{x['name']}"
    libelle = x["label"] or nom
    if x["ok"]:
        await surveillance.resoudre(s, effets, a.espace_id, f"{base}:source", "retour")
    elif x["echecs"] >= ECHECS_ALERTE:
        await surveillance.ouvrir(
            s,
            effets,
            a.espace_id,
            f"{base}:source",
            "suivi",
            projet,
            f"{projet} · {libelle} injoignable par l'agent",
            f"{x['echecs']} lectures en échec de suite · {x['error'] or 'erreur'}",
            "alerte",
            {"source": nom, "agent": a.id},
        )
    for q in x.get("queries") or []:
        cle = f"{base}:prom:{q['id']}"
        if q["value"] is None:
            continue
        grave = depasse(q)
        if grave:
            seuil = q["critical"] if grave == "panne" else q["warn"]
            sens = "sous" if q["below"] else "au-delà de"
            await surveillance.ouvrir(
                s,
                effets,
                a.espace_id,
                cle,
                "suivi",
                projet,
                f"{projet} · {q['label']} à {_nombre(q['value'], q['unit'])}",
                f"{sens} {_nombre(seuil, q['unit'])} ({'critical' if grave == 'panne' else 'warn'}, kantama.yaml) · {libelle}",
                grave,
                {"source": nom, "requete": q["id"], "valeur": q["value"], "agent": a.id},
            )
            al = await surveillance.active(s, a.espace_id, cle)
            if al is not None and surveillance.RANG.get(grave, 0) < surveillance.RANG.get(al.gravite, 0):
                al.gravite, al.maj_le = grave, maintenant()  # redescendue sous le seuil critique : atténuée, pas fermée
        else:
            await surveillance.resoudre(s, effets, a.espace_id, cle, "retour")
    for mo in x.get("monitors") or []:
        cle = f"{base}:kuma:{mo['id']}"
        if mo["status"] == "down":
            await surveillance.ouvrir(
                s,
                effets,
                a.espace_id,
                cle,
                "suivi",
                projet,
                f"{projet} · {mo['name']} en panne (Uptime Kuma)",
                f"{mo['msg'] or 'moniteur en panne'} · {libelle}",
                "panne",
                {"source": nom, "moniteur": mo["name"], "agent": a.id},
            )
        elif mo["status"] == "up":
            await surveillance.resoudre(s, effets, a.espace_id, cle, "retour")


# ── Recherche Loki relayée ──────────────────────────────────────────────────
_attentes: dict[str, tuple[str, asyncio.Future]] = {}


def reponse_loki(agent_id: str, m: dict) -> None:
    """Message « loki » de l'agent : remis à la seule demande en attente qui porte cet identifiant, adressée à CET agent."""
    ident = m.get("id")
    attente = _attentes.get(ident) if isinstance(ident, str) else None
    if attente is None or attente[0] != agent_id:
        return
    with contextlib.suppress(asyncio.InvalidStateError):
        attente[1].set_result(m)


async def _demander_loki(agent_id: str, demande: dict) -> dict:
    ident = "lki_" + _secrets.token_urlsafe(12)
    fut: asyncio.Future = asyncio.get_running_loop().create_future()
    _attentes[ident] = (agent_id, fut)
    try:
        if not await registre.envoyer(agent_id, {"type": "loki_request", "request": {**demande, "id": ident}}):
            raise HTTPException(503, "Recherche indisponible : agent hors ligne.")
        return await asyncio.wait_for(asyncio.shield(fut), DELAI_LOKI)
    except TimeoutError as e:
        raise HTTPException(503, "Recherche indisponible : l'agent n'a pas répondu à temps (agent d'avant ce lot ?).") from e
    finally:
        _attentes.pop(ident, None)
        if not fut.done():
            fut.cancel()


# ── Routes ──────────────────────────────────────────────────────────────────
async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None, Espace]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None), await s.get(Espace, c.espace_id)


def _droit(e: Espace) -> None:
    d = formules.droits(e)
    if not d.branchements_suivi:
        message = f"Les branchements à la pile de suivi sont indisponibles avec {d.libelle}."
        raise HTTPException(402, {"code": "limite_formule", "ressource": "branchements_suivi", "formule": d.nom, "message": message})


@r.get("/projets/{nom}/suivi")
async def vue(
    nom: str,
    fenetre: int = Query(21600, ge=900, le=8 * 86400),
    c: Courant = Depends(courant),
    s: AsyncSession = Depends(session, scope="function"),
):
    """Dernière lecture de chaque source, séries des requêtes PromQL et des moniteurs (60 cases), alertes `suivi`."""
    p, a, e = await _projet(s, c, nom)
    t = maintenant()
    fin, cases = t + 1, 60
    debut, pas = fin - fenetre, fenetre // cases
    series: dict[tuple, dict] = {}
    if a is not None:
        for cle, etq, b, moy, mini, maxi in (
            await s.execute(
                text(
                    f"""SELECT cle, etiquette, LEAST(FLOOR((at - :debut) / :pas)::int, {cases - 1}) AS b, AVG(valeur), MIN(valeur), MAX(valeur)
                    FROM mesures WHERE espace_id = :espace AND agent_id = :agent AND cle IN ('prom', 'kuma') AND at >= :debut AND at < :fin
                    GROUP BY cle, etiquette, b"""
                ),
                {"debut": debut, "fin": fin, "pas": pas, "espace": c.espace_id, "agent": a.id},
            )
        ).all():
            x = series.setdefault((cle, etq), {"cle": cle, "etiquette": etq, "moy": [None] * cases, "min": [None] * cases, "max": [None] * cases})
            x["moy"][b], x["min"][b], x["max"][b] = round(float(moy), 6), round(float(mini), 6), round(float(maxi), 6)
    alertes = (
        await s.execute(select(Alerte).where(Alerte.espace_id == c.espace_id, Alerte.projet == p.nom, Alerte.regle == "suivi", Alerte.etat.in_(surveillance.ACTIVES)))
    ).scalars()
    instantane = (a.suivi or {}) if a is not None else {}
    return {
        "agent": {"id": a.id, "hote": a.hote, "version": a.version, "en_ligne": registre.connecte(a.id)} if a is not None else None,
        "sources": instantane.get("sources") or [],
        "lu_le": a.suivi_le if a is not None else None,
        "debut": debut,
        "fin": fin,
        "pas": pas,
        "cases": cases,
        "series": list(series.values()),
        "alertes": [surveillance.vue_alerte(x) for x in alertes],
        "droit": formules.droits(e).branchements_suivi,
    }


@r.post("/projets/{nom}/suivi/actualiser", status_code=202)
async def actualiser(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Demande à l'agent de relire toutes ses sources maintenant (lecture seule, sans signature)."""
    p, a, e = await _projet(s, c, nom)
    _droit(e)
    if a is None or a.statut != "approved":
        raise HTTPException(409, "Ce projet n'a pas d'agent approuvé.")
    if not await registre.envoyer(a.id, {"type": "observability_refresh"}):
        raise HTTPException(503, "Agent hors ligne.")
    return {"demande": True}


@r.get("/projets/{nom}/suivi/loki")
async def loki(
    nom: str,
    source: str = Query(..., pattern="^[a-z][a-z0-9_-]{0,31}$"),
    flux: int = Query(0, ge=0, le=9),
    texte: str = Query("", max_length=200),
    depuis: int | None = None,
    jusqua: int | None = None,
    limite: int = Query(200, ge=1, le=1000),
    c: Courant = Depends(courant),
    s: AsyncSession = Depends(session, scope="function"),
):
    """Relaie la recherche à l'agent (qui ne lit QUE le flux déclaré choisi, et masque chaque ligne) ; rien n'est gardé."""
    p, a, e = await _projet(s, c, nom)
    _droit(e)
    if a is None or a.statut != "approved":
        raise HTTPException(409, "Ce projet n'a pas d'agent approuvé.")
    src = next((x for x in ((a.suivi or {}).get("sources") or []) if x.get("name") == source and x.get("kind") == "loki"), None)
    if src is None:
        raise HTTPException(404, "Source Loki non déclarée dans kantama.yaml.")
    if flux >= len(src.get("streams") or []):
        raise HTTPException(422, {"champ": "flux", "message": "flux non déclaré"})
    if "\n" in texte or "\r" in texte:
        raise HTTPException(422, {"champ": "texte", "message": "une seule ligne"})
    t = maintenant() * 1000
    jusqua = min(jusqua or t, t)
    depuis = depuis if depuis and depuis < jusqua else jusqua - 3600_000
    if jusqua - depuis > 7 * 86400_000:
        raise HTTPException(422, {"champ": "depuis", "message": "fenêtre de 7 jours au plus"})
    await s.commit()  # rien à écrire ; la connexion est libérée pendant l'attente
    rep = await _demander_loki(a.id, {"source": source, "stream": flux, "text": texte, "since": depuis, "until": jusqua, "limit": limite})
    if rep.get("error"):
        raise HTTPException(502, f"L'agent n'a pas pu lire Loki : {_t(rep['error'], 300)}")
    lignes = [
        {"at": int(_n(x.get("at"), 1e14) or 0), "labels": _t(x.get("labels"), 300), "text": _t(x.get("text"), 4000)}
        for x in (rep.get("lines") or [])[:1000]
        if isinstance(x, dict)
    ]
    return {"lines": lignes, "total": len(lignes), "truncated": rep.get("truncated") is True, "query": _t(rep.get("query"), 600), "since": depuis, "until": jusqua}
