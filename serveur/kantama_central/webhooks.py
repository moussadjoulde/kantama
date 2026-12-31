"""Notification sortante d'un espace : webhook générique signé HMAC-SHA256 (lot 5).

Requête : POST JSON vers l'adresse choisie par l'espace, avec
  Kantama-Evenement : alerte.ouverte, alerte.resolue, … ou webhook.essai
  Kantama-Livraison : identifiant de la livraison (le même pour toutes ses tentatives)
  Kantama-Signature : t=<horodatage>,v1=<hex HMAC-SHA256(secret, "<horodatage>." ‖ corps)>

Le récepteur recalcule la signature sur le corps BRUT reçu et refuse un horodatage trop ancien
(5 minutes conseillées). Trois tentatives au plus ; seules les 50 dernières livraisons sont gardées.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import ipaddress
import json
import secrets
import socket
import time
from urllib.parse import urlsplit

import httpx
from sqlalchemy import delete, select

from .config import reglages
from .crypto import b64, identifiant, maintenant
from .db import fabrique
from .modeles import Espace, LivraisonWebhook, Webhook

GARDEES = 50
_taches: set[asyncio.Task] = set()


class AdresseRefusee(ValueError):
    pass


def nouveau_secret() -> str:
    return "whsec_" + b64(secrets.token_bytes(32))


def signer(secret: str, horodatage: int, corps: bytes) -> str:
    mac = hmac.new(secret.encode(), str(horodatage).encode() + b"." + corps, hashlib.sha256).hexdigest()
    return f"t={horodatage},v1={mac}"


def _ip_refusee(ip: str) -> bool:
    a = ipaddress.ip_address(ip)
    return a.is_private or a.is_loopback or a.is_link_local or a.is_reserved or a.is_multicast or a.is_unspecified


async def verifier_adresse(url: str) -> str:
    """Contrôle l'adresse d'un webhook (à l'enregistrement ET avant chaque envoi : un nom de domaine
    peut changer de cible). Renvoie l'URL nettoyée ; lève AdresseRefusee sinon."""
    url = url.strip()
    try:
        u = urlsplit(url)
    except ValueError as e:
        raise AdresseRefusee("adresse illisible") from e
    local = reglages().webhook_reseau_local
    if u.scheme not in (("https", "http") if local else ("https",)):
        raise AdresseRefusee("l'adresse doit commencer par https://")
    if not u.hostname or u.username or u.password or len(url) > 500:
        raise AdresseRefusee("adresse invalide (pas d'identifiants dans l'adresse, 500 caractères au plus)")
    if local:
        return url
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(u.hostname, u.port or 443, type=socket.SOCK_STREAM)
    except OSError as e:
        raise AdresseRefusee("nom de domaine introuvable") from e
    if not infos or any(_ip_refusee(i[4][0]) for i in infos):
        raise AdresseRefusee("adresse privée ou locale refusée : le webhook doit être joignable sur Internet")
    return url


def charge(evenement: str, espace_slug: str, alerte: dict | None) -> dict:
    return {"id": identifiant("liv"), "type": evenement, "at": maintenant(), "espace": espace_slug, "alerte": alerte}


async def _livrer(espace_id: str, evenement: str, alerte: dict | None) -> dict:
    """Une livraison (jusqu'à 3 tentatives). Renvoie le compte rendu enregistré."""
    async with fabrique()() as s:
        w = await s.get(Webhook, espace_id)
        e = await s.get(Espace, espace_id)
        if w is None or e is None:
            return {"ok": False, "erreur": "aucun webhook"}
        if w.desactive_le is not None:  # back-office V3 : désactivé par l'exploitant (incident)
            return {"ok": False, "erreur": "webhook désactivé par le support de Kantama"}
        url, secret, slug = w.url, w.secret, e.slug
    corps_obj = charge(evenement, slug, alerte)
    corps = json.dumps(corps_obj, ensure_ascii=False, separators=(",", ":")).encode()
    r = {"id": corps_obj["id"], "ok": False, "statut_http": None, "duree_ms": None, "tentatives": 0, "erreur": None}
    attentes = [0.0, *reglages().webhook_essais]
    async with httpx.AsyncClient(timeout=reglages().webhook_delai_s, follow_redirects=False) as client:
        for attente in attentes:
            if attente:
                await asyncio.sleep(attente)
            r["tentatives"] += 1
            try:
                await verifier_adresse(url)
            except AdresseRefusee as err:
                r["erreur"] = str(err)
                break
            t = int(time.time())
            debut = time.monotonic()
            try:
                rep = await client.post(
                    url,
                    content=corps,
                    headers={
                        "Content-Type": "application/json",
                        "User-Agent": "Kantama-Webhook/1",
                        "Kantama-Evenement": evenement,
                        "Kantama-Livraison": corps_obj["id"],
                        "Kantama-Signature": signer(secret, t, corps),
                    },
                )
                r["duree_ms"], r["statut_http"] = int((time.monotonic() - debut) * 1000), rep.status_code
                if 200 <= rep.status_code < 300:
                    r["ok"], r["erreur"] = True, None
                    break
                r["erreur"] = f"réponse {rep.status_code}"
            except httpx.TimeoutException:
                r["erreur"] = "délai dépassé"
            except httpx.HTTPError:
                r["erreur"] = "connexion impossible"
    async with fabrique()() as s:
        s.add(
            LivraisonWebhook(
                id=r["id"],
                espace_id=espace_id,
                evenement=evenement,
                alerte_id=(alerte or {}).get("id"),
                at=maintenant(),
                ok=r["ok"],
                statut_http=r["statut_http"],
                duree_ms=r["duree_ms"],
                tentatives=r["tentatives"],
                erreur=r["erreur"],
            )
        )
        await s.flush()
        anciennes = select(LivraisonWebhook.id).where(LivraisonWebhook.espace_id == espace_id).order_by(LivraisonWebhook.at.desc(), LivraisonWebhook.id).offset(GARDEES)
        await s.execute(delete(LivraisonWebhook).where(LivraisonWebhook.id.in_(anciennes)))
        await s.commit()
    return r


async def livrer_maintenant(espace_id: str, evenement: str, alerte: dict | None) -> dict:
    return await _livrer(espace_id, evenement, alerte)


def notifier(effets: list[tuple[str, str, dict]]) -> None:
    """Après la validation en base : chaque effet (espace, événement, alerte) part en tâche de fond.
    Les espaces sans webhook sont ignorés par _livrer."""
    from . import alertes_sms, canaux, notifications

    for espace_id, evenement, alerte in effets:
        t = asyncio.get_running_loop().create_task(_livrer(espace_id, evenement, alerte))
        _taches.add(t)
        t.add_done_callback(_taches.discard)
        # App mobile : une alerte qui s'ouvre, s'aggrave ou se réveille prévient les téléphones liés.
        if evenement in ("alerte.ouverte", "alerte.aggravee", "alerte.reveillee") and alerte:
            genre = {"signalement": "signalement", "urgence": "urgence"}.get(str(alerte.get("regle")), "alerte")
            if genre != "urgence" or evenement == "alerte.ouverte":
                notifications.plus_tard(espace_id, genre, str(alerte.get("id", "")))
        # Lot H (§46) : une alerte GRAVE (panne) part aussi par SMS aux membres qui l'ont choisi (formule, débit).
        alertes_sms.plus_tard(espace_id, evenement, alerte)
        # Lot N4 (§56) : canaux de notification sortante de l'espace (Telegram, Slack, Discord, webhook), au texte fixe.
        canaux.plus_tard(espace_id, evenement, alerte)


async def attendre_tout() -> None:
    """Arrêt propre : laisse finir les livraisons en cours (tests, arrêt du central)."""
    with contextlib.suppress(Exception):
        await asyncio.gather(*list(_taches), return_exceptions=True)
    from . import canaux

    await canaux.attendre_tout()
