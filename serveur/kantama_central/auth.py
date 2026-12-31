"""Sessions : jeton opaque (cookie HttpOnly ou en-tête Authorization), seul son SHA-256 est gardé."""

from __future__ import annotations

import contextlib
import re
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request, Response
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from .config import reglages
from .crypto import maintenant, nouveau_jeton, sha256
from .db import session
from .modeles import SessionOuverte, Utilisateur

COOKIE = "kantama_session"
# Lot D (§42) : un espace résilié est en LECTURE SEULE. Seules ces écritures restent permises : se déconnecter,
# confirmer par passkey, rouvrir, et préparer / signer / abandonner les ordres du socle core.space.* (fermer un
# agent qui ne l'est pas encore, rouvrir) — routes_ordres refuse tout autre ordre. Révision du 2026-11-17 (D151, D197) :
# couper un accès reste toujours permis : révoquer un jeton d'assistant.
PERMIS_EN_LECTURE_SEULE = re.compile(
    r"^/v1/(session|confirmations/options|espace/reouverture|espace/resiliation/preparation|ordres/preparation|ordres/[^/]+/(approbations|abandon)"
    r"|assistants/[^/]+/revocation)$"
)


# Équipe (lot B) : un membre en attente d'approbation ne lit rien. SSO (lot F, §44) : il peut toutefois créer sa
# passkey (en attente elle aussi) pour que l'approbation couvre l'appareil avec lequel il signera.
PERMIS_EN_ATTENTE = ("/v1/moi", "/v1/session")
PERMIS_EN_ATTENTE_SSO = ("/v1/passkeys", "/v1/passkeys/options", "/v1/passkeys/verifier")


@dataclass
class Courant:
    utilisateur: Utilisateur
    passkey_id: str

    @property
    def espace_id(self) -> str:
        return self.utilisateur.espace_id

    @property
    def connexion(self) -> str:
        """« passkey », « secours » (code de secours) ou « sso » : seule la première est une passkey."""
        return "secours" if self.passkey_id.startswith("secours:") else "sso" if self.passkey_id.startswith("sso:") else "passkey"

    @property
    def sans_passkey(self) -> bool:
        return self.connexion != "passkey"


async def ouvrir(s: AsyncSession, reponse: Response, utilisateur_id: str, passkey_id: str, duree_s: int | None = None) -> str:
    """`passkey_id` dit comment la session s'est ouverte : l'identifiant d'une passkey, « secours:<rang> » (code de
    secours) ou « sso:<espace> » (lot F) ; seules les premières sont des passkeys. `duree_s` : session SSO (§44)."""
    u = await s.get(Utilisateur, utilisateur_id)
    if u is not None and u.suspendu_le is not None:
        # Lot H (§46) : désactivé par le fournisseur d'identité (SCIM) : aucune session ne s'ouvre, par aucun chemin.
        raise HTTPException(403, {"code": "membre_suspendu", "message": "Accès désactivé par le fournisseur d'identité de l'entreprise."})
    if u is not None and u.verrouille_le is not None:
        # Back-office opérateur : compte verrouillé par l'exploitant de la plateforme.
        raise HTTPException(403, {"code": "compte_verrouille", "message": "Ce compte est verrouillé. Contactez le support de Kantama."})
    # Espace lu explicitement : à l'inscription, `u` vient d'être créé et u.espace n'est pas chargé (chargement paresseux
    # interdit en asynchrone).
    from .modeles import Espace

    esp = await s.get(Espace, u.espace_id) if u is not None else None
    if esp is not None and esp.suspendu_le is not None:
        raise HTTPException(403, {"code": "espace_suspendu", "message": "Cet espace est suspendu. Contactez le support de Kantama."})
    jeton, empreinte = nouveau_jeton()
    t = maintenant()
    duree = duree_s or reglages().session_duree_s
    # Lot E (§43) : la session vaut pour le domaine où elle s'ouvre, et pour lui seul. Le cookie est sans
    # attribut Domain (hôte exact) : le navigateur ne l'envoie pas ailleurs ; le central le revérifie.
    from . import acces
    from .domaines import domaine_courant

    o = acces.origine()
    s.add(
        SessionOuverte(
            jeton_sha256=empreinte, utilisateur_id=utilisateur_id, passkey_id=passkey_id, cree_le=t, expire_le=t + duree, hote=domaine_courant(),
            ip=o.ip, navigateur=o.navigateur, vu_le=t,
        )
    )  # fmt: skip
    # Back-office V3 : chaque ouverture de session est inscrite (quand, d'où, par quelle méthode).
    methode = "secours" if passkey_id.startswith("secours:") else "sso" if passkey_id.startswith("sso:") else "passkey"
    s.add(acces.ligne(utilisateur_id, u.espace_id if u is not None else None, methode, True))
    reponse.set_cookie(COOKIE, jeton, max_age=duree, httponly=True, secure=reglages().cookie_securise, samesite="strict", path="/")
    return jeton


def _jeton(req: Request) -> str | None:
    h = req.headers.get("authorization", "")
    if h.lower().startswith("bearer "):
        return h[7:].strip()
    return req.cookies.get(COOKIE)


async def courant(req: Request, s: AsyncSession = Depends(session, scope="function")) -> Courant:
    jeton = _jeton(req)
    if not jeton:
        raise HTTPException(401, "Connexion requise.")
    from .crypto import de64

    try:
        cle = sha256(de64(jeton))
    except ValueError as e:
        raise HTTPException(401, "Connexion requise.") from e
    so = await s.get(SessionOuverte, cle)
    if so is None or so.expire_le < maintenant():
        raise HTTPException(401, "Session expirée : reconnectez-vous.")
    from .domaines import domaine_courant

    if so.hote != domaine_courant():
        # Lot E : un jeton ouvert sur un domaine ne vaut pas sur un autre (ni sur la console principale).
        raise HTTPException(401, "Connexion requise sur ce domaine.")
    u = await s.get(Utilisateur, so.utilisateur_id)
    if u is None or u.retire_le is not None or u.suspendu_le is not None or u.verrouille_le is not None:
        # Lot H : un membre désactivé par le fournisseur d'identité (SCIM) n'a plus aucune session.
        raise HTTPException(401, "Connexion requise.")
    if so.vu_le is None or so.vu_le < maintenant() - VU_TOUTES_S:
        so.vu_le = maintenant()  # dernière activité (back-office V3), au plus une écriture par minute et par session
    if u.reenrolement_le is not None and req.url.path not in PERMIS_REENROLEMENT:
        # Back-office V3 : l'exploitant exige un nouvel enrôlement. La session ne sert qu'à ajouter une passkey créée
        # maintenant ; dès qu'elle l'est (routes_comptes.ajout_verifier), tout redevient normal.
        raise HTTPException(403, {"code": "reenrolement_requis", "message": "Enregistrez une nouvelle passkey pour continuer : le support de Kantama l'a demandé."})
    if u.espace.suspendu_le is not None and req.url.path not in PERMIS_EN_ATTENTE:
        # Back-office opérateur : espace suspendu par l'exploitant. Rien ne se lit ni ne se prépare (aucun ordre) ;
        # /v1/moi et /v1/session restent pour que la console dise pourquoi et que l'on puisse se déconnecter.
        raise HTTPException(403, {"code": "espace_suspendu", "message": "Cet espace est suspendu. Contactez le support de Kantama."})
    permis = PERMIS_EN_ATTENTE + (PERMIS_EN_ATTENTE_SSO if so.passkey_id.startswith("sso:") else ())
    if u.etat == "en_attente" and req.url.path not in permis:
        # Équipe (lot B) : rien n'est lisible avant l'approbation par un gestionnaire (code comparé).
        raise HTTPException(403, {"code": "membre_en_attente", "message": "Votre accès attend l'approbation d'un gestionnaire de l'espace."})
    if u.espace.resilie_le is not None and req.method not in ("GET", "HEAD", "OPTIONS") and not PERMIS_EN_LECTURE_SEULE.match(req.url.path):
        from .cycle import refus_lecture_seule

        raise refus_lecture_seule(u.espace)
    if req.method not in ("GET", "HEAD", "OPTIONS") and not req.url.path.startswith("/v1/operateur/") and req.url.path not in PERMIS_EN_MAINTENANCE:
        # Back-office V2 : mode maintenance de la plateforme. La console passe en lecture seule (rien ne se prépare,
        # ne se crée ni ne se modifie) pour tous sauf les opérateurs ; les agents, eux, ne sont jamais coupés.
        from . import plateforme

        v = await plateforme.lire(s)
        if v.get("maintenance") and not await est_operateur(s, u):
            message = v.get("maintenance_message") or "Kantama est en maintenance : la console est en lecture seule pour quelques instants."
            raise HTTPException(503, {"code": "maintenance", "message": message})
    return Courant(utilisateur=u, passkey_id=so.passkey_id)


PERMIS_EN_MAINTENANCE = ("/v1/session",)
VU_TOUTES_S = 60
# Nouvel enrôlement exigé : se lire, se déconnecter, voir et ajouter ses passkeys, rien d'autre.
PERMIS_REENROLEMENT = ("/v1/moi", "/v1/session", "/v1/passkeys", "/v1/passkeys/options", "/v1/passkeys/verifier")


async def est_operateur(s: AsyncSession, u: Utilisateur) -> bool:
    """Opérateur de la plateforme : racine KANTAMA_OPERATEURS, ou membre de l'équipe ajouté au back-office."""
    from .modeles import Operateur

    if u.email.lower() in {e.strip().lower() for e in reglages().operateurs if e.strip()}:
        return True
    return await s.get(Operateur, u.id) is not None


async def fermer(req: Request, reponse: Response, s: AsyncSession) -> None:
    jeton = _jeton(req)
    if jeton:
        from .crypto import de64

        with contextlib.suppress(ValueError):
            await s.execute(delete(SessionOuverte).where(SessionOuverte.jeton_sha256 == sha256(de64(jeton))))
    reponse.delete_cookie(COOKIE, path="/")
