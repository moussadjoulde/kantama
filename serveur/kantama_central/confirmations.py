"""Confirmations fortes par passkey (planche v8 : C:enrol-approuver, C:appareil-retrait).

Un geste de confiance (approuver un agent, retirer une passkey) se confirme par une assertion WebAuthn
fraîche, sur un défi à usage unique lié AU geste (but) et À SA CIBLE : la session ne suffit pas.

Retirer une passkey :
  - jamais la dernière de l'espace ;
  - signé par min(2, passkeys restantes) appareils DISTINCTS, aucun n'étant la passkey retirée
    (on retire souvent un appareil perdu : il ne doit pas pouvoir s'opposer, ni signer) ;
  - la demande en cours (premières signatures) vit 10 minutes, consultable depuis l'autre appareil ;
  - une fois retirée au central, la console prépare pour chaque agent approuvé l'ordre signé
    core.trust.remove : chaque agent garde SA liste de confiance et ne la modifie que sur ordre signé.
"""

from __future__ import annotations

import secrets

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import passkeys
from .auth import Courant
from .crypto import maintenant
from .modeles import Defi, Passkey, Utilisateur

DUREE_DEMANDE_S = 600


class Confirmation(BaseModel):
    defi_id: str = Field(max_length=64)
    credential: dict


async def options(s: AsyncSession, c: Courant, but: str, cible: str) -> dict:
    d = await passkeys.nouveau_defi(s, "confirmation", {"but": but, "cible": cible, "utilisateur": c.utilisateur.id})
    return passkeys.options_connexion(d)


async def verifier(s: AsyncSession, c: Courant, conf: Confirmation, but: str, cible: str, exclure: set[str] | None = None) -> Passkey:
    """Vérifie l'assertion ; renvoie la passkey qui a confirmé (d'un membre de l'espace, hors `exclure`)."""
    d = await passkeys.consommer_defi(s, conf.defi_id, "confirmation")
    if d.donnees.get("but") != but or d.donnees.get("cible") != cible or d.donnees.get("utilisateur") != c.utilisateur.id:
        raise HTTPException(403, "Ce défi ne confirme pas ce geste.")
    pk = await s.get(Passkey, str(conf.credential.get("id", "")))
    if pk is None:
        raise HTTPException(401, "Passkey inconnue.")
    u = await s.get(Utilisateur, pk.utilisateur_id)
    if u is None or u.espace_id != c.espace_id:
        raise HTTPException(403, "Cette passkey n'appartient pas à l'espace.")
    if u.id != c.utilisateur.id:
        # Équipe (lot B) : un geste de confiance se confirme avec SES appareils, jamais avec ceux d'un autre membre.
        raise HTTPException(403, "Cette passkey est celle d'un autre membre.")
    if exclure and pk.id in exclure:
        raise HTTPException(403, "Cette passkey ne peut pas confirmer ce geste.")
    if pk.suspendue_le:  # app mobile (M:signaler) : suspendue après un ordre signalé
        raise HTTPException(403, "Passkey suspendue : deux appareils de confiance doivent la réactiver.")
    if pk.desactivee_le:  # back-office V3 : désactivée par l'exploitant pour le central
        raise HTTPException(403, {"code": "passkey_desactivee", "message": "Cette passkey a été désactivée par le support de Kantama."})
    if pk.en_attente_le:  # SSO (lot F) : pas encore approuvée, elle ne confirme rien
        raise HTTPException(403, {"code": "passkey_en_attente", "message": "Cette passkey attend son approbation : elle ne confirme encore rien."})
    from .domaines import exiger_passkey_ici

    exiger_passkey_ici(pk.rp_id, u.espace_id)
    pk.compteur = passkeys.verifier_connexion(d, conf.credential, pk.cle_cose, pk.compteur)
    pk.utilise_le = maintenant()
    return pk


async def demande_retrait(s: AsyncSession, espace_id: str, passkey_id: str) -> Defi | None:
    """Demande de retrait en cours pour cette passkey (non échue)."""
    lignes = (await s.execute(select(Defi).where(Defi.but == "retrait", Defi.expire_le > maintenant()))).scalars().all()
    return next((d for d in lignes if d.donnees.get("espace") == espace_id and d.donnees.get("passkey") == passkey_id), None)


async def nouvelle_demande(s: AsyncSession, espace_id: str, passkey_id: str, requises: int) -> Defi:
    d = Defi(
        id=secrets.token_hex(16),
        but="retrait",
        defi=secrets.token_bytes(32),
        donnees={"espace": espace_id, "passkey": passkey_id, "requises": requises, "signataires": []},
        expire_le=maintenant() + DUREE_DEMANDE_S,
    )
    s.add(d)
    await s.flush()
    return d


def vue_demande(d: Defi | None) -> dict | None:
    if d is None:
        return None
    return {
        "signees": len(d.donnees.get("signataires", [])),
        "requises": d.donnees.get("requises", 1),
        "expire_le": d.expire_le,
        "signataires": [x.get("libelle") for x in d.donnees.get("signataires", [])],
    }
