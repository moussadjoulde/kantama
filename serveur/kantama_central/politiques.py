"""Politiques signées (lot I, docs/protocole-central-agent.md §47, décisions D206 et suivantes).

La politique — périodes de gel, plages horaires, règles par environnement et par action — vit CHEZ L'AGENT
(`politique.json`), ne change que par ordre signé de gouvernance et s'applique là-bas, avant le reçu, quel que
soit le transport. Le central :
  - la REFLÈTE (inventaire `policy` de l'agent) pour l'afficher et pour dire, avant la signature, qu'un ordre
    sera refusé ; il juge avec ce que l'agent annonce (gels, intervalles UTC des plages calculés par l'agent dans
    SON fuseau, règles), à l'heure estimée de l'agent ;
  - PRÉPARE les ordres (core.freeze.set, core.freeze.lift, core.policy.set avec sa pièce jointe,
    core.policy.clear) et applique la formule (`politiques` : gel / plages / completes) ;
  - n'empêche JAMAIS un ordre d'être signé ou transmis à cause d'une politique : seul l'agent décide (il refuse,
    reçu signé à l'appui) ; un agent qui n'annonce pas de politique n'est jamais présenté comme protégé.
"""

from __future__ import annotations

import json
import re
import zoneinfo

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import domaines, equipe, formules, surveillance, webhooks
from .auth import Courant, courant
from .crypto import b64, maintenant, sha256
from .db import fabrique, session
from .modeles import Agent, Alerte, Espace, Ordre, Projet

r = APIRouter(prefix="/v1", tags=["politiques"])

GELER, DEGELER, DEFINIR, EFFACER = "core.freeze.set", "core.freeze.lift", "core.policy.set", "core.policy.clear"
ACTIONS = (GELER, DEGELER, DEFINIR, EFFACER)
# Les mêmes que l'agent (politique.Secours, politique.Exempte) : il les applique, le central les affiche.
SECOURS = ("core.rollback", "core.compose.rollback", "core.service.restart", "core.preview.remove", "core.backup.run", "core.backup.test")
# Lot J : ni l'annulation d'un ordre planifié, ni l'attente d'une sonde (lecture seule), ni l'enveloppe d'une procédure
# (chaque étape est jugée à sa place). Lot L : ni l'opposition à un ordre d'urgence (D265 ; révision du 2026-11-17 : le
# central l'avait oubliée, il la disait « refusée par le gel » et proposait d'en faire un ordre d'urgence).
EXEMPTES = (
    "core.trust.",
    "core.member.",
    "core.rp.",
    "core.space.",
    "core.freeze.",
    "core.policy.",
    "core.project.",
    "core.schedule.",
    "core.procedure.",
    "core.probe.",
    "core.drift.",
    "core.emergency.",
)
GEL_MAX_S = 30 * 86400
JOURS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
NIVEAUX = {"gel": 0, "plages": 1, "completes": 2}
LIBELLES_DROIT = {"gel": "gel de production", "plages": "gel et plages horaires", "completes": "gel, plages horaires et règles par action"}
_HEURE = re.compile(r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$")
_FUSEAU = re.compile(r"^(?:UTC|[A-Z][A-Za-z_]+(?:/[A-Za-z0-9_+-]+){1,2})$")
_ACTION = re.compile(r"^[a-z][a-z0-9_.-]{0,95}$")
# Base des fuseaux de la machine, si elle en a une (sinon la forme seule : l'agent, qui embarque la sienne, tranche).
_FUSEAUX = zoneinfo.available_timezones()


def exempte(action: str) -> bool:
    return action.startswith(EXEMPTES)


def de_secours(action: str) -> bool:
    return action in SECOURS


# ── Reflet de l'agent ───────────────────────────────────────────────────────
def politique_de(a: Agent | None) -> dict | None:
    """Ce que l'agent annonce (None : agent d'avant le lot I, qui n'applique aucune politique)."""
    p = (a.inventaire or {}).get("policy") if a is not None else None
    return p if isinstance(p, dict) else None


def heure_agent(a: Agent | None, t: int) -> int:
    """Heure de JUGEMENT de l'agent, estimée : son horloge à l'inventaire, avancée du temps écoulé depuis."""
    p = politique_de(a)
    if p is None or not isinstance(p.get("clock"), int) or not a.inventaire_le:
        return t
    return int(p["clock"]) + (t - int(a.inventaire_le))


def decalage(a: Agent | None) -> int | None:
    """Écart (s) entre l'horloge de jugement de l'agent et celle du central, à la réception de l'inventaire."""
    p = politique_de(a)
    if p is None or not isinstance(p.get("clock"), int) or not a.inventaire_le:
        return None
    return int(p["clock"]) - int(a.inventaire_le)


def document_de(p: dict | None) -> dict:
    """La part « politique » (sans les gels), au format de la pièce jointe de core.policy.set. Lot L : avec la section
    emergency si l'agent en applique une."""
    p = p or {}
    d = {"version": 1, "timezone": p.get("timezone") or "UTC", "windows": list(p.get("windows") or []), "rules": list(p.get("rules") or [])}
    if isinstance(p.get("emergency"), dict):
        d["emergency"] = p["emergency"]
    return d


def juger(p: dict | None, env: str, action: str, t: int) -> dict:
    """Ce que l'agent fera de cet ordre à l'instant `t` (son heure), d'après ce qu'il annonce.

    etat : « permis », « refuse », « inconnu » (plages au-delà de l'horizon annoncé), « non_protege » (agent ancien).
    """
    if p is None:
        return {"etat": "non_protege", "raison": "Cet agent n'applique aucune politique (agent à mettre à jour) : ni gel ni plage ne le protègent.", "min_signers": 0}
    if exempte(action):
        return {"etat": "permis", "raison": None, "min_signers": 0}
    if p.get("unreadable"):
        if de_secours(action):
            return {"etat": "permis", "raison": "geste de secours", "min_signers": 0}
        return {"etat": "refuse", "raison": "politique illisible sur l'agent : il refuse tout ordre jusqu'à ce qu'une politique signée la remplace", "min_signers": 0}
    if de_secours(action):
        return {"etat": "permis", "raison": "geste de secours : permis pendant un gel et hors des plages", "min_signers": 0}
    for g in p.get("freezes") or []:
        if isinstance(g, dict) and g.get("env") == env and isinstance(g.get("until"), int) and t < g["until"]:
            raison = f" ({g['reason']})" if g.get("reason") else ""
            return {
                "etat": "refuse",
                "raison": f"refusé par la politique de l'agent : gel de {env} jusqu'au {g.get('until_local') or g['until']}{raison}",
                "regle": "gel",
                "jusqua": g["until"],
                "min_signers": 0,
            }
    ouvert = (p.get("open") or {}).get(env)
    if isinstance(ouvert, list):
        horizon = p.get("open_horizon") or [0, 0]
        if not (isinstance(horizon, list) and len(horizon) == 2 and horizon[0] <= t < horizon[1]):
            return {"etat": "inconnu", "raison": f"plages de {env} : l'agent n'a pas annoncé d'horaire pour cette date ; il en jugera à son heure", "min_signers": 0}
        if not any(isinstance(i, list) and len(i) == 2 and i[0] <= t < i[1] for i in ouvert):
            prochaine = next((i[0] for i in ouvert if isinstance(i, list) and len(i) == 2 and i[0] > t), None)
            resume = (p.get("summary") or {}).get(env, "")
            return {
                "etat": "refuse",
                "raison": f"refusé par la politique de l'agent : hors des heures autorisées en {env} ({resume} {p.get('timezone') or 'UTC'})",
                "regle": "plage",
                "jusqua": prochaine,
                "min_signers": 0,
            }
    n = 0
    for x in p.get("rules") or []:
        if not isinstance(x, dict) or x.get("env") != env or x.get("action") != action:
            continue
        if x.get("deny"):
            return {"etat": "refuse", "raison": f"refusé par la politique de l'agent : {action} est interdite en {env}", "regle": "deny", "min_signers": 0}
        if isinstance(x.get("min_signers"), int):
            n = max(n, x["min_signers"])
    return {"etat": "permis", "raison": f"la politique exige {n} membres distincts" if n > 1 else None, "min_signers": n}


def min_signers(a: Agent | None, env: str, action: str) -> int:
    """Membres distincts exigés par une règle de la politique de l'agent (0 : aucune)."""
    p = politique_de(a)
    if p is None or exempte(action) or de_secours(action):
        return 0
    n = 0
    for x in p.get("rules") or []:
        if isinstance(x, dict) and x.get("env") == env and x.get("action") == action and isinstance(x.get("min_signers"), int):
            n = max(n, x["min_signers"])
    return n


# ── Contrôles (les mêmes que l'agent, qui les refait) ───────────────────────
def _minutes(h: str) -> int:
    return int(h[:2]) * 60 + int(h[3:])


def controler(doc: object, envs: list[str], actions: set[str]) -> str | None:
    """Raison du refus d'un document de politique ; None s'il est bien formé pour cet agent."""
    if not isinstance(doc, dict) or set(doc) - {"version", "timezone", "windows", "rules", "emergency"}:
        return "document attendu : version, timezone, windows, rules (et emergency)"
    if doc.get("version") != 1:
        return "version 1 attendue"
    tz = doc.get("timezone")
    if not isinstance(tz, str) or not _FUSEAU.match(tz) or (_FUSEAUX and tz not in _FUSEAUX):
        return "fuseau IANA attendu (Africa/Conakry, Europe/Paris, UTC…)"
    plages, regles = doc.get("windows"), doc.get("rules")
    if not isinstance(plages, list) or not isinstance(regles, list) or len(plages) > 56 or len(regles) > 200:
        return "au plus 56 plages et 200 règles"
    for w in plages:
        if not isinstance(w, dict) or set(w) != {"env", "days", "from", "to"}:
            return "plage : env, days, from, to"
        if w["env"] not in envs:
            return f"plage : environnement {w['env']!r} inconnu de cet agent"
        jours = w["days"]
        if not isinstance(jours, list) or not jours or len(set(jours)) != len(jours) or any(j not in JOURS for j in jours):
            return f"plage {w['env']} : jours invalides"
        if not all(isinstance(w[k], str) and _HEURE.match(w[k]) for k in ("from", "to")) or w["from"] == "24:00" or _minutes(w["from"]) >= _minutes(w["to"]):
            return f"plage {w['env']} : heures HH:MM, début avant fin"
    vues = set()
    for x in regles:
        if not isinstance(x, dict) or set(x) - {"env", "action", "min_signers", "deny"} or "env" not in x or "action" not in x:
            return "règle : env, action, et deny ou min_signers"
        if x["env"] not in envs:
            return f"règle : environnement {x['env']!r} inconnu de cet agent"
        a = x["action"]
        if not isinstance(a, str) or not _ACTION.match(a) or exempte(a) or de_secours(a):
            return f"règle : {a} ne peut pas être visée (gouvernance, état du projet ou geste de secours)"
        if a not in actions:
            return f"règle : action {a} absente de la liste fermée de cet agent"
        deny, n = x.get("deny", False), x.get("min_signers", 0)
        if deny not in (True, False) or not isinstance(n, int) or (deny is True) == (n != 0) or (n and not 2 <= n <= 5):
            return f"règle {a} en {x['env']} : soit deny, soit min_signers de 2 à 5"
        if (x["env"], a) in vues:
            return f"règle en double pour {a} en {x['env']}"
        vues.add((x["env"], a))
    if "emergency" in doc:
        # Lot L : section d'urgence, contrôlée comme l'agent la contrôle (il la refait).
        from . import urgence

        return urgence.controler_section(doc["emergency"], envs, actions)
    return None


def _grille(plages: list[dict]) -> set[int]:
    if not plages:
        return set(range(7 * 1440))
    g: set[int] = set()
    for w in plages:
        for j in w["days"]:
            b = JOURS.index(j) * 1440
            g.update(range(b + _minutes(w["from"]), b + _minutes(w["to"])))
    return g


def desserre(ancien: dict, nouveau: dict) -> list[str]:
    """Ce que `nouveau` desserre par rapport à `ancien` (politique.Desserre de l'agent, qui tranche)."""
    r: list[str] = []
    aw, nw = ancien.get("windows") or [], nouveau.get("windows") or []
    if ancien.get("timezone") != nouveau.get("timezone") and aw:
        r.append(f"fuseau {ancien.get('timezone')} → {nouveau.get('timezone')} (les plages glissent)")
    else:
        for env in sorted({w["env"] for w in aw} | {w["env"] for w in nw}):
            if _grille([w for w in nw if w["env"] == env]) - _grille([w for w in aw if w["env"] == env]):
                r.append(f"plages élargies en {env}")
    for x in ancien.get("rules") or []:
        y = next((z for z in nouveau.get("rules") or [] if z["env"] == x["env"] and z["action"] == x["action"]), None)
        if y is None:
            r.append(f"règle retirée : {x['action']} en {x['env']}")
        elif x.get("deny") and not y.get("deny"):
            r.append(f"{x['action']} de nouveau permise en {x['env']}")
        elif not x.get("deny") and not y.get("deny") and y.get("min_signers", 0) < x.get("min_signers", 0):
            r.append(f"{x['action']} en {x['env']} : {y.get('min_signers')} membres au lieu de {x.get('min_signers')}")
    from . import urgence

    return r + urgence.desserre(ancien.get("emergency"), nouveau.get("emergency"))


def droit_requis(doc: dict) -> str:
    return "completes" if doc.get("rules") else "plages" if doc.get("windows") else "gel"


def refus_formule(d: formules.Droits, requis: str) -> HTTPException:
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "politiques",
            "formule": d.nom,
            "requis": requis,
            "message": f"La formule {d.libelle} comprend : {LIBELLES_DROIT[d.politiques]}. "
            + ("Les plages horaires demandent Équipe ou Entreprise." if requis == "plages" else "Les règles par action demandent Entreprise.")
            + " Une politique déjà en place reste appliquée par l'agent ; on peut toujours la desserrer ou l'effacer.",
        },
    )


# ── Vues ────────────────────────────────────────────────────────────────────
def vue_politique(p: dict | None) -> dict | None:
    if p is None:
        return None
    return {
        k: p.get(k)
        for k in (
            "sha256",
            "timezone",
            "freezes",
            "windows",
            "rules",
            "set_at",
            "set_by_order",
            "unreadable",
            "open",
            "open_horizon",
            "summary",
            "clock",
            "emergency",
            "emergency_v",
        )
        if k in p
    }


async def _agents(s: AsyncSession, espace_id: str) -> list[tuple[Agent, Projet]]:
    lignes = (
        await s.execute(
            select(Agent, Projet)
            .join(Projet, Projet.agent_id == Agent.id)
            .where(Agent.espace_id == espace_id, Agent.statut == "approved", Projet.retire_le.is_(None))
            .order_by(Projet.nom)
        )
    ).all()
    return [(a, p) for a, p in lignes]


def _decls(p: Projet) -> dict[str, dict]:
    return {d["id"]: d for d in (p.actions or []) if isinstance(d, dict) and isinstance(d.get("id"), str)}


async def vue(s: AsyncSession, c: Courant) -> dict:
    e = await s.get(Espace, c.espace_id)
    d = formules.droits(e)
    t = maintenant()
    agents, calendrier = [], []
    for a, p in await _agents(s, c.espace_id):
        pol = politique_de(a)
        decls = _decls(p)
        ta = heure_agent(a, t)
        envs = list(p.environnements or [])
        brouillons = (
            (
                await s.execute(
                    select(Ordre).where(Ordre.agent_id == a.id, Ordre.action.in_(ACTIONS), Ordre.statut.in_(("draft", "waiting", "sent"))).order_by(Ordre.cree_le.desc())
                )
            )
            .scalars()
            .all()
        )
        agents.append(
            {
                "agent": {"id": a.id, "hote": a.hote, "version": a.version, "connecte": bool(a.dernier_signe and t - a.dernier_signe < 90)},
                "projet": p.nom,
                "libelle": p.libelle or p.nom,
                "environnements": envs,
                "applique": pol is not None and GELER in decls,
                "urgence_connue": (pol or {}).get("emergency_v") == 1,
                "politique": vue_politique(pol),
                "document": document_de(pol) if pol and not pol.get("unreadable") else None,
                "heure_agent": ta,
                "decalage_s": decalage(a),
                "inventaire_le": a.inventaire_le,
                # « Que se passerait-il maintenant » : pour un ordre ordinaire de chaque environnement.
                "maintenant": {env: juger(pol, env, "*", ta) for env in envs},
                "actions": [
                    {"id": x["id"], "label": x.get("label") or x["id"], "environments": x.get("environments") or []}
                    for x in decls.values()
                    if not exempte(x["id"]) and not de_secours(x["id"])
                ],
                "en_cours": [{"id": o.id, "action": o.action, "env": o.env, "statut": o.statut, "cree_le": o.cree_le, "expire_le": o.expire_le} for o in brouillons],
            }
        )
        for g in (pol or {}).get("freezes") or []:
            if isinstance(g, dict):
                calendrier.append(
                    {
                        **{k: g.get(k) for k in ("env", "until", "until_local", "reason", "set_at", "set_by_order")},
                        "agent": a.id,
                        "projet": p.nom,
                        "actif": g.get("until", 0) > ta,
                    }
                )
    calendrier.sort(key=lambda x: x.get("until") or 0)
    return {
        "droit": d.politiques,
        "formule": d.nom,
        "libelle_formule": d.libelle,
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
        "agents": agents,
        "calendrier": calendrier,
        "secours": list(SECOURS),
        "gel_max_s": GEL_MAX_S,
        "maintenant": t,
        # Lot L : droit à l'accès d'urgence (section emergency de la politique).
        "droit_urgence": d.acces_urgence,
    }


async def verdict_ordre(s: AsyncSession, o: Ordre) -> dict | None:
    """Pour le tiroir de l'ordre : ce que la politique de l'agent fera de cet ordre (avant la signature). Lot J : un
    ordre planifié est jugé à son heure prévue ; une procédure, étape par étape (la première refusée l'emporte)."""
    if o.statut not in ("draft", "waiting", "sent", "retenu", "scheduled"):
        return None
    from . import planifies, procedures

    a = await s.get(Agent, o.agent_id)
    pol = politique_de(a)
    pl = planifies.planification(o)
    t = pl["a"] if pl else heure_agent(a, maintenant())
    if o.action != procedures.ACTION:
        return {**juger(pol, o.env, o.action, t), "applique": pol is not None, **({"a": t} if pl else {})}
    etapes = [str(x.get("action")) for x in procedures.etapes_signees(o)]
    pire: dict = {"etat": "permis", "raison": None, "min_signers": 0}
    for i, act in enumerate(etapes):
        v = juger(pol, o.env, act, t)
        if v["etat"] in ("refuse", "non_protege") or (v["etat"] == "inconnu" and pire["etat"] == "permis"):
            pire = {**v, "raison": f"étape {i + 1}/{len(etapes)} ({act}) : {v['raison']}" if v["etat"] != "non_protege" else v["raison"], "etape": i + 1}
            if v["etat"] in ("refuse", "non_protege"):
                break
        pire["min_signers"] = max(pire.get("min_signers", 0), v.get("min_signers", 0))
    return {**pire, "applique": pol is not None, **({"a": t} if pl else {})}


async def piece_de(s: AsyncSession, o: Ordre) -> dict | None:
    """Pour la relecture d'un core.policy.set : la pièce jointe (octets exacts) et ce qu'elle desserre."""
    if o.action != DEFINIR or not o.piece_jointe:
        return None
    from .crypto import de64

    a = await s.get(Agent, o.agent_id)
    pol = politique_de(a)
    try:
        doc = json.loads(de64(o.piece_jointe))
    except ValueError:
        doc = {}
    ancien = document_de(pol) if pol and not pol.get("unreadable") else None
    return {
        "octets": o.piece_jointe,
        "desserre": desserre(ancien, doc) if ancien is not None else ["la politique en place est illisible"] if pol else [],
        "actuelle": ancien,
    }


# ── Préparation ─────────────────────────────────────────────────────────────
class Gel(BaseModel):
    env: str = Field(max_length=32)
    jusqua: int
    raison: str = Field(min_length=1, max_length=120)
    agents: list[str] | None = Field(default=None, max_length=200)


class Degel(BaseModel):
    env: str = Field(max_length=32)
    agents: list[str] | None = Field(default=None, max_length=200)


class Definition(BaseModel):
    document: dict


async def _cibles(s: AsyncSession, c: Courant, env: str, action: str, agents: list[str] | None) -> tuple[list[tuple[Agent, Projet]], list[dict]]:
    """Agents à qui préparer l'ordre (ceux qui ont l'environnement et appliquent les politiques) ; les autres, dits."""
    pris, ignores = [], []
    for a, p in await _agents(s, c.espace_id):
        if agents is not None and a.id not in agents:
            continue
        if env not in (p.environnements or []):
            continue
        if politique_de(a) is None or action not in _decls(p):
            ignores.append({"agent": a.id, "projet": p.nom, "hote": a.hote, "raison": "agent à mettre à jour : il n'applique aucune politique"})
            continue
        pris.append((a, p))
    return pris, ignores


async def _preparer(s: AsyncSession, c: Courant, p: Projet, env: str, action: str, params: dict) -> Ordre:
    from .routes_ordres import Preparation, preparer_ordre

    o, _ = await preparer_ordre(s, c, Preparation(projet=p.nom, env=env, action=action, params=params), interne=True)
    return o


async def _reponse(s: AsyncSession, c: Courant, ordres: list[Ordre], ignores: list[dict], extra: dict | None = None) -> dict:
    from .routes_ordres import _vue_ordre

    await s.flush()
    return {"ordres": [_vue_ordre(o, c.passkey_id) for o in ordres], "ignores": ignores, "rp_id": domaines.rp_id_courant(), **(extra or {})}


@r.get("/politiques")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await vue(s, c)


@r.post("/politiques/gel", status_code=201)
async def geler(g: Gel, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Gel en un geste : un core.freeze.set (une passkey) par agent qui a cet environnement. Toutes formules."""
    t = maintenant()
    if g.jusqua <= t + 60 or g.jusqua > t + GEL_MAX_S:
        raise HTTPException(422, {"champ": "jusqua", "message": "Fin du gel : dans l'avenir, 30 jours au plus (on le prolonge par un nouveau gel)."})
    pris, ignores = await _cibles(s, c, g.env, GELER, g.agents)
    if not pris:
        raise HTTPException(409, {"code": "aucun_agent", "message": f"Aucun agent n'applique de politique en {g.env}.", "ignores": ignores})
    ordres = [await _preparer(s, c, p, g.env, GELER, {"until": g.jusqua, "reason": g.raison}) for _a, p in pris]
    return await _reponse(s, c, ordres, ignores)


@r.post("/politiques/degel", status_code=201)
async def degeler(g: Degel, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Lever le gel : core.freeze.lift (deux appareils) par agent gelé. Toujours préparable (formule)."""
    pris, ignores = await _cibles(s, c, g.env, DEGELER, g.agents)
    pris = [(a, p) for a, p in pris if any(isinstance(x, dict) and x.get("env") == g.env for x in (politique_de(a) or {}).get("freezes") or [])]
    if not pris:
        raise HTTPException(409, {"code": "aucun_gel", "message": f"Aucun agent n'annonce de gel en {g.env}.", "ignores": ignores})
    ordres = [await _preparer(s, c, p, g.env, DEGELER, {}) for _a, p in pris]
    return await _reponse(s, c, ordres, ignores)


async def _agent_de(s: AsyncSession, c: Courant, agent_id: str) -> tuple[Agent, Projet]:
    for a, p in await _agents(s, c.espace_id):
        if a.id == agent_id:
            if politique_de(a) is None or DEFINIR not in _decls(p):
                raise HTTPException(409, {"code": "agent_a_mettre_a_jour", "message": f"L'agent {a.hote} n'applique aucune politique : mettez-le à jour."})
            return a, p
    raise HTTPException(404, "Agent inconnu.")


def _comparer(e: Espace, a: Agent, p: Projet, doc: dict) -> dict:
    raison = controler(doc, list(p.environnements or []), set(_decls(p)))
    if raison:
        raise HTTPException(422, {"code": "politique_invalide", "message": raison})
    pol = politique_de(a) or {}
    ancien = document_de(pol) if not pol.get("unreadable") else None
    liste = desserre(ancien, doc) if ancien is not None else ["la politique en place est illisible"]
    d, requis = formules.droits(e), droit_requis(doc)
    # Formule : au-delà du droit, seulement ce qui ne serre pas davantage que la politique en place (figée : on
    # peut la desserrer ou l'effacer, jamais l'étendre).
    au_dela = NIVEAUX[requis] > NIVEAUX[d.politiques]
    # La section d'urgence est jugée à part (urgence_au_dela) : la retirer ou la restreindre « serre », mais se prépare
    # toujours (D271) ; révision du 2026-11-17 : elle comptait ici et rendait la politique entière non figée (402).
    sans_urgence = {k: v for k, v in doc.items() if k != "emergency"}
    fige = au_dela and ancien is not None and not desserre(sans_urgence, {k: v for k, v in ancien.items() if k != "emergency"})
    # Lot L : ouvrir ou élargir l'accès d'urgence demande Entreprise (acces_urgence) ; le garder tel quel, le restreindre ou
    # le retirer se prépare toujours (D108).
    from . import urgence

    urgence_au_dela = bool(doc.get("emergency")) and not d.acces_urgence and bool(urgence.desserre((ancien or {}).get("emergency"), doc.get("emergency")))
    return {
        "desserre": liste,
        "niveau": "double" if liste else "single",
        "requis": requis,
        "au_dela": au_dela and not fige,
        "fige": fige,
        "urgence_au_dela": urgence_au_dela,
        "agent_urgence": urgence.agent_sait(a),
    }


@r.post("/politiques/agents/{agent_id}/comparer")
async def comparer(agent_id: str, d: Definition, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Avant de préparer : ce que la nouvelle politique desserre (deux appareils), et si la formule la permet."""
    a, p = await _agent_de(s, c, agent_id)
    return _comparer(await s.get(Espace, c.espace_id), a, p, d.document)


@r.post("/politiques/agents/{agent_id}/politique", status_code=201)
async def definir(agent_id: str, d: Definition, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """core.policy.set : la politique est jointe (octets exacts), l'ordre signe son SHA-256. Deux appareils si elle
    desserre quoi que ce soit (l'agent compare de son côté et tranche)."""
    e = await s.get(Espace, c.espace_id)
    a, p = await _agent_de(s, c, agent_id)
    cmp_ = _comparer(e, a, p, d.document)
    if cmp_["au_dela"]:
        raise refus_formule(formules.droits(e), cmp_["requis"])
    if d.document.get("emergency") is not None:
        from . import urgence

        if not cmp_["agent_urgence"]:
            raise HTTPException(409, {"code": "agent_a_mettre_a_jour", "message": f"L'agent {a.hote} ne connaît pas l'accès d'urgence : il refuserait cette politique."})
        if cmp_["urgence_au_dela"]:
            raise urgence.refus_formule(e)
    octets = json.dumps(d.document, ensure_ascii=False, separators=(",", ":")).encode()
    env = (p.environnements or [""])[0]
    o = await _preparer(s, c, p, env, DEFINIR, {"policy_sha256": sha256(octets).hex()})
    o.piece_jointe = b64(octets)
    o.niveau = cmp_["niveau"]
    return await _reponse(s, c, [o], [], {"comparaison": cmp_})


@r.post("/politiques/agents/{agent_id}/effacer", status_code=201)
async def effacer(agent_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """core.policy.clear : deux appareils. Toujours préparable (formule)."""
    a, p = await _agent_de(s, c, agent_id)
    o = await _preparer(s, c, p, (p.environnements or [""])[0], EFFACER, {})
    return await _reponse(s, c, [o], [])


# ── Fin des gels (boucle du central) ────────────────────────────────────────
async def echeances() -> None:
    """Alerte « fin du gel » quand un gel annoncé par un agent arrive à échéance (une fois par gel) ; résolue
    24 h après, ou dès qu'un nouveau gel couvre l'environnement."""
    t = maintenant()
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        for a, p in (
            await s.execute(select(Agent, Projet).join(Projet, Projet.agent_id == Agent.id).where(Agent.statut == "approved", Projet.retire_le.is_(None)))
        ).all():
            pol = politique_de(a)
            if pol is None:
                continue
            ta = heure_agent(a, t)
            gels = [g for g in pol.get("freezes") or [] if isinstance(g, dict) and isinstance(g.get("until"), int)]
            for g in gels:
                cle = f"gel:{a.id}:{g.get('env')}:{g['until']}"
                actif = any(x.get("env") == g.get("env") and x["until"] > ta for x in gels)
                if g["until"] <= ta < g["until"] + 86400 and not actif:
                    deja = (await s.execute(select(Alerte.id).where(Alerte.espace_id == a.espace_id, Alerte.cle == cle).limit(1))).scalar_one_or_none()
                    if deja is None:
                        await surveillance.ouvrir(
                            s,
                            effets,
                            a.espace_id,
                            cle,
                            "gel",
                            p.nom,
                            f"Fin du gel de {g.get('env')} · {p.libelle or p.nom}",
                            f"Le gel « {g.get('reason') or ''} » a pris fin le {g.get('until_local') or g['until']} : l'agent {a.hote} accepte de nouveau "
                            f"les ordres en {g.get('env')}, selon le reste de sa politique.",
                            "alerte",
                            {"agent": a.id, "env": g.get("env"), "until": g["until"]},
                        )
                elif ta >= g["until"] + 86400 or actif:
                    await surveillance.resoudre(s, effets, a.espace_id, cle, "echeance" if not actif else "nouveau_gel")
        await s.commit()
    webhooks.notifier(effets)
