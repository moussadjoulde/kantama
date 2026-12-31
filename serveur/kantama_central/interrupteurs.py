"""Lot N3 : interrupteurs signés (docs/protocole-central-agent.md §55, décisions D327 à D333).

Un interrupteur (maintenance, coupure des paiements, bascule d'une fonction) est déclaré dans `kantama.yaml` ; l'agent
lit son état et l'annonce dans l'inventaire (`switches`). Le basculer est l'ordre signé `core.switch.set {switch, state}` :
le central le prépare comme tout ordre (paramètres revérifiés par l'agent), ne le signe jamais, et refuse seulement de
préparer ce que l'agent refuserait (interrupteur inconnu, environnement où il ne se bascule pas).
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules
from .auth import Courant, courant
from .db import session
from .modeles import Agent, Espace, Projet

r = APIRouter(prefix="/v1", tags=["interrupteurs"])

ACTION = "core.switch.set"
ETATS = ("on", "off", "inconnu")


def _t(x, n: int) -> str:
    return x[:n] if isinstance(x, str) else ""


def propres(brut) -> list[dict] | None:
    """`switches` de l'inventaire, nettoyé ; None si l'agent n'en annonce pas (agent ancien ou aucun interrupteur)."""
    if not isinstance(brut, list):
        return None
    sortie = []
    for x in brut[:20]:
        if not isinstance(x, dict) or not _t(x.get("id"), 32):
            continue
        sortie.append(
            {
                "id": _t(x["id"], 32),
                "label": _t(x.get("label"), 80),
                "description": _t(x.get("description"), 300),
                "environments": [_t(e, 32) for e in (x.get("environments") or [])[:10] if isinstance(e, str)],
                "kind": x.get("kind") if x.get("kind") in ("file", "actions") else "actions",
                "target": _t(x.get("target"), 300),
                "state": x.get("state") if x.get("state") in ETATS else "inconnu",
                "error": _t(x.get("error"), 300) or None,
                "at": x.get("at") if isinstance(x.get("at"), int) else None,
            }
        )
    return sortie


def bilan_propre(b) -> dict | None:
    """`resultat.switch` : interrupteur, état voulu, relu avant et après, geste fait."""
    if not isinstance(b, dict):
        return None
    return {
        "id": _t(b.get("id"), 32),
        "wanted": b.get("wanted") if b.get("wanted") in ("on", "off") else None,
        "before": b.get("before") if b.get("before") in ETATS else None,
        "after": b.get("after") if b.get("after") in ETATS else None,
        "gesture": _t(b.get("gesture"), 300) or None,
        "read_error": _t(b.get("read_error"), 300) or None,
    }


def controler(inventaire: dict | None, env: str, params: dict) -> tuple[str, str] | None:
    """Avant de préparer `core.switch.set` : (champ, message) si l'agent le refuserait, None sinon."""
    switches = (inventaire or {}).get("switches") or []
    x = next((s for s in switches if s.get("id") == params.get("switch")), None)
    if x is None:
        return ("switch", "interrupteur non déclaré dans kantama.yaml")
    if x.get("environments") and env not in x["environments"]:
        return ("switch", f"cet interrupteur se bascule en {', '.join(x['environments'])} seulement")
    return None


@r.get("/projets/{nom}/interrupteurs")
async def vue(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Interrupteurs annoncés par l'agent du projet, avec leur état lu par lui."""
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    a = await s.get(Agent, p.agent_id) if p.agent_id else None
    e = await s.get(Espace, c.espace_id)
    inv = (a.inventaire or {}) if a else {}
    declare = any(d.get("id") == ACTION for d in (p.actions or []) if isinstance(d, dict))
    return {
        "interrupteurs": inv.get("switches") or [],
        "lu_le": a.inventaire_le if a else None,
        "pris_en_charge": declare,
        "droit": formules.droits(e).interrupteurs,
        "environnements": p.environnements or [],
    }
