"""Back-office : gestion de la plateforme (création d'un espace pour quelqu'un, révocation d'un agent, équipe des
exploitants, exports). Le commerce d'avant (forfaits, contrats, dérogations, prix, factures, codes promo) est retiré :
Kantama est gratuit (D411). Ses routes s'ajoutent au routeur du back-office (`operateur.r`).
"""

from __future__ import annotations

import csv
import io
import re
import secrets as _secrets
from urllib.parse import quote

from fastapi import Depends, HTTPException
from fastapi.responses import Response
from pydantic import EmailStr, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal
from .auth import Courant
from .config import reglages, url_console
from .connexions import registre
from .crypto import identifiant, maintenant, sha256
from .db import session
from .modeles import Agent, Espace, Evenement, Invitation, Operateur, Passkey, Utilisateur
from .operateur import ADMIN, ROLES, Geste, _auteur, _confirmer, _etat_espace, operateur, r

SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$")


def _propre(x: str | None, n: int) -> str | None:
    v = " ".join((x or "").split())[:n]
    return v or None


# ── Création d'un espace pour un client ─────────────────────────────────────
class NouvelEspace(Geste):
    slug: str = Field(max_length=32)
    nom: str = Field(min_length=1, max_length=120)
    email_proprietaire: EmailStr
    nom_proprietaire: str | None = Field(default=None, max_length=120)


@r.post("/espaces", status_code=201)
async def creer_espace(x: NouvelEspace, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Crée l'espace et une invitation NOMINATIVE de son propriétaire : la personne ouvre le lien, crée SA passkey
    et entre propriétaire. L'exploitant ne voit jamais sa passkey et ne peut pas se connecter à sa place."""
    if not SLUG.match(x.slug):
        raise HTTPException(422, {"champ": "slug", "message": "Adresse d'espace : 3 à 32 caractères, minuscules, chiffres et tirets."})
    if (await s.execute(select(Espace).where(Espace.slug == x.slug))).scalar_one_or_none():
        raise HTTPException(409, {"champ": "slug", "message": "Cette adresse d'espace est déjà prise."})
    email = x.email_proprietaire.lower()
    if (await s.execute(select(Utilisateur).where(Utilisateur.email == email))).scalar_one_or_none():
        raise HTTPException(409, {"champ": "email_proprietaire", "message": "Un compte existe déjà avec cet e-mail."})
    await _confirmer(s, c, x.confirmation, "creation", x.slug)
    t = maintenant()
    e = Espace(id=identifiant("esp"), slug=x.slug, nom=_propre(x.nom, 120), cree_le=t, formule="libre", formule_origine="defaut", formule_depuis=t)
    s.add(e)
    await s.flush()
    await journal.inscrire(s, e.id, "espace.cree", {"espace": e.slug, **_auteur(c), "pour": email})
    code = "-".join(_secrets.token_hex(2).upper() for _ in range(3))
    from .routes_equipe import _normal

    inv = Invitation(
        id=identifiant("inv"),
        espace_id=e.id,
        code_sha256=sha256(_normal(code).encode()),
        nom_prevu=_propre(x.nom_proprietaire, 120),
        roles={},
        cree_par=c.utilisateur.id,
        cree_le=t,
        expire_le=t + reglages().invitation_duree_s,
        proprietaire=True,
        email_prevu=email,
    )
    s.add(inv)
    await journal.inscrire(s, e.id, "membre.invite", {"invitation": inv.id, "nom": inv.nom_prevu, "proprietaire": True, **_auteur(c), "expire_le": inv.expire_le})
    await s.commit()
    # Le code n'est montré qu'ici, une fois (gardé haché) : à transmettre au client, qui s'en sert avec SON e-mail.
    return {"espace": {"id": e.id, "slug": e.slug, "nom": e.nom}, "code": code, "lien": f"{url_console()}/invitation?code={quote(code)}", "expire_le": inv.expire_le}


# ── Agents ──────────────────────────────────────────────────────────────────
class Revocation(Geste):
    motif: str = Field(min_length=3, max_length=200)


@r.post("/agents/{agent_id}/revocation")
async def revoquer_agent(agent_id: str, x: Revocation, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Révoque un agent depuis le central (machine compromise, client parti) : connexion refusée dès maintenant."""
    a = await s.get(Agent, agent_id)
    if a is None:
        raise HTTPException(404, "Agent introuvable.")
    if a.statut not in ("approved", "pending"):
        raise HTTPException(409, f"Agent déjà {a.statut}.")
    await _confirmer(s, c, x.confirmation, "agent", a.id)
    a.statut, a.decide_le, a.decide_par = "revoked", maintenant(), c.utilisateur.id
    await journal.inscrire(s, a.espace_id, "operateur.agent_revoque", {**_auteur(c), "agent": a.id, "empreinte": a.empreinte, "motif": _propre(x.motif, 200)})
    await s.commit()
    await registre.envoyer(a.id, {"type": "revoked"})
    ferme = await registre.fermer(a.id, 4403, "agent revoque par l'exploitant")
    return {"statut": a.statut, "connexion_fermee": ferme}


# ── Équipe d'opérateurs ─────────────────────────────────────────────────────
@r.get("/operateurs")
async def equipe_operateurs(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    racine = sorted({e.strip().lower() for e in reglages().operateurs if e.strip()})
    lignes = (await s.execute(select(Operateur, Utilisateur).join(Utilisateur, Utilisateur.id == Operateur.utilisateur_id).order_by(Operateur.ajoute_le))).all()
    return {
        "racine": racine,
        "equipe": [{"id": u.id, "nom": u.nom, "email": u.email, "role": o.role, "ajoute_le": o.ajoute_le} for o, u in lignes],
        "roles": ROLES,
    }


class SaisieOperateur(Geste):
    email: EmailStr
    role: str = Field(max_length=16)


@r.post("/operateurs", status_code=201)
async def ajouter_operateur(x: SaisieOperateur, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    if x.role not in ROLES:
        raise HTTPException(422, {"champ": "role", "message": "Rôle : support, finance ou administrateur."})
    u = (await s.execute(select(Utilisateur).where(Utilisateur.email == x.email.lower(), Utilisateur.retire_le.is_(None)))).scalar_one_or_none()
    if u is None:
        raise HTTPException(404, {"champ": "email", "message": "Aucun compte avec cet e-mail : la personne crée d'abord son compte (avec sa passkey)."})
    if (await s.execute(select(func.count()).select_from(Passkey).where(Passkey.utilisateur_id == u.id))).scalar_one() == 0:
        raise HTTPException(409, "Ce compte n'a aucune passkey : le back-office ne s'ouvre qu'avec une passkey.")
    await _confirmer(s, c, x.confirmation, "operateurs", x.email.lower())  # cible : l'adresse saisie (la console ignore l'identifiant)
    o = await s.get(Operateur, u.id)
    avant = o.role if o else None
    if o is None:
        s.add(Operateur(utilisateur_id=u.id, role=x.role, ajoute_le=maintenant(), ajoute_par=c.utilisateur.id))
    else:
        o.role = x.role
    await journal.inscrire(s, c.espace_id, "operateur.equipe", {**_auteur(c), "membre": u.id, "email": u.email, "avant": avant, "role": x.role})
    await s.commit()
    return await equipe_operateurs(c, s)


@r.post("/operateurs/{uid}/retrait")
async def retirer_operateur(uid: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    o = await s.get(Operateur, uid)
    if o is None:
        raise HTTPException(404, "Cet opérateur n'est pas dans l'équipe (la racine KANTAMA_OPERATEURS se règle sur le serveur).")
    if uid == c.utilisateur.id:
        raise HTTPException(409, "Vous ne pouvez pas vous retirer vous-même.")
    await _confirmer(s, c, x.confirmation, "operateurs", uid)
    await s.delete(o)
    await journal.inscrire(s, c.espace_id, "operateur.equipe_retrait", {**_auteur(c), "membre": uid, "role": o.role})
    await s.commit()
    return await equipe_operateurs(c, s)


# ── Exports CSV ─────────────────────────────────────────────────────────────
def _csv(nom: str, entetes: list[str], lignes: list[list]) -> Response:
    """CSV pour Excel : BOM UTF-8, séparateur « ; » (réglages régionaux français), guillemets échappés par le module csv.
    Une cellule qui commencerait par = + - @ est préfixée d'une apostrophe (pas de formule exécutée à l'ouverture)."""
    tampon = io.StringIO()
    w = csv.writer(tampon, delimiter=";", quoting=csv.QUOTE_MINIMAL, lineterminator="\r\n")
    w.writerow(entetes)
    for ligne in lignes:
        w.writerow(["" if v is None else ("'" + v if isinstance(v, str) and v[:1] in "=+-@" else v) for v in ligne])
    return Response(
        content="﻿" + tampon.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="kantama-{nom}.csv"', "Cache-Control": "no-store"},
    )


@r.get("/exports/{nom}.csv")
async def exporter(nom: str, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    if nom == "espaces":
        lignes = (await s.execute(select(Espace).where(Espace.supprime_le.is_(None)).order_by(Espace.cree_le))).scalars().all()
        return _csv(
            nom,
            ["id", "adresse", "nom", "etat", "cree_le"],
            [[e.id, e.slug, e.nom, _etat_espace(e), e.cree_le] for e in lignes],
        )
    if nom == "journal":
        lignes = (
            await s.execute(
                select(Evenement, Espace.slug)
                .join(Espace, Espace.id == Evenement.espace_id)
                .where(Evenement.type.like("operateur.%"))
                .order_by(Evenement.at.desc())
                .limit(5000)
            )
        ).all()
        return _csv(
            nom,
            ["espace", "rang", "type", "le", "operateur", "motif"],
            [[slug, v.seq, v.type, v.at, (v.donnees or {}).get("operateur"), (v.donnees or {}).get("motif")] for v, slug in lignes],
        )
    raise HTTPException(404, "Export inconnu.")
