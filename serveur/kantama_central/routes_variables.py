"""Lot 5 : variables et secrets des projets, chiffrés de bout en bout.

Le central est aveugle ici aussi : la console chiffre chaque valeur dans le navigateur pour la clé de
l'agent (annoncée et signée par l'identité de l'agent, revérifiée par la console), prépare un LOT
(noms, opérations, chiffrés) et le central n'en garde que la forme. L'ordre core.secrets.apply n'engage
que l'empreinte SHA-256 du lot : le central ne peut ni le lire, ni le modifier, ni en substituer un autre.

  GET  /v1/projets/{nom}/variables        noms, versions, auteurs, fichiers annoncés par l'agent, clé
  POST /v1/projets/{nom}/variables/lots   dépôt d'un lot chiffré → ordre à signer (draft)
"""

from __future__ import annotations

import json
import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import connecteurs, domaines, journal
from .auth import Courant, courant
from .crypto import b64, de64, sha256
from .db import session
from .modeles import Agent, LotVariables, Ordre, Projet, Utilisateur, Variable
from .routes_ordres import _declarations, _vue_ordre, creer_ordre, niveau_en, vue_lot

r = APIRouter(prefix="/v1/projets", tags=["variables"])

ACTION = "core.secrets.apply"
LOT_MAX = 128 * 1024
CHANGEMENTS_MAX = 100
SCELLE_MIN = 1 + 65 + 12 + 16  # version ‖ clé éphémère ‖ nonce ‖ étiquette GCM
SCELLE_MAX = SCELLE_MIN + 4096
RE_NOM = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}")
CLES_LOT = {"v", "agent", "project", "env", "service", "key_id", "base", "changes"}
EN_COURS = ("draft", "waiting", "sent", "accepted")


class LotEntrant(BaseModel):
    env: str = Field(max_length=32)
    service: str = Field(max_length=64)
    lot: str = Field(max_length=4 * LOT_MAX // 3 + 8, description="base64url des octets exacts du lot chiffré")


class LotRefuse(ValueError):
    pass


def _sans_doublons(paires: list) -> dict:
    d: dict = {}
    for k, v in paires:
        if k in d:
            raise LotRefuse(f"clé « {k} » en double")
        d[k] = v
    return d


def analyser_lot(octets: bytes, agent: str, projet: str, env: str, service: str, key_id: str) -> dict:
    """Vérifie la FORME d'un lot (le central ne peut pas l'ouvrir) : mêmes règles que l'agent, pour
    épargner une signature inutile. L'agent revérifie tout, déchiffre, et reste seul juge."""
    if len(octets) > LOT_MAX:
        raise LotRefuse(f"lot de plus de {LOT_MAX} octets")
    try:
        lot = json.loads(octets.decode("utf-8"), object_pairs_hook=_sans_doublons)
    except LotRefuse:
        raise
    except Exception as e:
        raise LotRefuse("lot illisible") from e
    if not isinstance(lot, dict) or set(lot) != CLES_LOT or lot["v"] != 1:
        raise LotRefuse("champs du lot inattendus")
    if (lot["agent"], lot["project"], lot["env"], lot["service"]) != (agent, projet, env, service):
        raise LotRefuse("le lot vise un autre agent, projet, environnement ou service")
    if lot["key_id"] != key_id:
        raise LotRefuse("le lot est chiffré pour une autre clé que celle de l'agent : rechargez la page")
    if not isinstance(lot["base"], int) or isinstance(lot["base"], bool) or lot["base"] < 0:
        raise LotRefuse("révision de base invalide")
    changes = lot["changes"]
    if not isinstance(changes, list) or not 1 <= len(changes) <= CHANGEMENTS_MAX:
        raise LotRefuse(f"de 1 à {CHANGEMENTS_MAX} changements par lot")
    vus = set()
    for ch in changes:
        if not isinstance(ch, dict) or not set(ch) <= {"name", "op", "value"}:
            raise LotRefuse("changement mal formé")
        nom = ch.get("name")
        if not isinstance(nom, str) or not RE_NOM.fullmatch(nom) or nom.upper().startswith("KANTAMA_"):
            raise LotRefuse(f"nom de variable refusé : {str(nom)[:40]}")
        if nom in vus:
            raise LotRefuse(f"{nom} apparaît deux fois")
        vus.add(nom)
        if ch.get("op") == "unset":
            if "value" in ch:
                raise LotRefuse(f"suppression de {nom} avec une valeur")
        elif ch.get("op") == "set":
            try:
                scelle = de64(str(ch.get("value", "")))
            except ValueError as e:
                raise LotRefuse(f"valeur de {nom} illisible") from e
            if not SCELLE_MIN <= len(scelle) <= SCELLE_MAX or scelle[0] != 1:
                raise LotRefuse(f"valeur de {nom} : chiffré au format inattendu")
        else:
            raise LotRefuse(f"opération inconnue pour {nom}")
    return lot


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


def _fichier(a: Agent | None, env: str, service: str) -> dict | None:
    for f in (a.inventaire or {}).get("variables", []) if a else []:
        if f.get("env") == env and f.get("service") == service:
            return f
    return None


@r.get("/{nom}/variables")
async def variables(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a = await _projet(s, c, nom)
    decl = next((d for d in _declarations(p) if d["id"] == ACTION), None)
    lignes = (
        (await s.execute(select(Variable).where(Variable.espace_id == c.espace_id, Variable.projet == p.nom).order_by(Variable.env, Variable.service, Variable.nom)))
        .scalars()
        .all()
    )
    auteurs = {u.id: u.nom for u in (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == c.espace_id))).scalars().all()}
    en_cours = (
        await s.execute(
            select(Ordre, LotVariables)
            .join(LotVariables, LotVariables.ordre_id == Ordre.id)
            .where(Ordre.espace_id == c.espace_id, Ordre.projet == p.nom, Ordre.statut.in_(EN_COURS))
            .order_by(Ordre.cree_le.desc())
        )
    ).all()
    return {
        "projet": p.nom,
        "environnements": p.environnements,
        "gere": decl is not None,
        "niveaux": {e: niveau_en(decl, e) for e in p.environnements} if decl else {},
        "agent": {"id": a.id, "empreinte": a.empreinte, "cle_identite": b64(a.cle_publique), "statut": a.statut, "hote": a.hote} if a else None,
        # Annonce telle que l'agent l'a signée : la console vérifie elle-même signature et empreinte.
        "cle": a.cle_chiffrement if a else None,
        "fichiers": (a.inventaire or {}).get("variables", []) if a else [],
        "variables": [
            {
                "env": v.env,
                "service": v.service,
                "nom": v.nom,
                "version": v.version,
                "maj_le": v.maj_le,
                "maj_par": auteurs.get(v.maj_par),
                "ordre": v.ordre_id,
                "key_id": v.key_id,
            }
            for v in lignes
        ],
        "en_cours": [
            {"ordre": o.id, "env": o.env, "service": lot.service, "statut": o.statut, "changements": lot.changements, "expire_le": o.expire_le} for o, lot in en_cours
        ],
    }


@r.post("/{nom}/variables/lots", status_code=201)
async def deposer_lot(nom: str, e: LotEntrant, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a = await _projet(s, c, nom)
    if a is None or a.statut != "approved":
        raise HTTPException(409, "L'agent de ce projet n'est pas approuvé.")
    decl = next((d for d in _declarations(p) if d["id"] == ACTION), None)
    if decl is None:
        raise HTTPException(422, "L'agent de ce projet ne gère pas encore les variables : mettez-le à jour.")
    if not a.cle_chiffrement:
        raise HTTPException(409, "L'agent n'a pas encore annoncé sa clé de chiffrement : attendez sa connexion.")
    if e.env not in (p.environnements or []):
        raise HTTPException(422, "Environnement inconnu pour ce projet.")
    services = next((x.get("choices") or [] for x in decl.get("params", []) if x.get("name") == "service"), [])
    if e.service not in services:
        raise HTTPException(422, "Service inconnu pour ce projet.")
    try:
        octets = de64(e.lot)
        lot = analyser_lot(octets, a.empreinte, p.nom, e.env, e.service, a.cle_chiffrement["key_id"])
    except (LotRefuse, ValueError) as err:
        raise HTTPException(422, f"Lot refusé : {err}") from err
    cn = connecteurs.connecteur(a.inventaire, e.service)
    if cn is not None and cn.get("env") != e.env:
        # Lot 6 : le jeton d'un connecteur ne vit que dans l'environnement de ce connecteur.
        raise HTTPException(422, f"Le jeton du connecteur {e.service} se règle en {cn.get('env')}.")
    fichier = _fichier(a, e.env, e.service)
    if fichier is not None and fichier.get("revision") != lot["base"]:
        raise HTTPException(409, "Les variables de ce service ont changé depuis l'ouverture de la page : rechargez-la.")
    empreinte = sha256(octets).hex()
    o = await creer_ordre(s, c, p, a, e.env, decl, {"service": e.service, "batch": empreinte})
    changements = [{"name": ch["name"], "op": ch["op"]} for ch in lot["changes"]]
    s.add(
        LotVariables(
            ordre_id=o.id,
            espace_id=c.espace_id,
            projet=p.nom,
            env=e.env,
            service=e.service,
            octets=e.lot,
            sha256=empreinte,
            changements=changements,
            key_id=lot["key_id"],
            base=lot["base"],
            cree_par=c.utilisateur.id,
            cree_le=o.cree_le,
        )
    )
    await s.flush()
    await journal.inscrire(
        s,
        c.espace_id,
        "variables.lot_prepare",
        {"ordre": o.id, "projet": p.nom, "env": e.env, "service": e.service, "changements": changements, "lot_sha256": empreinte, "par": c.utilisateur.id},
    )
    return {**_vue_ordre(o, c.passkey_id), "declaration": decl, "rp_id": domaines.rp_id_courant(), "lot": await vue_lot(s, o)}
