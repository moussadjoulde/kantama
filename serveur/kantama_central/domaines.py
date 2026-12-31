"""Domaine personnalisé d'un espace (lot E, docs/protocole-central-agent.md §43, décisions D154 et suivantes).

Un espace Entreprise peut servir sa console sur son propre domaine (ops.client.com). Trois garanties :

1. **Hôte** : le relais de la console transmet l'hôte demandé par le navigateur (`X-Kantama-Hote`). Le central
   n'accepte que les hôtes de la console principale (`config.hotes_principaux`) et les domaines VÉRIFIÉS (TXT
   `_kantama.<domaine>`) et ACTIVÉS d'un espace ; tout autre hôte → 421. Une requête sans cet en-tête (agents,
   app mobile vers le central, outils) est servie comme la console principale.
2. **Relying party** : sur un domaine personnalisé, les passkeys sont créées sur CE domaine (RP ID = le domaine,
   origine `KANTAMA_DOMAINE_ORIGINE_MODELE`). Les passkeys existantes, l'app mobile et les liens « relire et
   signer » restent sur le RP ID principal, qui ne change jamais : rien ne casse pendant la bascule.
3. **Agents** : l'agent n'accepte le domaine que par l'ordre SIGNÉ `core.rp.add` (deux appareils, gouvernance),
   que le central prépare et ne peut pas signer. Il le retire par `core.rp.remove`.

Le contexte de la requête (RP en vigueur, domaine) vit dans une variable de contexte posée par `Hotes`, le
middleware ASGI : `passkeys`, `auth` et les routes la lisent sans rien recevoir en paramètre.
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import re
import secrets
import time
from dataclasses import dataclass

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .config import hote_de, hotes_principaux, reglages

ENTETE = "x-kantama-hote"
PREFIXE_TXT = "_kantama"
VALEUR_TXT = "kantama-verification="
_NOM = re.compile(r"^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$")


@dataclass(frozen=True)
class RP:
    """Relying party d'une requête : RP ID, origines exactes, et le domaine personnalisé (None : principal)."""

    rp_id: str
    origines: tuple[str, ...]
    domaine: str | None = None
    espace_id: str | None = None


_courant: contextvars.ContextVar[RP | None] = contextvars.ContextVar("kantama_rp", default=None)


def principal() -> RP:
    r = reglages()
    return RP(r.rp_id, tuple(r.origines))


def courant() -> RP:
    return _courant.get() or principal()


def domaine_courant() -> str | None:
    """Domaine personnalisé de la requête en cours (None : console principale)."""
    return courant().domaine


def rp_id_courant() -> str:
    return courant().rp_id


def origine(nom: str) -> str:
    return reglages().domaine_origine_modele.replace("{domaine}", nom)


def rp_du_domaine(nom: str, espace_id: str | None = None) -> RP:
    return RP(nom, (origine(nom),), nom, espace_id)


# ── Changement de domaine principal ────────────────────────────────────────
def anciens() -> dict[str, RP]:
    """Domaines principaux PRÉCÉDENTS encore servis (KANTAMA_RP_ANCIENS), par hôte. Sur leur hôte, la requête a pour
    RP l'ancien domaine, comme un domaine personnalisé sans espace : seules les passkeys de CE domaine y entrent
    (exiger_passkey_ici), les sessions y sont cloisonnées, les gestes « principal seulement » y sont refusés."""
    sortie: dict[str, RP] = {}
    for x in reglages().rp_anciens or []:
        rp_id = hote_de(str((x or {}).get("rp_id") or ""))
        if not rp_id or rp_id == reglages().rp_id:
            continue
        origines = tuple(str(o).rstrip("/") for o in ((x or {}).get("origines") or [f"https://{rp_id}"]))
        sortie[rp_id] = RP(rp_id, origines, rp_id, None)
    return sortie


def rp_effectif(rp_id_passkey: str | None) -> str:
    """RP ID réel d'une passkey : le sien, ou le principal EN VIGUEUR pour une passkey principale (rp_id NULL)."""
    return rp_id_passkey or reglages().rp_id


def principal_de_agent(a) -> str:
    """Domaine que l'agent a épinglé à son approbation (il y vérifie les passkeys sans rp_id). Inconnu (agent d'avant
    le champ, pas encore synchronisé) : le principal en vigueur, comme avant ce lot."""
    return (getattr(a, "rp_principal", None) or reglages().rp_id) if a else reglages().rp_id


def accepte(a, rp_id: str) -> bool:
    """L'agent vérifiera-t-il une signature faite sur `rp_id` ? Oui pour son domaine épinglé, ou pour un domaine qu'il
    a accepté par core.rp.add signé (inventaire, informatif : la garantie reste chez lui)."""
    return rp_id == principal_de_agent(a) or agent_connait(a, rp_id)


_synchronise: str | None = None


async def synchroniser() -> None:
    """Mémorise le principal (reglages_plateforme « rp_principal ») et, quand il CHANGE, rattache à l'ancien tout ce
    qui en dépendait implicitement : passkeys principales (rp_id NULL → ancien : elles ne marchent que sur l'ancien
    hôte, aucune passkey ne change de domaine en WebAuthn), sessions principales (hote NULL → ancien), domaine épinglé
    des agents qui ne l'avaient pas. Idempotent ; appelé avant la première requête servie par ce processus."""
    global _synchronise
    from sqlalchemy import update

    from .db import fabrique
    from .modeles import Agent, Passkey, ReglagePlateforme, SessionOuverte

    actuel = reglages().rp_id
    t = int(time.time())
    async with fabrique()() as s:
        r = await s.get(ReglagePlateforme, "rp_principal", with_for_update=True)
        precedent = (r.valeur or {}).get("rp_id") if r else None
        if r is None:
            s.add(ReglagePlateforme(cle="rp_principal", valeur={"rp_id": actuel, "depuis": t}, maj_le=t))
        elif precedent != actuel:
            await s.execute(update(Passkey).where(Passkey.rp_id.is_(None)).values(rp_id=precedent))
            await s.execute(update(SessionOuverte).where(SessionOuverte.hote.is_(None)).values(hote=precedent))
            await s.execute(update(Agent).where(Agent.rp_principal.is_(None), Agent.statut != "pending").values(rp_principal=precedent))
            historique = [*((r.valeur or {}).get("historique") or []), {"rp_id": precedent, "jusqu_au": t}][-10:]
            r.valeur, r.maj_le = {"rp_id": actuel, "depuis": t, "historique": historique}, t
        await s.execute(update(Agent).where(Agent.rp_principal.is_(None), Agent.statut != "pending").values(rp_principal=actuel))
        await s.commit()
    _synchronise = actuel


_verrou_sync: asyncio.Lock | None = None


async def _assurer_synchronise() -> None:
    global _verrou_sync
    if _synchronise == reglages().rp_id:
        return
    if _verrou_sync is None:
        _verrou_sync = asyncio.Lock()
    async with _verrou_sync:
        if _synchronise != reglages().rp_id:
            await synchroniser()


# ── Noms ───────────────────────────────────────────────────────────────────
def normaliser(nom: str) -> str:
    """Valide et normalise un domaine saisi : minuscules, sans schéma, chemin, port ni point final. Refuse les
    adresses IP, localhost, les hôtes de la console principale et leurs sous-domaines, et *.localhost hors essais."""
    n = hote_de(nom.strip()) if nom else ""
    if not _NOM.match(n):
        raise HTTPException(422, {"code": "domaine_invalide", "message": "Domaine attendu, par exemple ops.exemple.com (lettres, chiffres, tirets ; pas d'adresse IP)."})
    if n.endswith(".localhost") and not reglages().domaines_localhost:
        raise HTTPException(422, {"code": "domaine_invalide", "message": "Un domaine en .localhost n'est accepté que dans les essais."})
    r = reglages()
    for h in hotes_principaux() | {r.rp_id} | set(anciens()):
        # Essais : la console principale est sur « localhost » et le domaine du client sur un de ses sous-domaines.
        sous_domaine = n.endswith("." + h) and not (h == "localhost" and r.domaines_localhost)
        if n == h or sous_domaine:
            raise HTTPException(422, {"code": "domaine_invalide", "message": "Ce domaine est celui de Kantama : choisissez un domaine de votre organisation."})
    return n


def enregistrement(nom: str, jeton: str) -> dict:
    return {"type": "TXT", "nom": f"{PREFIXE_TXT}.{nom}", "valeur": f"{VALEUR_TXT}{jeton}"}


def cible() -> str:
    """Cible du CNAME à donner au client : KANTAMA_DOMAINE_CIBLE, sinon l'hôte de la console principale."""
    from .config import url_console

    return reglages().domaine_cible or hote_de(url_console())


def nouveau_jeton() -> str:
    return secrets.token_urlsafe(24)


# ── Vérification DNS ───────────────────────────────────────────────────────
async def lire_txt(nom: str) -> list[str]:
    """Valeurs TXT de `nom`, par une vraie requête DNS (dnspython). Le résolveur est celui du système, ou
    KANTAMA_DNS_SERVEURS / KANTAMA_DNS_PORT (les essais visent un faux serveur local, jamais un DNS public).
    Lève LookupError avec une raison lisible."""
    import dns.asyncresolver
    import dns.exception
    import dns.resolver

    r = reglages()
    res = dns.asyncresolver.Resolver(configure=not r.dns_serveurs)
    if r.dns_serveurs:
        res.nameservers = list(r.dns_serveurs)
    res.port = r.dns_port
    res.lifetime = r.dns_delai_s
    try:
        rep = await res.resolve(nom, "TXT", search=False)
    except dns.resolver.NXDOMAIN as e:
        raise LookupError(f"aucun enregistrement {nom} (NXDOMAIN)") from e
    except dns.resolver.NoAnswer as e:
        raise LookupError(f"{nom} existe mais n'a pas d'enregistrement TXT") from e
    except dns.exception.Timeout as e:
        raise LookupError("le DNS n'a pas répondu à temps") from e
    except dns.exception.DNSException as e:
        raise LookupError(f"requête DNS en échec ({type(e).__name__})") from e
    valeurs = []
    for enr in rep:
        valeurs.append(b"".join(enr.strings).decode("utf-8", "replace"))
    return valeurs


async def verifier_dns(nom: str, jeton: str) -> dict:
    """{ok, raison, trouve} : le TXT _kantama.<nom> contient-il exactement « kantama-verification=<jeton> » ?"""
    attendu = f"{VALEUR_TXT}{jeton}"
    try:
        valeurs = await lire_txt(f"{PREFIXE_TXT}.{nom}")
    except LookupError as e:
        return {"ok": False, "raison": str(e), "trouve": []}
    if attendu in valeurs:
        return {"ok": True, "raison": None, "trouve": [v[:120] for v in valeurs[:5]]}
    return {"ok": False, "raison": "enregistrement TXT trouvé, mais sans la valeur attendue", "trouve": [v[:120] for v in valeurs[:5]]}


# ── Hôtes acceptés ─────────────────────────────────────────────────────────
_cache: dict[str, tuple[float, RP | None]] = {}
CACHE_S = 15.0


def oublier() -> None:
    """À appeler après toute activation ou retrait : l'hôte est relu en base à la requête suivante."""
    _cache.clear()


async def _chercher(nom: str) -> RP | None:
    from .db import fabrique
    from .modeles import Domaine, Espace

    async with fabrique()() as s:
        d = (
            await s.execute(
                select(Domaine)
                .join(Espace, Espace.id == Domaine.espace_id)
                .where(Domaine.nom == nom, Domaine.verifie_le.is_not(None), Domaine.actif_le.is_not(None), Espace.supprime_le.is_(None))
            )
        ).scalar_one_or_none()
        return rp_du_domaine(d.nom, d.espace_id) if d else None


async def resoudre(hote: str) -> RP | None:
    """RP d'un hôte demandé : principal, domaine activé d'un espace, ou None (inconnu : 421)."""
    nom = hote_de(hote)
    if not nom:
        return None
    if nom in hotes_principaux():
        return principal()
    if (ancien := anciens().get(nom)) is not None:
        return ancien
    t = time.monotonic()
    vu = _cache.get(nom)
    if vu and t - vu[0] < CACHE_S:
        return vu[1]
    rp = await _chercher(nom)
    if len(_cache) > 1000:
        _cache.clear()
    _cache[nom] = (t, rp)
    return rp


class Hotes:
    """Middleware ASGI : pose le RP de la requête d'après `X-Kantama-Hote` (posé par le relais de la console,
    qui remplace toute valeur envoyée par le navigateur). Inconnu → 421, avant toute route."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        await _assurer_synchronise()  # changement de domaine principal : rattachements faits avant toute requête
        brut = next((v for k, v in scope.get("headers") or [] if k == b"x-kantama-hote"), None)
        if brut is None:
            jeton = _courant.set(None)
            try:
                return await self.app(scope, receive, send)
            finally:
                _courant.reset(jeton)
        rp = await resoudre(brut.decode("latin-1"))
        if rp is None:
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 4421})
                return
            corps = json.dumps(
                {"detail": {"code": "hote_inconnu", "message": "Adresse inconnue : ce domaine n'est relié à aucun espace Kantama, ou n'est pas encore activé."}},
                ensure_ascii=False,
            ).encode()
            await send(
                {"type": "http.response.start", "status": 421, "headers": [(b"content-type", b"application/json; charset=utf-8"), (b"cache-control", b"no-store")]}
            )
            await send({"type": "http.response.body", "body": corps})
            return
        jeton = _courant.set(rp)
        try:
            await self.app(scope, receive, send)
        finally:
            _courant.reset(jeton)


# ── Passkeys et sessions selon le domaine ──────────────────────────────────
def exiger_passkey_ici(rp_id_passkey: str | None, espace_id: str) -> None:
    """Une passkey ne sert que sur SON domaine : créée sur le principal, elle ne sert pas sur un domaine
    personnalisé (et inversement) ; sur un domaine personnalisé, seuls les comptes de son espace entrent."""
    rp = courant()
    if (rp_id_passkey or None) != rp.domaine:
        ou = rp_id_passkey or "la console principale"
        raise HTTPException(403, {"code": "passkey_autre_domaine", "message": f"Cette passkey a été créée pour {ou} : utilisez-la là-bas, ou ajoutez cet appareil ici."})
    if rp.espace_id is not None and rp.espace_id != espace_id:
        raise HTTPException(403, {"code": "passkey_autre_domaine", "message": "Ce domaine appartient à un autre espace."})


def exiger_principal(geste: str) -> None:
    if domaine_courant() is not None:
        raise HTTPException(403, {"code": "domaine_principal_requis", "message": f"{geste} se fait depuis la console principale de Kantama."})


async def domaine_de(s: AsyncSession, espace_id: str):
    from .modeles import Domaine

    return (await s.execute(select(Domaine).where(Domaine.espace_id == espace_id))).scalar_one_or_none()


# ── Ce que les agents savent (inventaire, informatif) ──────────────────────
def agent_sait(a) -> bool:
    """L'agent déclare core.rp.add (version du lot E) : il peut accepter un domaine par ordre signé."""
    m = ((a.inventaire or {}).get("manifest") or {}) if a else {}
    return "core.rp.add" in (m.get("actions") or [])


def agent_connait(a, rp_id: str) -> bool:
    """D'après son inventaire (non signé, informatif) : l'agent a déjà accepté ce domaine (core.rp.add exécuté).
    Le central s'en sert pour ne pas transmettre une signature que l'agent refuserait ; la garantie reste chez
    l'agent, qui revérifie tout."""
    t = ((a.inventaire or {}).get("trust") or {}) if a else {}
    return any(isinstance(x, dict) and x.get("rp_id") == rp_id for x in (t.get("relying_parties") or []))
