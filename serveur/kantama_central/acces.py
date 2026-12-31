"""Back-office V3 : d'où vient chaque requête (adresse, navigateur), historique des connexions, blocage d'adresses IP.

Adresse du client : `CF-Connecting-IP` (posé par Cloudflare, que le navigateur ne peut pas imposer), sinon le premier
`X-Forwarded-For` relayé par la console, sinon l'adresse de la connexion. Le central n'est joint que par la console
(réseau interne) et, pour les agents seuls, par le tunnel : il n'est jamais exposé directement au navigateur.

Blocage : une adresse ou une plage (CIDR) bloquée reçoit 403 `ip_bloquee` sur la connexion et les routes publiques
sensibles (inscription, connexion, code de secours, SSO, invitations), avant toute route. Les agents ne sont concernés
que par un blocage posé AVEC l'option « agents » (et son motif). La liste est gardée en cache (CACHE_S secondes) et
remplacée à chaque écriture depuis le back-office.

Connexions : chaque ouverture de session (auth.ouvrir) et chaque refus de connexion sont inscrits dans `connexions`.
Un refus est inscrit dans sa propre transaction : la requête refusée annule la sienne.
"""

from __future__ import annotations

import contextvars
import ipaddress
import json
import logging
import re
import time
from dataclasses import dataclass

from sqlalchemy import select, update

from .crypto import maintenant

log = logging.getLogger("kantama.acces")
CACHE_S = 15
SENSIBLES = re.compile(r"^/v1/(session(/options|/verifier|/secours)?|comptes/.*|sso/.*|invitations/.*)$")
AGENTS = "/v1/agents/connexion"


@dataclass
class Origine:
    ip: str | None
    navigateur: str | None


_courante: contextvars.ContextVar[Origine | None] = contextvars.ContextVar("kantama_origine", default=None)


def origine() -> Origine:
    return _courante.get() or Origine(None, None)


def _entete(scope, nom: bytes) -> str | None:
    for k, v in scope.get("headers") or []:
        if k == nom:
            return v.decode("latin-1")
    return None


def _ip(scope) -> str | None:
    brut = _entete(scope, b"cf-connecting-ip") or (_entete(scope, b"x-forwarded-for") or "").split(",")[0]
    brut = (brut or "").strip()
    if not brut and scope.get("client"):
        brut = scope["client"][0]
    try:
        return str(ipaddress.ip_address(brut)) if brut else None
    except ValueError:
        return None


# ── Blocages (cache) ────────────────────────────────────────────────────────
_blocages: dict = {"at": 0.0, "v": []}


def oublier() -> None:
    _blocages["at"] = 0.0


async def _actifs() -> list[dict]:
    if time.monotonic() - _blocages["at"] < CACHE_S:
        return _blocages["v"]
    from .db import fabrique
    from .modeles import BlocageIp

    t = maintenant()
    async with fabrique()() as s:
        lignes = (await s.execute(select(BlocageIp).where(BlocageIp.retire_le.is_(None)))).scalars().all()
    v = []
    for b in lignes:
        if b.fin_le is not None and b.fin_le <= t:
            continue
        try:
            v.append({"id": b.id, "reseau": ipaddress.ip_network(b.plage, strict=False), "agents": b.agents, "fin": b.fin_le})
        except ValueError:
            continue
    _blocages["at"], _blocages["v"] = time.monotonic(), v
    return v


async def bloquant(ip: str | None, agents: bool = False) -> dict | None:
    if not ip:
        return None
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return None
    t = maintenant()
    for b in await _actifs():
        if (b["fin"] is None or b["fin"] > t) and a.version == b["reseau"].version and a in b["reseau"] and (b["agents"] or not agents):
            return b
    return None


async def _compter_refus(blocage_id: str) -> None:
    from .db import fabrique
    from .modeles import BlocageIp

    try:
        async with fabrique()() as s:
            await s.execute(update(BlocageIp).where(BlocageIp.id == blocage_id).values(refus=BlocageIp.refus + 1))
            await s.commit()
    except Exception:  # un compteur ne doit jamais empêcher de refuser
        log.warning("blocage %s : refus non compté", blocage_id)


class Contexte:
    """Middleware ASGI : pose l'origine de la requête et refuse une adresse bloquée sur les routes sensibles."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        o = Origine(_ip(scope), (_entete(scope, b"user-agent") or "")[:200] or None)
        chemin = scope.get("path", "")
        agent = chemin == AGENTS
        if agent or SENSIBLES.match(chemin):
            b = await bloquant(o.ip, agents=agent)
            if b is not None:
                await _compter_refus(b["id"])
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 4403})
                    return
                corps = json.dumps({"detail": {"code": "ip_bloquee", "message": "Accès refusé depuis cette adresse."}}, ensure_ascii=False).encode()
                await send(
                    {"type": "http.response.start", "status": 403, "headers": [(b"content-type", b"application/json; charset=utf-8"), (b"cache-control", b"no-store")]}
                )
                await send({"type": "http.response.body", "body": corps})
                return
        jeton = _courante.set(o)
        try:
            await self.app(scope, receive, send)
        finally:
            _courante.reset(jeton)


# ── Historique des connexions ───────────────────────────────────────────────
def ligne(utilisateur_id: str | None, espace_id: str | None, methode: str, succes: bool, raison: str | None = None):
    from .modeles import Connexion

    o = origine()
    return Connexion(at=maintenant(), utilisateur_id=utilisateur_id, espace_id=espace_id, ip=o.ip, navigateur=o.navigateur, methode=methode, succes=succes, raison=raison)


async def noter_refus(methode: str, raison: str, utilisateur_id: str | None = None, espace_id: str | None = None) -> None:
    """Refus de connexion, inscrit dans sa propre transaction (celle de la requête refusée est annulée)."""
    from .db import fabrique

    try:
        async with fabrique()() as s:
            s.add(ligne(utilisateur_id, espace_id, methode, False, raison[:64]))
            await s.commit()
    except Exception:  # l'historique ne doit jamais changer la réponse
        log.warning("connexion refusée non inscrite (%s)", raison)
