"""Lot N8 : fichiers de configuration (docs/protocole-central-agent.md §60, décisions D362 à D369).

L'agent lit un fichier déclaré dans `kantama.yaml` à la demande, le masque et en donne l'empreinte ; il le modifie seulement
sur l'ordre signé `core.config.apply {file, sha256, previous_sha256}`, dont le nouveau contenu est une pièce jointe : il
l'écrit en place, le teste, recharge, et remet l'ancien contenu si le test ou le rechargement échoue. Le central :
  - montre les fichiers annoncés (inventaire `config_files` : taille, empreinte, date ; jamais le contenu) ;
  - relaie une lecture à l'agent et la réponse à la console, sans la garder (journal `config.lu`, sans contenu) ;
  - prépare l'ordre avec sa pièce jointe (402 si la formule ne comprend pas `fichiers_config`) ; il ne signe jamais.
"""

from __future__ import annotations

import asyncio
import contextlib
import secrets as _secrets
from hashlib import sha256

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal
from .auth import Courant, courant
from .connexions import registre
from .crypto import b64
from .db import session
from .modeles import Agent, Espace, Ordre, Projet

r = APIRouter(prefix="/v1", tags=["fichiers"])

ACTION = "core.config.apply"
TAILLE_MAX = 64 * 1024
MASQUE = "••••"
DELAI = 25.0
_attentes: dict[str, tuple[str, asyncio.Future]] = {}


def _t(x, n: int) -> str:
    return x[:n] if isinstance(x, str) else ""


def _argv(x) -> list[str]:
    return [_t(a, 200) for a in (x or [])[:20] if isinstance(a, str)] if isinstance(x, list) else []


def propres(brut) -> list[dict] | None:
    """`config_files` de l'inventaire, nettoyé ; None : agent ancien ou aucun fichier."""
    if not isinstance(brut, list):
        return None
    sortie = []
    for f in brut[:20]:
        if not isinstance(f, dict) or not _t(f.get("id"), 32):
            continue
        sortie.append(
            {
                "id": _t(f["id"], 32),
                "label": _t(f.get("label"), 80),
                "description": _t(f.get("description"), 300) or None,
                "path": _t(f.get("path"), 400),
                "env": _t(f.get("env"), 32),
                "editable": f.get("editable") is True,
                "test": _argv(f.get("test")),
                "reload": _argv(f.get("reload")),
                "size": f["size"] if isinstance(f.get("size"), int) and 0 <= f["size"] <= TAILLE_MAX else None,
                "sha256": _t(f.get("sha256"), 64) or None,
                "modified_at": f["modified_at"] if isinstance(f.get("modified_at"), int) else None,
                "in_source": f.get("in_source") is True,
                "error": _t(f.get("error"), 300) or None,
            }
        )
    return sortie


def _commande(c) -> dict | None:
    if not isinstance(c, dict):
        return None
    return {
        "command": _argv(c.get("command")),
        "exit_code": c["exit_code"] if isinstance(c.get("exit_code"), int) else None,
        "tail": [_t(x, 500) for x in (c.get("tail") or [])[:20] if isinstance(x, str)],
        "error": _t(c.get("error"), 300) or None,
    }


def bilan_propre(b) -> dict | None:
    """`resultat.config` : empreintes avant, voulue et après ; test ; rechargement ; ancien contenu remis."""
    if not isinstance(b, dict):
        return None
    return {
        "id": _t(b.get("id"), 32),
        "path": _t(b.get("path"), 400),
        "before": _t(b.get("before"), 64) or None,
        "wanted": _t(b.get("wanted"), 64) or None,
        "after": _t(b.get("after"), 64) or None,
        "size": b["size"] if isinstance(b.get("size"), int) else None,
        "test": _commande(b.get("test")),
        "reload": _commande(b.get("reload")),
        "restored": b.get("restored") is True,
        "phase": b.get("phase") if b.get("phase") in ("checked", "written", "tested", "reloaded", "restored") else None,
    }


def reponse(agent_id: str, m: dict) -> None:
    """Message « config » de l'agent : réponse à une lecture en attente."""
    ident = m.get("id")
    attente = _attentes.get(ident) if isinstance(ident, str) else None
    if attente is None or attente[0] != agent_id:
        return
    with contextlib.suppress(asyncio.InvalidStateError):
        attente[1].set_result(m)


async def _demander(agent_id: str, fichier: str) -> dict:
    ident = "cfg_" + _secrets.token_urlsafe(12)
    fut: asyncio.Future = asyncio.get_running_loop().create_future()
    _attentes[ident] = (agent_id, fut)
    try:
        if not await registre.envoyer(agent_id, {"type": "config_request", "request": {"id": ident, "file": fichier}}):
            raise HTTPException(503, "Lecture indisponible : agent hors ligne.")
        return await asyncio.wait_for(asyncio.shield(fut), DELAI)
    except TimeoutError as e:
        raise HTTPException(503, "Lecture indisponible : l'agent n'a pas répondu à temps (agent d'avant ce lot ?).") from e
    finally:
        _attentes.pop(ident, None)
        if not fut.done():
            fut.cancel()


def piece_de(o: Ordre) -> dict | None:
    """Pour la relecture d'un core.config.apply : le contenu joint (octets exacts, que la console revérifie)."""
    if o.action != ACTION or not o.piece_jointe:
        return None
    return {"octets": o.piece_jointe}


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None, Espace]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None), await s.get(Espace, c.espace_id)


def _fichier(a: Agent | None, ident: str) -> dict:
    f = next((y for y in (((a.inventaire or {}).get("config_files") if a else None) or []) if y.get("id") == ident), None)
    if f is None:
        raise HTTPException(404, "Fichier non déclaré dans kantama.yaml.")
    return f


@r.get("/projets/{nom}/fichiers")
async def vue(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a, e = await _projet(s, c, nom)
    inv = (a.inventaire or {}) if a else {}
    d = formules.droits(e)
    return {
        "fichiers": inv.get("config_files") or [],
        "lu_le": a.inventaire_le if a else None,
        "pris_en_charge": any(x.get("id") == ACTION for x in (p.actions or []) if isinstance(x, dict)),
        "annonce": inv.get("config_files") is not None,
        "droit": d.fichiers_config,
        "formule": d.libelle,
    }


@r.post("/projets/{nom}/fichiers/{ident}/lecture")
async def lire(nom: str, ident: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Relaie la lecture à l'agent (il lit lui-même, masque, donne l'empreinte des octets réels) ; journal sans contenu."""
    p, a, _e = await _projet(s, c, nom)
    if a is None or a.statut != "approved":
        raise HTTPException(409, "Ce projet n'a pas d'agent approuvé.")
    f = _fichier(a, ident)
    await s.commit()
    rep = await _demander(a.id, ident)
    await journal.inscrire(
        s, c.espace_id, "config.lu", {"projet": p.nom, "fichier": ident, "chemin": f.get("path"), "masque": rep.get("masked") is True, "par": c.utilisateur.id}
    )
    await s.commit()
    if rep.get("error"):
        raise HTTPException(422, {"champ": "file", "message": _t(rep["error"], 300)})
    contenu = _t(rep.get("content"), TAILLE_MAX * 2)
    return {
        "id": ident,
        "path": _t(rep.get("path"), 400) or f.get("path"),
        "content": contenu,
        "sha256": _t(rep.get("sha256"), 64),
        "size": rep.get("size") if isinstance(rep.get("size"), int) else None,
        "modified_at": rep.get("modified_at") if isinstance(rep.get("modified_at"), int) else None,
        "masked": rep.get("masked") is True,
        "editable": rep.get("editable") is True and f.get("editable") is True,
    }


class Modification(BaseModel):
    model_config = ConfigDict(extra="forbid")
    contenu: str = Field(max_length=TAILLE_MAX)
    precedent_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


@r.post("/projets/{nom}/fichiers/{ident}/modification", status_code=201)
async def modifier(nom: str, ident: str, x: Modification, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Prépare core.config.apply : le contenu est joint (octets exacts), l'ordre signe son SHA-256 et celui du contenu lu."""
    from .routes_ordres import Preparation, preparer_ordre, vue_preparee

    p, a, e = await _projet(s, c, nom)
    d = formules.droits(e)
    if not d.fichiers_config:
        raise HTTPException(
            402,
            {
                "code": "limite_formule",
                "ressource": "fichiers_config",
                "formule": d.nom,
                "message": f"Modifier un fichier de configuration vient avec Équipe (formule actuelle : {d.libelle}) ; la lecture reste permise.",
            },
        )
    f = _fichier(a, ident)
    if not f.get("editable"):
        raise HTTPException(422, {"champ": "file", "message": "Ce fichier se lit seulement : kantama.yaml ne lui déclare pas de commande de test."})
    octets = x.contenu.encode()
    if len(octets) > TAILLE_MAX:
        raise HTTPException(422, {"champ": "contenu", "message": "64 Kio au plus."})
    if MASQUE in x.contenu:
        raise HTTPException(422, {"champ": "contenu", "message": "Le contenu porte le signe de masquage •••• : l'agent le refuserait."})
    nouveau = sha256(octets).hexdigest()
    if nouveau == x.precedent_sha256:
        raise HTTPException(422, {"champ": "contenu", "message": "Rien n'a changé."})
    if f.get("sha256") and f["sha256"] != x.precedent_sha256:
        raise HTTPException(409, {"code": "fichier_modifie", "message": "Le fichier a changé depuis votre lecture : relisez-le."})
    prep = Preparation(
        projet=p.nom, env=f.get("env") or (p.environnements or [""])[0], action=ACTION, params={"file": ident, "sha256": nouveau, "previous_sha256": x.precedent_sha256}
    )
    o, decl = await preparer_ordre(s, c, prep, interne=True)
    o.piece_jointe = b64(octets)
    return await vue_preparee(s, c, o, decl)
