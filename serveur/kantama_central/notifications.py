"""App mobile : notifications vers les téléphones liés, par l'API Expo Push (docs/protocole-central-agent.md §34).

Règles :
  - une notification ne porte JAMAIS le contenu d'un ordre : ni action, ni projet, ni paramètre, ni montant.
    Seulement un titre et un texte fixes, et, dans les données cachées, le genre (« ordre » ou « alerte »)
    et un identifiant pour ouvrir le bon écran. Le téléphone relit tout au central, puis l'ordre dans ses
    octets exacts ; on ne signe jamais depuis une notification ;
  - l'adresse du service est réglable (KANTAMA_PUSH_URL) : les essais la pointent vers un serveur factice
    local, jamais vers le vrai service ;
  - une notification part APRÈS la validation en base (l'écran ouvert doit trouver l'ordre) ;
  - un jeton que le service déclare inconnu (« DeviceNotRegistered ») est oublié.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re

import httpx
from sqlalchemy import delete, event, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session

from .config import reglages
from .db import fabrique
from .modeles import AppareilPush, Passkey, Utilisateur

log = logging.getLogger("kantama.notifications")
JETON = re.compile(r"^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{8,160}\]$")

# Textes FIXES : rien de l'ordre ni de l'alerte (le service de notification et Apple/Google les voient).
TEXTES = {
    "ordre": ("Un ordre attend votre signature", "Ouvrez Kantama pour le relire. Rien ne se signe depuis une notification."),
    "alerte": ("Nouvelle alerte", "Ouvrez Kantama pour la voir."),
    "signalement": ("Un ordre a été signalé", "Un appareil a refusé un ordre qu'il n'avait pas demandé. Ouvrez Kantama."),
    # Formules (§36) : fin de l'essai Équipe ou changement programmé. Ni formule ni limite dans le texte.
    "formule": ("La formule de votre espace a changé", "Ouvrez Kantama pour voir ce qui change. Rien n'est supprimé."),
    # Lot J (§48) : un ordre planifié a atteint son heure. Ni action ni résultat dans le texte.
    "planifie": ("Un ordre planifié a été traité", "Ouvrez Kantama pour voir son résultat."),
    # Facturation (§41) : échéance impayée. Ni montant, ni numéro, ni formule dans le texte.
    "facture": ("Une facture Kantama est à régler", "Ouvrez Kantama pour la voir. Rien n'est bloqué ni supprimé."),
    # Lot L (§50) : un accès d'urgence est demandé, ou a servi. Aux gestionnaires, sans jamais pouvoir être coupé.
    "urgence": ("Accès d'urgence dans votre espace", "Un ordre passe outre la politique de l'agent. Ouvrez Kantama pour le relire."),
}
_taches: set[asyncio.Task] = set()


def jeton_valide(j: str) -> bool:
    return bool(JETON.match(j))


def messages(jetons: list[str], genre: str, cible: str) -> list[dict]:
    titre, corps = TEXTES[genre]
    m = []
    for j in jetons:
        x = {"to": j, "title": titre, "body": corps, "data": {"genre": genre, "id": cible}, "sound": "default", "priority": "high"}
        if genre == "ordre":
            x["categoryId"] = "ordre"  # actions de la notification : « Ouvrir » et « Refuser » (ouvrent l'app)
        m.append(x)
    return m


async def _signataires(s, ordre_id: str) -> list[str] | None:
    """Équipe (lot B) : membres qui peuvent signer cet ordre (rôle dans son environnement) ; None si inconnu."""
    from .equipe import signataires_possibles
    from .modeles import Ordre, Projet

    o = await s.get(Ordre, ordre_id)
    if o is None:
        return None
    p = (await s.execute(select(Projet).where(Projet.espace_id == o.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    return [u.id for u in await signataires_possibles(s, o.espace_id, o.env, o.action, (p.environnements if p else []) or [])]


async def _jetons(espace_id: str, genre: str = "", cible: str = "") -> list[str]:
    async with fabrique()() as s:
        q = (
            select(AppareilPush.jeton)
            .join(Passkey, Passkey.id == AppareilPush.passkey_id)
            .join(Utilisateur, Utilisateur.id == AppareilPush.utilisateur_id)
            .where(Utilisateur.espace_id == espace_id, Passkey.suspendue_le.is_(None), Utilisateur.retire_le.is_(None))
        )
        if genre == "ordre" and (ids := await _signataires(s, cible)) is not None:
            # « Un ordre attend votre signature » : seulement aux téléphones des membres qui peuvent le signer.
            q = q.where(Utilisateur.id.in_(ids))
        if genre in ("alerte", "signalement"):
            # Lot H (§46) : un membre peut couper les notifications push des alertes (préférences d'alerte).
            q = q.where(or_(Utilisateur.alertes.is_(None), Utilisateur.alertes["push"].astext != "false"))
        if genre == "urgence":
            # Lot L (§50) : tous les gestionnaires, même ceux qui ont coupé les alertes (on ne coupe pas le bris de glace).
            from .equipe import gestionnaire, membres_actifs

            ids = [u.id for u in await membres_actifs(s, espace_id) if await gestionnaire(s, u)]
            q = q.where(Utilisateur.id.in_(ids))
        q = q.where(Utilisateur.suspendu_le.is_(None))
        return list((await s.execute(q)).scalars().all())


async def envoyer(espace_id: str, genre: str, cible: str) -> dict:
    """Envoie la notification `genre` à tous les téléphones liés de l'espace. Sans téléphone : rien ne part."""
    r = reglages()
    if not r.push_actif:
        return {"envoyes": 0}
    jetons = await _jetons(espace_id, genre, cible)
    if not jetons:
        return {"envoyes": 0}
    corps = messages(jetons, genre, cible)
    entetes = {"Accept": "application/json", "Content-Type": "application/json", "User-Agent": "Kantama-Central/1"}
    if r.push_jeton:
        entetes["Authorization"] = f"Bearer {r.push_jeton}"
    oublies: list[str] = []
    try:
        async with httpx.AsyncClient(timeout=r.push_delai_s, follow_redirects=False) as client:
            for tentative in range(2):  # une reprise après une erreur réseau ou une 5xx
                try:
                    rep = await client.post(r.push_url, json=corps, headers=entetes)
                except httpx.HTTPError:
                    if tentative:
                        raise
                    await asyncio.sleep(1)
                    continue
                if rep.status_code >= 500 and not tentative:
                    await asyncio.sleep(1)
                    continue
                break
        tickets = (rep.json() or {}).get("data") if rep.status_code == 200 else None
        if isinstance(tickets, list):
            for j, t in zip(jetons, tickets, strict=False):
                if isinstance(t, dict) and t.get("status") == "error" and (t.get("details") or {}).get("error") == "DeviceNotRegistered":
                    oublies.append(j)
        compte = {"envoyes": len(jetons), "statut": rep.status_code, "oublies": len(oublies)}
    except (httpx.HTTPError, ValueError) as e:
        log.warning("notifications : envoi impossible (%s)", type(e).__name__)
        compte = {"envoyes": 0, "erreur": type(e).__name__}
    if oublies:
        async with fabrique()() as s:
            await s.execute(delete(AppareilPush).where(AppareilPush.jeton.in_(oublies)))
            await s.commit()
    return compte


def plus_tard(espace_id: str, genre: str, cible: str) -> None:
    """Lance l'envoi en tâche de fond (l'appelant a déjà validé ce que le téléphone relira)."""
    try:
        boucle = asyncio.get_running_loop()
    except RuntimeError:
        return
    t = boucle.create_task(envoyer(espace_id, genre, cible))
    _taches.add(t)
    t.add_done_callback(_taches.discard)


def apres_validation(s: AsyncSession, espace_id: str, genre: str, cible: str) -> None:
    """Programme une notification pour APRÈS la validation de la transaction `s` (rien si elle est annulée)."""
    s.sync_session.info.setdefault("kantama_push", []).append((espace_id, genre, cible))


@event.listens_for(Session, "after_commit")
def _apres_commit(session: Session) -> None:
    for espace_id, genre, cible in session.info.pop("kantama_push", []):
        plus_tard(espace_id, genre, cible)


@event.listens_for(Session, "after_rollback")
def _apres_annulation(session: Session) -> None:
    session.info.pop("kantama_push", None)


async def attendre_tout() -> None:
    with contextlib.suppress(Exception):
        await asyncio.gather(*list(_taches), return_exceptions=True)
