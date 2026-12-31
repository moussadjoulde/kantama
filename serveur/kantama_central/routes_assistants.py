"""Lot 6 : jetons d'accès des assistants (serveur MCP), gérés depuis la console (session requise).

Un jeton est lié à un utilisateur et à son espace, a une portée (« lecture » ou « preparation »), une
échéance obligatoire, et peut être révoqué. Il est montré UNE seule fois ; le central n'en garde que le
SHA-256. Il n'ouvre que le point /mcp : jamais l'API de la console (docs/protocole-central-agent.md §20).
"""

from __future__ import annotations

import secrets

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal
from .auth import Courant, courant
from .config import url_console, url_mcp
from .crypto import b64, identifiant, maintenant, sha256
from .db import session
from .modeles import JetonMcp, Ordre, Utilisateur

r = APIRouter(prefix="/v1/assistants", tags=["assistants (MCP)"])

PREFIXE = "kmcp_"  # reconnaissable d'un coup d'œil (et par les scanners de secrets)
PORTEES = ("lecture", "preparation")
DUREES_J = (7, 30, 90, 365)


class NouveauJeton(BaseModel):
    nom: str = Field(min_length=1, max_length=60)
    portee: str = Field(pattern="^(lecture|preparation)$")
    duree_j: int = 30


def nouveau_jeton() -> tuple[str, bytes]:
    """`kmcp_` + 32 octets aléatoires en base64url ; on ne garde que SHA-256(jeton entier)."""
    jeton = PREFIXE + b64(secrets.token_bytes(32))
    return jeton, sha256(jeton.encode())


def vue_jeton(j: JetonMcp, t: int, createur: str | None = None) -> dict:
    etat = "revoque" if j.revoque_le else "expire" if j.expire_le <= t else "actif"
    return {
        "id": j.id,
        "nom": j.nom,
        "portee": j.portee,
        "debut": j.debut,
        "cree_le": j.cree_le,
        "expire_le": j.expire_le,
        "revoque_le": j.revoque_le,
        "utilise_le": j.utilise_le,
        "appels": j.appels,
        "etat": etat,
        "createur": createur,
    }


@r.get("")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    lignes = (await s.execute(select(JetonMcp).where(JetonMcp.espace_id == c.espace_id).order_by(JetonMcp.cree_le.desc()).limit(200))).scalars().all()
    noms = {u.id: u.nom for u in (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == c.espace_id))).scalars().all()}
    # Ordres préparés par chaque jeton (pour la colonne « Ordres préparés »).
    prepares: dict[str, int] = {}
    for (a,) in (await s.execute(select(Ordre.assistant).where(Ordre.espace_id == c.espace_id, Ordre.assistant.is_not(None)))).all():
        if isinstance(a, dict) and a.get("jeton"):
            prepares[a["jeton"]] = prepares.get(a["jeton"], 0) + 1
    return {
        "jetons": [{**vue_jeton(j, t, noms.get(j.utilisateur_id)), "ordres_prepares": prepares.get(j.id, 0)} for j in lignes],
        "url": url_mcp(),
        "console": url_console(),
        "durees_j": list(DUREES_J),
    }


@r.post("", status_code=201)
async def creer(d: NouveauJeton, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    if d.duree_j not in DUREES_J:
        raise HTTPException(422, {"champ": "duree_j", "message": f"Durée : {', '.join(map(str, DUREES_J))} jours."})
    nom = " ".join(d.nom.split())
    if not nom or any(ord(ch) < 32 for ch in nom):
        raise HTTPException(422, {"champ": "nom", "message": "Nom : du texte sur une ligne."})
    jeton, empreinte = nouveau_jeton()
    t = maintenant()
    j = JetonMcp(
        id=identifiant("jmcp"),
        espace_id=c.espace_id,
        utilisateur_id=c.utilisateur.id,
        nom=nom,
        portee=d.portee,
        jeton_sha256=empreinte,
        debut=jeton[:11],
        cree_le=t,
        expire_le=t + d.duree_j * 86400,
        appels=0,
    )
    s.add(j)
    await journal.inscrire(s, c.espace_id, "assistant.jeton_cree", {"jeton": j.id, "nom": nom, "portee": d.portee, "expire_le": j.expire_le, "par": c.utilisateur.id})
    # Le jeton lui-même n'est renvoyé qu'ici, une seule fois.
    return {**vue_jeton(j, t, c.utilisateur.nom), "ordres_prepares": 0, "jeton": jeton, "url": url_mcp()}


@r.post("/{jeton_id}/revocation")
async def revoquer(jeton_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    j = await s.get(JetonMcp, jeton_id)
    if j is None or j.espace_id != c.espace_id:
        raise HTTPException(404, "Jeton inconnu.")
    if j.revoque_le:
        raise HTTPException(409, "Ce jeton est déjà révoqué.")
    t = maintenant()
    j.revoque_le, j.revoque_par = t, c.utilisateur.id
    await journal.inscrire(s, c.espace_id, "assistant.jeton_revoque", {"jeton": j.id, "nom": j.nom, "par": c.utilisateur.id})
    return vue_jeton(j, t)
