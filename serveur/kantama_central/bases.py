"""Lot N6 : console de base de données en lecture seule (docs/protocole-central-agent.md §58, décisions D348 à D355).

L'agent lance la requête dans le conteneur postgres déclaré, dans une transaction READ ONLY, bornée en temps et en lignes,
et masque les colonnes sensibles. Le central :
  - montre les bases déclarées (inventaire « databases » : jamais un mot de passe) et leurs requêtes déclarées ;
  - relaie une demande (requête déclarée, ou libre si la base et la formule le permettent, par un gestionnaire) à l'agent
    du projet et la réponse à la console, sans la garder ;
  - inscrit au journal QUI a lu QUOI (texte de la requête, nombre de lignes), jamais une valeur.
"""

from __future__ import annotations

import asyncio
import contextlib
import secrets as _secrets

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, formules, journal
from .auth import Courant, courant
from .connexions import registre
from .db import session
from .modeles import Agent, Espace, Projet

r = APIRouter(prefix="/v1", tags=["bases"])

DELAI_MARGE = 25.0
_attentes: dict[str, tuple[str, asyncio.Future]] = {}


def _t(x, n: int) -> str:
    return x[:n] if isinstance(x, str) else ""


def propres(brut) -> list[dict] | None:
    """`databases` de l'inventaire, nettoyé ; None : agent ancien ou aucune base."""
    if not isinstance(brut, list):
        return None
    sortie = []
    for b in brut[:5]:
        if not isinstance(b, dict) or not _t(b.get("name"), 32):
            continue
        sortie.append(
            {
                "name": _t(b["name"], 32),
                "label": _t(b.get("label"), 80),
                "service": _t(b.get("service"), 64),
                "database": _t(b.get("database"), 63),
                "user": _t(b.get("user"), 63),
                "env": _t(b.get("env"), 32),
                "free": b.get("free") is True,
                "timeout_s": b["timeout_s"] if isinstance(b.get("timeout_s"), int) and 0 < b["timeout_s"] <= 60 else None,
                "mask": [_t(m, 40) for m in (b.get("mask") or [])[:40] if isinstance(m, str)],
                "queries": [
                    {"id": _t(q.get("id"), 48), "label": _t(q.get("label"), 80), "sql": _t(q.get("sql"), 4000)}
                    for q in (b.get("queries") or [])[:30]
                    if isinstance(q, dict) and _t(q.get("id"), 48)
                ],
                "max_rows": 500,
            }
        )
    return sortie


def reponse_sql(agent_id: str, m: dict) -> None:
    ident = m.get("id")
    attente = _attentes.get(ident) if isinstance(ident, str) else None
    if attente is None or attente[0] != agent_id:
        return
    with contextlib.suppress(asyncio.InvalidStateError):
        attente[1].set_result(m)


async def _demander(agent_id: str, demande: dict, delai: float) -> dict:
    ident = "sql_" + _secrets.token_urlsafe(12)
    fut: asyncio.Future = asyncio.get_running_loop().create_future()
    _attentes[ident] = (agent_id, fut)
    try:
        if not await registre.envoyer(agent_id, {"type": "sql_request", "request": {**demande, "id": ident}}):
            raise HTTPException(503, "Lecture indisponible : agent hors ligne.")
        return await asyncio.wait_for(asyncio.shield(fut), delai)
    except TimeoutError as e:
        raise HTTPException(503, "Lecture indisponible : l'agent n'a pas répondu à temps (agent d'avant ce lot ?).") from e
    finally:
        _attentes.pop(ident, None)
        if not fut.done():
            fut.cancel()


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None, Espace]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None), await s.get(Espace, c.espace_id)


@r.get("/projets/{nom}/bases")
async def vue(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a, e = await _projet(s, c, nom)
    d = formules.droits(e)
    return {
        "bases": ((a.inventaire or {}).get("databases") if a else None) or [],
        "console_sql": d.console_sql,
        "formule": d.libelle,
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
    }


class Requete(BaseModel):
    model_config = ConfigDict(extra="forbid")
    requete: str | None = Field(default=None, max_length=48)
    sql: str | None = Field(default=None, max_length=4000)
    limite: int = Field(default=500, ge=1, le=500)


@r.post("/projets/{nom}/bases/{base}/lecture")
async def lire(nom: str, base: str, x: Requete, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Relaie la lecture à l'agent (qui la revérifie, l'exécute en lecture seule et masque) ; inscrit QUI a lu QUOI."""
    p, a, e = await _projet(s, c, nom)
    if a is None or a.statut != "approved":
        raise HTTPException(409, "Ce projet n'a pas d'agent approuvé.")
    b = next((y for y in ((a.inventaire or {}).get("databases") or []) if y.get("name") == base), None)
    if b is None:
        raise HTTPException(404, "Base non déclarée dans kantama.yaml.")
    if bool(x.requete) == bool(x.sql):
        raise HTTPException(422, {"champ": "requete", "message": "une requête déclarée OU une requête libre"})
    texte = ""
    if x.requete:
        q = next((y for y in b.get("queries") or [] if y.get("id") == x.requete), None)
        if q is None:
            raise HTTPException(404, "Requête non déclarée.")
        texte = q["sql"]
    else:
        d = formules.droits(e)
        if d.console_sql != "libres":
            raise HTTPException(
                402,
                {
                    "code": "limite_formule",
                    "ressource": "console_sql",
                    "formule": d.nom,
                    "message": f"Les requêtes libres viennent avec Équipe (formule actuelle : {d.libelle}) ; les requêtes déclarées restent permises.",
                },
            )
        if not b.get("free"):
            raise HTTPException(403, "Requêtes libres non permises pour cette base (free: true dans kantama.yaml).")
        await equipe.exiger_gestionnaire(s, c.utilisateur)
        texte = x.sql or ""
    await s.commit()
    rep = await _demander(a.id, {"database": base, "query": x.requete or "", "sql": x.sql or "", "limit": x.limite}, float(b.get("timeout_s") or 10) + DELAI_MARGE)
    lignes = [[_t(v, 600) for v in ligne[:100]] for ligne in (rep.get("rows") or [])[:500] if isinstance(ligne, list)]
    await journal.inscrire(
        s,
        c.espace_id,
        "sql.lu",
        {
            "projet": p.nom,
            "base": base,
            "requete": x.requete or None,
            "sql": None if x.requete else texte[:1000],
            "lignes": len(lignes),
            "erreur": bool(rep.get("error")),
            "par": c.utilisateur.id,
        },
    )
    await s.commit()
    if rep.get("error"):
        raise HTTPException(422, {"champ": "sql", "message": _t(rep["error"], 300)})
    return {
        "columns": [_t(v, 100) for v in (rep.get("columns") or [])[:100]],
        "rows": lignes,
        "truncated": rep.get("truncated") is True,
        "masked_columns": [_t(v, 100) for v in (rep.get("masked_columns") or [])[:100]],
        "duration_ms": rep.get("duration_ms") if isinstance(rep.get("duration_ms"), int) else None,
        "read_only": rep.get("read_only") is True,
        "sql": texte,
    }
