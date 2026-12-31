"""Espaces, utilisateurs et passkeys : aucun mot de passe, nulle part."""

from __future__ import annotations

import re
import secrets

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, passkeys
from .auth import Courant, courant, fermer, ouvrir
from .crypto import identifiant, maintenant
from .db import session
from .modeles import Espace, Passkey, Utilisateur

r = APIRouter(prefix="/v1", tags=["comptes"])
SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$")


class Inscription(BaseModel):
    espace: str = Field(description="adresse de l'espace : ibrahima → ibrahima.kantama.app")
    nom: str = Field(min_length=1, max_length=120)
    email: EmailStr
    libelle: str = Field(default="Premier appareil", min_length=1, max_length=120)


class Reponse(BaseModel):
    defi_id: str
    credential: dict


class LibellePasskey(BaseModel):
    libelle: str = Field(default="Nouvel appareil", min_length=1, max_length=120)


def _vue_utilisateur(u: Utilisateur) -> dict:
    return {"id": u.id, "nom": u.nom, "email": u.email, "espace": {"id": u.espace.id, "slug": u.espace.slug, "nom": u.espace.nom}}


@r.post("/comptes/inscription/options")
async def inscription_options(c: Inscription, s: AsyncSession = Depends(session, scope="function")):
    from .domaines import exiger_principal

    exiger_principal("La création d'un espace")
    from .operateur import exiger_inscriptions_ouvertes

    await exiger_inscriptions_ouvertes(s)
    if not SLUG.match(c.espace):
        raise HTTPException(422, "Adresse d'espace : 3 à 32 caractères, minuscules, chiffres et tirets.")
    if (await s.execute(select(Espace).where(Espace.slug == c.espace))).scalar_one_or_none():
        raise HTTPException(409, "Cette adresse d'espace est déjà prise.")
    if (await s.execute(select(Utilisateur).where(Utilisateur.email == c.email.lower()))).scalar_one_or_none():
        raise HTTPException(409, "Un compte existe déjà avec cet e-mail.")
    handle = secrets.token_bytes(32)
    d = await passkeys.nouveau_defi(s, "inscription", {"espace": c.espace, "nom": c.nom, "email": c.email.lower(), "libelle": c.libelle, "handle": handle.hex()})
    return passkeys.options_inscription(d, handle, c.email.lower(), c.nom, [])


@r.post("/comptes/inscription/verifier", status_code=201)
async def inscription_verifier(rep: Reponse, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    from .domaines import exiger_principal

    exiger_principal("La création d'un espace")
    from .operateur import exiger_inscriptions_ouvertes

    await exiger_inscriptions_ouvertes(s)
    d = await passkeys.consommer_defi(s, rep.defi_id, "inscription")
    pk = passkeys.verifier_inscription(d, rep.credential)
    info, t = d.donnees, maintenant()
    if (await s.execute(select(Espace).where(Espace.slug == info["espace"]))).scalar_one_or_none():
        raise HTTPException(409, "Cette adresse d'espace vient d'être prise.")
    esp = Espace(id=identifiant("esp"), slug=info["espace"], nom=info["espace"], cree_le=t)
    u = Utilisateur(id=identifiant("usr"), espace_id=esp.id, nom=info["nom"], email=info["email"], handle=bytes.fromhex(info["handle"]), cree_le=t)
    s.add_all([esp, u])
    await s.flush()
    s.add(
        Passkey(
            id=pk["id"],
            utilisateur_id=u.id,
            cle_cose=pk["cose"],
            cle_spki=pk["spki"],
            alg=pk["alg"],
            libelle=info["libelle"],
            compteur=pk["compteur"],
            cree_le=t,
            utilise_le=t,
        )
    )
    await journal.inscrire(s, esp.id, "espace.cree", {"espace": esp.slug, "par": u.id})
    await journal.inscrire(s, esp.id, "passkey.ajoutee", {"passkey": pk["id"][:16], "libelle": info["libelle"], "par": u.id, "via": "création du compte"})
    jeton = await ouvrir(s, reponse, u.id, pk["id"])
    await s.refresh(u, ["espace"])
    return {"utilisateur": _vue_utilisateur(u), "jeton": jeton}


@r.post("/session/options")
async def connexion_options(s: AsyncSession = Depends(session, scope="function")):
    return passkeys.options_connexion(await passkeys.nouveau_defi(s, "connexion"))


@r.post("/session/verifier")
async def connexion_verifier(rep: Reponse, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    from . import acces

    d = await passkeys.consommer_defi(s, rep.defi_id, "connexion")
    pk = await s.get(Passkey, str(rep.credential.get("id", "")))
    if pk is None:
        await acces.noter_refus("passkey", "passkey inconnue")
        raise HTTPException(401, "Passkey inconnue.")
    proprietaire = await s.get(Utilisateur, pk.utilisateur_id)
    refus = acces_refuse(pk)
    if refus is not None:
        await acces.noter_refus("passkey", refus[0], pk.utilisateur_id, proprietaire.espace_id if proprietaire else None)
        raise refus[1]
    if pk.suspendue_le:  # app mobile (M:signaler) : suspendue après un ordre signalé
        raise HTTPException(403, "Passkey suspendue : deux appareils de confiance doivent la réactiver.")
    if pk.en_attente_le:  # SSO (lot F) : créée depuis une session SSO, pas encore approuvée
        raise HTTPException(403, {"code": "passkey_en_attente", "message": "Cette passkey attend l'approbation d'un gestionnaire (code comparé)."})
    u = await s.get(Utilisateur, pk.utilisateur_id)
    from .domaines import exiger_passkey_ici

    exiger_passkey_ici(pk.rp_id, u.espace_id)  # lot E : une passkey ne sert que sur son domaine
    try:
        pk.compteur = passkeys.verifier_connexion(d, rep.credential, pk.cle_cose, pk.compteur)
    except HTTPException:
        await acces.noter_refus("passkey", "signature invalide", u.id, u.espace_id)
        raise
    pk.utilise_le = maintenant()
    from . import routes_sso

    if await routes_sso.obligatoire_pour(s, u):
        # SSO obligatoire (lot F, D167) : la passkey seule n'ouvre plus de session, sauf au propriétaire.
        refus = routes_sso.refus_obligatoire(await routes_sso.fournisseur(s, u.espace_id))
        await s.commit()  # compteur de signature avancé : l'assertion ne se rejoue pas
        raise refus
    jeton = await ouvrir(s, reponse, u.id, pk.id)
    return {"utilisateur": _vue_utilisateur(u), "jeton": jeton}


def acces_refuse(pk: Passkey) -> tuple[str, HTTPException] | None:
    """Back-office V3 : une passkey désactivée par l'exploitant n'ouvre plus de session (ni ne confirme, ni ne signe par
    le central)."""
    if pk.desactivee_le:
        return "passkey désactivée", HTTPException(
            403, {"code": "passkey_desactivee", "message": "Cette passkey a été désactivée par le support de Kantama : utilisez un autre appareil."}
        )
    return None


@r.delete("/session", status_code=204)
async def deconnexion(req: Request, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    await fermer(req, reponse, s)


@r.get("/moi")
async def moi(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    from . import cycle, equipe, routes_sso

    u = c.utilisateur
    return {
        # Lot F (§44) : comment la session s'est ouverte, passkeys approuvées et en attente, SSO de l'espace.
        **await routes_sso.vue_moi(s, c),
        **_vue_utilisateur(u),
        "role_espace": u.role_espace,
        "etat": u.etat,
        "code": u.code_approbation if u.etat == "en_attente" else None,
        "gestionnaire": await equipe.gestionnaire(s, u),
        # Lot D (§42) : bandeau « Espace résilié, lecture seule jusqu'au … » sur toutes les pages.
        "resiliation": {"le": u.espace.resilie_le, "lecture_jusqua": cycle.lecture_jusqua(u.espace)} if u.espace.resilie_le else None,
    }


@r.get("/passkeys")
async def lister_passkeys(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    lignes = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == c.utilisateur.id).order_by(Passkey.rang))).scalars().all()
    from .confirmations import demande_retrait, vue_demande
    from .routes_mobile import demande_reactivation

    return [
        {
            "id": p.id,
            "libelle": p.libelle,
            "alg": p.alg,
            "cree_le": p.cree_le,
            "utilise_le": p.utilise_le,
            "cet_appareil": p.id == c.passkey_id,
            "retrait": vue_demande(await demande_retrait(s, c.espace_id, p.id)),
            "suspendue_le": p.suspendue_le,
            # Lot E : domaine personnalisé sur lequel elle a été créée (absent : console principale).
            "domaine": p.rp_id,
            "reactivation": vue_demande(await demande_reactivation(s, c.espace_id, p.id)) if p.suspendue_le else None,
            # Lot F : créée depuis une session SSO, elle attend une approbation ; le code est à lire au gestionnaire.
            "en_attente": bool(p.en_attente_le),
            "code": p.code_approbation if p.en_attente_le else None,
        }
        for p in lignes
    ]


@r.post("/passkeys/options")
async def ajout_options(lib: LibellePasskey, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    existantes = (await s.execute(select(Passkey.id).where(Passkey.utilisateur_id == c.utilisateur.id))).scalars().all()
    d = await passkeys.nouveau_defi(s, "passkey", {"utilisateur": c.utilisateur.id, "libelle": lib.libelle})
    return passkeys.options_inscription(d, c.utilisateur.handle, c.utilisateur.email, c.utilisateur.nom, list(existantes))


@r.post("/passkeys/verifier", status_code=201)
async def ajout_verifier(rep: Reponse, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    d = await passkeys.consommer_defi(s, rep.defi_id, "passkey")
    if d.donnees.get("utilisateur") != c.utilisateur.id:
        raise HTTPException(403, "Ce défi appartient à un autre compte.")
    pk = passkeys.verifier_inscription(d, rep.credential)
    if await s.get(Passkey, pk["id"]):
        raise HTTPException(409, "Cette passkey est déjà enregistrée.")
    t = maintenant()
    # SSO (lot F, D168) : une session ouverte par le fournisseur ne prouve aucune passkey ; l'appareil ajouté depuis
    # elle attend une approbation (gestionnaire, code comparé ; ou une passkey déjà approuvée du membre).
    attente = c.connexion == "sso"
    code = f"{secrets.randbelow(10**6):06d}" if attente else None
    s.add(
        Passkey(
            id=pk["id"],
            utilisateur_id=c.utilisateur.id,
            cle_cose=pk["cose"],
            cle_spki=pk["spki"],
            alg=pk["alg"],
            libelle=d.donnees["libelle"],
            compteur=pk["compteur"],
            cree_le=t,
            rp_id=pk["rp_id"],
            en_attente_le=t if attente else None,
            code_approbation=code,
        )
    )
    # Planche v8 (C:appareils, « Ajout signé par ») : l'appareil de la session qui a ajouté celui-ci.
    via = await s.get(Passkey, c.passkey_id) if not c.sans_passkey else None
    libelle_via = via.libelle if via else "session SSO (en attente d'approbation)" if attente else "code de secours"
    await journal.inscrire(
        s,
        c.espace_id,
        "passkey.ajoutee",
        {"passkey": pk["id"][:16], "libelle": d.donnees["libelle"], "par": c.utilisateur.id, "via": libelle_via, **({"en_attente": True} if attente else {})},
    )
    if c.utilisateur.reenrolement_le is not None and not attente:
        # Back-office V3 : le nouvel enrôlement exigé par l'exploitant est fait (passkey créée maintenant, pas en attente).
        demande_le, c.utilisateur.reenrolement_le = c.utilisateur.reenrolement_le, None
        await journal.inscrire(s, c.espace_id, "compte.reenrolement_fait", {"par": c.utilisateur.id, "demande_le": demande_le, "passkey": pk["id"][:16]})
    return {"id": pk["id"], "libelle": d.donnees["libelle"], "en_attente": attente, "code": code}
