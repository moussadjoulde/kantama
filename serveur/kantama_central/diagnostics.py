"""Assistant de diagnostic (lot 1) : explication d'un ordre en échec, d'une alerte ou d'une dérive, faite PAR L'AGENT.

Le central :
  - relaie la demande (« diagnostic_request », lecture seule, non signée) à l'agent du projet, avec ce qu'il sait déjà du
    sujet (raison et étapes d'un ordre, titre et détail d'une alerte, détail d'une dérive) ; c'est l'agent qui rassemble
    les journaux et l'état des conteneurs, masque le tout et appelle l'API Claude avec la clé du projet ;
  - reçoit la réponse (« diagnostic_result »), la nettoie (liste blanche, bornes) et la garde (`diagnostics`) ; le
    contexte envoyé à Anthropic ne lui parvient jamais ;
  - ne décide de rien : l'assistant n'exécute rien ; une action suggérée se prépare puis se signe comme tout ordre.
"""

from __future__ import annotations

import json
import time

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal
from .auth import Courant, courant
from .connexions import registre
from .crypto import de64, identifiant, maintenant
from .db import fabrique, session
from .modeles import Agent, Alerte, Derive, Diagnostic, Ordre, Projet

r = APIRouter(prefix="/v1", tags=["diagnostics"])

SUJETS = ("order", "alert", "drift")
ATTENTE_MAX_S = 10 * 60  # au-delà, une demande restée « en_cours » est dite perdue
GARDES = 50  # diagnostics affichés par projet
CONFIANCES = ("faible", "moyenne", "elevee")


def _t(x, n: int) -> str:
    return "".join(ch if ch >= " " or ch == "\n" else " " for ch in x[:n]) if isinstance(x, str) else ""


def _n(x, maxi: int = 10**9) -> int:
    return x if isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= maxi else 0


def _textes(x, n: int, long: int) -> list[str]:
    return [_t(e, long) for e in x[:n] if isinstance(e, str)] if isinstance(x, list) else []


def resultat_propre(x) -> dict | None:
    """Réponse de l'assistant, nettoyée : rien d'autre que ces champs, bornés."""
    if not isinstance(x, dict):
        return None
    causes = []
    for c in x.get("causes") or []:
        if isinstance(c, dict) and isinstance(c.get("cause"), str):
            causes.append({"cause": _t(c["cause"], 600), "indices": _textes(c.get("evidence"), 8, 400)})
        if len(causes) >= 8:
            break
    actions = []
    for a in x.get("actions") or []:
        if not isinstance(a, dict) or not isinstance(a.get("action_id"), str):
            continue
        params = a.get("params") if isinstance(a.get("params"), dict) else {}
        actions.append(
            {
                "action_id": _t(a["action_id"], 96),
                "label": _t(a.get("label"), 120),
                "params": {_t(k, 64): _t(v, 500) for k, v in list(params.items())[:16] if isinstance(k, str) and isinstance(v, str)},
                "pourquoi": _t(a.get("why"), 500),
            }
        )
        if len(actions) >= 6:
            break
    return {
        "resume": _t(x.get("summary"), 2000),
        "causes": causes,
        "verifications": _textes(x.get("checks"), 10, 400),
        "actions": actions,
        "actions_retirees": _textes(x.get("actions_removed"), 10, 200),
        "confiance": x.get("confidence") if x.get("confidence") in CONFIANCES else "faible",
    }


def etat_propre(x) -> dict | None:
    """Inventaire « assistant » de l'agent, nettoyé (jamais la clé : seulement si elle est réglée)."""
    if not isinstance(x, dict):
        return None
    return {
        "enabled": x.get("enabled") is True,
        "key_set": x.get("key_set") is True,
        "env": _t(x.get("env"), 32),
        "variable": _t(x.get("variable"), 128),
        "daily_limit": _n(x.get("daily_limit"), 500),
        "remaining": _n(x.get("remaining"), 500),
        "model": _t(x.get("model"), 64),
    }


async def recevoir(agent_id: str, m: dict) -> None:
    """Message « diagnostic_result » : la réponse est rangée avec sa demande (même agent, même identifiant)."""
    did = m.get("id")
    if not isinstance(did, str):
        return
    async with fabrique()() as s:
        d = await s.get(Diagnostic, did)
        if d is None or d.agent_id != agent_id or d.statut != "en_cours":
            return
        d.recu_le = maintenant()
        d.modele = _t(m.get("model"), 64)
        u = m.get("usage") if isinstance(m.get("usage"), dict) else {}
        d.usage = {"input_tokens": _n(u.get("input_tokens")), "output_tokens": _n(u.get("output_tokens")), "model": _t(u.get("model"), 64)}
        if m.get("status") == "ok" and (res := resultat_propre(m.get("result"))) is not None:
            d.statut, d.resultat = "ok", res
        else:
            d.statut, d.code, d.erreur = "erreur", _t(m.get("error_code"), 24) or "api", _t(m.get("error"), 400) or "réponse illisible"
        await journal.inscrire(s, d.espace_id, "assistant.diagnostic_recu", {"projet": d.projet, "diagnostic": d.id, "statut": d.statut, "sujet": d.sujet})
        await s.commit()


# ── Contexte du sujet (ce que le central sait déjà ; jamais un secret) ─────────
def _params_ordre(o: Ordre) -> dict:
    try:
        p = json.loads(de64(o.octets or "")).get("params")
    except (ValueError, TypeError, AttributeError):
        return {}
    return {k: v for k, v in (p or {}).items() if isinstance(v, (str, int, bool))} if isinstance(p, dict) else {}


async def _contexte(s: AsyncSession, c: Courant, projet: str, sujet: str, ref: str) -> tuple[dict, list[str], str]:
    if sujet == "order":
        o = await s.get(Ordre, ref)
        if o is None or o.espace_id != c.espace_id or o.projet != projet:
            raise HTTPException(404, "Ordre inconnu.")
        params = _params_ordre(o)
        services = [v for k in ("service", "services") if isinstance(params.get(k), str) for v in params[k].split(",") if v]
        res = o.resultat or {}
        return (
            {
                "action": o.action,
                "env": o.env,
                "status": o.statut,
                "params": params,
                "result_status": res.get("status"),
                "reason": res.get("reason") or (o.refus or {}).get("reason") or (o.recu or {}).get("reason"),
                "steps": [{k: e.get(k) for k in ("step", "action", "status", "reason") if k in e} for e in (res.get("steps") or []) if isinstance(e, dict)][:20],
            },
            services,
            o.env,
        )
    if sujet == "alert":
        a = await s.get(Alerte, ref)
        if a is None or a.espace_id != c.espace_id or a.projet != projet:
            raise HTTPException(404, "Alerte inconnue.")
        return {"rule": a.regle, "key": a.cle, "title": a.titre, "detail": a.detail, "severity": a.gravite, "state": a.etat, "opened_at": a.ouverte_le}, [], ""
    dv = await s.get(Derive, ref)
    if dv is None or dv.espace_id != c.espace_id or dv.projet != projet:
        raise HTTPException(404, "Dérive inconnue.")
    service = dv.sujet.split("/", 1)[1] if dv.sujet.startswith("compose/") else ""
    return (
        {"subject": dv.sujet, "check": dv.controle, "severity": dv.gravite, "detail": dv.detail, "expected": dv.attendu, "observed": dv.observe},
        [service] if service else [],
        "",
    )


# ── Routes ───────────────────────────────────────────────────────────────────
class Demande(BaseModel):
    sujet: str = Field(pattern="^(order|alert|drift)$")
    ref: str = Field(min_length=1, max_length=64)
    question: str = Field(default="", max_length=1000)


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


def _etat(a: Agent | None) -> dict:
    e = etat_propre(((a.inventaire or {}) if a else {}).get("assistant"))
    return {
        "agent": a.id if a else None,
        "connecte": bool(a and registre.connecte(a.id)),
        "annonce": e is not None,
        "active": bool(e and e["enabled"]),
        "cle_reglee": bool(e and e["key_set"]),
        "env": (e or {}).get("env") or None,
        "variable": (e or {}).get("variable") or None,
        "quota_jour": (e or {}).get("daily_limit"),
        "restant": (e or {}).get("remaining"),
        "modele": (e or {}).get("model") or None,
    }


def _ligne(d: Diagnostic) -> dict:
    statut = d.statut
    if statut == "en_cours" and maintenant() - d.demande_le > ATTENTE_MAX_S:
        statut = "perdu"
    return {
        "id": d.id,
        "sujet": d.sujet,
        "ref": d.ref,
        "question": d.question,
        "statut": statut,
        "resultat": d.resultat,
        "erreur": d.erreur,
        "code": d.code,
        "modele": d.modele,
        "usage": d.usage,
        "demande_le": d.demande_le,
        "recu_le": d.recu_le,
    }


@r.get("/projets/{nom}/diagnostics")
async def liste(nom: str, sujet: str | None = None, ref: str | None = None, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """État de l'assistant chez l'agent et diagnostics du projet (filtrables par sujet et référence)."""
    p, a = await _projet(s, c, nom)
    q = select(Diagnostic).where(Diagnostic.espace_id == c.espace_id, Diagnostic.projet == p.nom)
    if sujet:
        q = q.where(Diagnostic.sujet == sujet)
    if ref:
        q = q.where(Diagnostic.ref == ref)
    lignes = (await s.execute(q.order_by(Diagnostic.demande_le.desc()).limit(GARDES))).scalars().all()
    return {"etat": _etat(a), "diagnostics": [_ligne(d) for d in lignes]}


@r.get("/projets/{nom}/diagnostics/{diag_id}")
async def detail(nom: str, diag_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, _ = await _projet(s, c, nom)
    d = await s.get(Diagnostic, diag_id)
    if d is None or d.espace_id != c.espace_id or d.projet != p.nom:
        raise HTTPException(404, "Diagnostic inconnu.")
    return _ligne(d)


@r.post("/projets/{nom}/diagnostics", status_code=202)
async def demander(nom: str, d: Demande, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Expliquer » : relaie la demande à l'agent (lecture seule, sans signature). L'agent n'explique que si son
    kantama.yaml déclare `assistant:` et que la clé est réglée ; il n'exécute rien."""
    p, a = await _projet(s, c, nom)
    if a is None:
        raise HTTPException(409, {"code": "sans_agent", "message": "Aucun agent ne garde ce projet."})
    e = _etat(a)
    if not e["annonce"]:
        raise HTTPException(
            409,
            {
                "code": "assistant_non_active",
                "message": "L'agent n'annonce pas d'assistant : mettez-le à jour (1.5.0 ou plus) et ajoutez "
                "« assistant: {anthropic: ANTHROPIC_API_KEY} » à kantama.yaml.",
            },
        )
    if not e["cle_reglee"]:
        raise HTTPException(
            409, {"code": "cle_absente", "message": f"Réglez la clé de l'API Anthropic ({e['variable']}, cible « assistant », {e['env']}) dans la page Variables."}
        )
    if e["restant"] == 0:
        raise HTTPException(409, {"code": "quota", "message": "Quota de diagnostics du jour atteint sur cet agent."})
    if not e["connecte"]:
        raise HTTPException(409, {"code": "agent_hors_ligne", "message": "L'agent n'est pas connecté."})
    contexte, services, env = await _contexte(s, c, p.nom, d.sujet, d.ref)
    diag = Diagnostic(
        id=identifiant("dgn"),
        espace_id=c.espace_id,
        agent_id=a.id,
        projet=p.nom,
        sujet=d.sujet,
        ref=d.ref,
        question=d.question.strip(),
        statut="en_cours",
        par=c.utilisateur.id,
        demande_le=maintenant(),
        usage={},
    )
    s.add(diag)
    await s.flush()
    envoye = await registre.envoyer(
        a.id,
        {
            "type": "diagnostic_request",
            "request": {"id": diag.id, "subject": d.sujet, "ref": d.ref, "question": diag.question, "context": contexte, "services": services, "env": env},
        },
    )
    if not envoye:
        await s.rollback()
        raise HTTPException(409, {"code": "agent_hors_ligne", "message": "L'agent n'est pas connecté."})
    trace = {"projet": p.nom, "diagnostic": diag.id, "sujet": d.sujet, "ref": d.ref, "par": c.utilisateur.id}
    await journal.inscrire(s, c.espace_id, "assistant.diagnostic_demande", trace)
    await s.commit()
    return {"id": diag.id, "demande_le": diag.demande_le, "attendu_avant": int(time.time()) + ATTENTE_MAX_S}
