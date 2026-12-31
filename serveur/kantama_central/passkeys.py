"""Passkeys (WebAuthn) : inscription, connexion, conversion pour la liste de confiance des agents.

Lot E (§43) : le relying party (RP ID et origines) est celui de la REQUÊTE (domaines.courant()) : le RP ID
principal, ou celui d'un domaine personnalisé vérifié et activé."""

from __future__ import annotations

import json
import secrets

from cryptography.hazmat.primitives import serialization
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from webauthn import (
    generate_authentication_options,
    generate_registration_options,
    options_to_json,
    verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import decode_credential_public_key, decoded_public_key_to_cryptography
from webauthn.helpers.cose import COSEAlgorithmIdentifier
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

from . import domaines
from .config import reglages
from .crypto import b64, de64, maintenant
from .modeles import Defi

# Les seuls algorithmes que l'agent sait vérifier (agent/internal/webauthn).
ALGS = [COSEAlgorithmIdentifier.ECDSA_SHA_256, COSEAlgorithmIdentifier.RSASSA_PKCS1_v1_5_SHA_256]


async def nouveau_defi(s: AsyncSession, but: str, donnees: dict | None = None) -> Defi:
    d = Defi(id=secrets.token_hex(16), but=but, defi=secrets.token_bytes(32), donnees=donnees or {}, expire_le=maintenant() + reglages().defi_duree_s)
    s.add(d)
    await s.flush()
    return d


async def consommer_defi(s: AsyncSession, defi_id: str, but: str) -> Defi:
    """Un défi ne sert qu'une fois, même en cas d'échec de vérification."""
    d = await s.get(Defi, defi_id)
    if d is None or d.but != but:
        raise HTTPException(400, "Défi inconnu.")
    await s.delete(d)
    # Validé tout de suite : une vérification qui échoue ensuite ne doit pas rendre le défi réutilisable.
    await s.commit()
    if d.expire_le < maintenant():
        raise HTTPException(400, "Défi expiré : recommencez.")
    return d


def options_inscription(defi: Defi, handle: bytes, email: str, nom: str, exclure: list[str]) -> dict:
    r, rp = reglages(), domaines.courant()
    o = generate_registration_options(
        rp_id=rp.rp_id,
        rp_name=r.rp_nom,
        user_id=handle,
        user_name=email,
        user_display_name=nom,
        challenge=defi.defi,
        authenticator_selection=AuthenticatorSelectionCriteria(resident_key=ResidentKeyRequirement.REQUIRED, user_verification=UserVerificationRequirement.REQUIRED),
        exclude_credentials=[PublicKeyCredentialDescriptor(id=de64(c)) for c in exclure],
        supported_pub_key_algs=ALGS,
    )
    return {"defi_id": defi.id, "options": json.loads(options_to_json(o))}


def options_connexion(defi: Defi) -> dict:
    o = generate_authentication_options(rp_id=domaines.rp_id_courant(), challenge=defi.defi, user_verification=UserVerificationRequirement.REQUIRED)
    return {"defi_id": defi.id, "options": json.loads(options_to_json(o))}


def verifier_inscription(defi: Defi, credential: dict) -> dict:
    """Vérifie la réponse de navigator.credentials.create() ; renvoie ce qu'il faut garder."""
    rp = domaines.courant()
    try:
        v = verify_registration_response(
            credential=credential,
            expected_challenge=defi.defi,
            expected_rp_id=rp.rp_id,
            expected_origin=list(rp.origines),
            require_user_verification=True,
            supported_pub_key_algs=ALGS,
        )
    except Exception as e:  # py_webauthn lève plusieurs types ; on n'en révèle pas le détail
        raise HTTPException(400, "Passkey refusée : la vérification a échoué.") from e
    decodee = decode_credential_public_key(v.credential_public_key)
    spki = decoded_public_key_to_cryptography(decodee).public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return {
        "id": b64(v.credential_id),
        "cose": v.credential_public_key,
        "spki": b64(spki),
        "alg": int(decodee.alg),
        "compteur": v.sign_count,
        # Lot E : NULL sur le RP ID principal ; le domaine personnalisé sur lequel elle a été créée sinon.
        "rp_id": domaines.domaine_courant(),
    }


def verifier_connexion(defi: Defi, credential: dict, cle_cose: bytes, compteur: int) -> int:
    rp = domaines.courant()
    try:
        v = verify_authentication_response(
            credential=credential,
            expected_challenge=defi.defi,
            expected_rp_id=rp.rp_id,
            expected_origin=list(rp.origines),
            credential_public_key=cle_cose,
            credential_current_sign_count=compteur,
            require_user_verification=True,
        )
    except Exception as e:
        raise HTTPException(401, "Connexion refusée : la passkey n'a pas été vérifiée.") from e
    return v.new_sign_count
