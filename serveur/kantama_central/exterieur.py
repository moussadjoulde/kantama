"""Sondes extérieures (docs/protocole-central-agent.md §67, décisions D402 à D405).

Les sondes de l'agent partent du serveur : si le serveur, son tunnel, son DNS ou son proxy tombe, elles ne disent rien de ce
que voient les visiteurs. Le CENTRAL, lui, interroge les adresses publiques du projet depuis Internet :
  - adresses déclarées dans la console (propriétaire, ou membre qui signe partout), 10 par projet ;
  - garde-fou : http(s) sur 80, 443, 8080 ou 8443, nom résolu vers des adresses PUBLIQUES seulement (vérifié à chaque mesure),
    aucune redirection suivie, rien d'autre de gardé que le code, la latence, le type d'erreur et l'échéance du certificat ;
    le corps n'est lu (256 Kio au plus) que pour chercher le mot-clé attendu, jamais gardé ;
  - règle d'alerte « sonde_externe » : panne après 2 échecs de suite, avec l'état de l'agent du projet (muet : le serveur
    est sans doute coupé ; connecté : il tourne mais n'est pas joignable d'Internet) ; certificat vu de l'extérieur :
    alerte à cert_alerte_j jours, panne à cert_panne_j.
Exception assumée au principe « le central ne résout rien lui-même » : c'est précisément le regard de l'extérieur.
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import re
import socket
import ssl
import time
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, surveillance, webhooks
from .auth import Courant, courant
from .config import reglages
from .crypto import identifiant, maintenant
from .db import fabrique, session
from .equipe import exiger_gestionnaire
from .modeles import Agent, Certificat, Projet, SondeExterne

log = logging.getLogger("kantama.exterieur")
r = APIRouter(prefix="/v1", tags=["sondes extérieures"])

REGLE = "sonde_externe"
PAR_PROJET_MAX = 10
PORTS = (80, 443, 8080, 8443)
ECHECS_PANNE = 2
CORPS_MAX = 256 * 1024
RECENTES_MAX = 60
DELAI_S = 10.0
SIMULTANEES = 8
_ATTENDU = re.compile(r"^[1-5][0-9]{2}(?:-[1-5][0-9]{2})?(?:,[1-5][0-9]{2}(?:-[1-5][0-9]{2})?){0,7}$")


class AdresseRefusee(ValueError):
    pass


# ── Garde-fou ────────────────────────────────────────────────────────────────
def adresse_propre(url: str) -> str:
    """Forme de l'adresse (sans réseau) : schéma, port, pas d'identifiants, longueur."""
    url = (url or "").strip()
    try:
        u = urlsplit(url)
        port = u.port
    except ValueError as e:
        raise AdresseRefusee("adresse illisible") from e
    if u.scheme not in ("https", "http"):
        raise AdresseRefusee("l'adresse doit commencer par https:// (ou http://)")
    if not u.hostname or u.username or u.password or len(url) > 500 or "\\" in url:
        raise AdresseRefusee("adresse invalide (pas d'identifiants dans l'adresse, 500 caractères au plus)")
    if (port or (443 if u.scheme == "https" else 80)) not in PORTS:
        raise AdresseRefusee("port refusé : 80, 443, 8080 ou 8443 seulement")
    return url


async def verifier_adresse(url: str) -> str:
    """Forme, puis résolution : toutes les adresses du nom doivent être publiques (à chaque mesure : un nom change de cible)."""
    url = adresse_propre(url)
    if reglages().sondes_ext_reseau_local:
        return url
    u = urlsplit(url)
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(u.hostname, u.port or 443, type=socket.SOCK_STREAM)
    except OSError as e:
        raise AdresseRefusee("nom de domaine introuvable") from e
    if not infos or any(webhooks._ip_refusee(i[4][0]) or not ipaddress.ip_address(i[4][0]).is_global for i in infos):
        raise AdresseRefusee("adresse privée ou locale refusée : la sonde vise une adresse publique, joignable d'Internet")
    return url


def codes_attendus(attendu: str) -> list[tuple[int, int]]:
    plages = []
    for morceau in attendu.split(","):
        a, _, b = morceau.partition("-")
        plages.append((int(a), int(b or a)))
    return plages


def _erreur(e: Exception) -> str:
    if isinstance(e, AdresseRefusee):
        return str(e)[:200]
    if isinstance(e, httpx.TimeoutException):
        return f"pas de réponse en {int(DELAI_S)} s"
    if isinstance(e, httpx.ConnectError):
        cause = str(e).lower()
        if "certificate" in cause or "ssl" in cause or "tls" in cause:
            return "certificat refusé (invalide, expiré ou pour un autre nom)"
        if "name or service" in cause or "getaddrinfo" in cause or "nodename" in cause:
            return "nom de domaine introuvable"
        return "connexion refusée ou impossible"
    if isinstance(e, httpx.HTTPError):
        return "échange HTTP interrompu"
    return "erreur inattendue"


def _echeance_cert(rep: httpx.Response) -> int | None:
    flux = rep.extensions.get("network_stream")
    obj = flux.get_extra_info("ssl_object") if flux is not None else None
    if not isinstance(obj, ssl.SSLObject):
        return None
    try:
        apres = (obj.getpeercert() or {}).get("notAfter")
        return int(ssl.cert_time_to_seconds(apres)) if apres else None
    except (ValueError, TypeError):
        return None


async def sonder(url: str, attendu: str, mot_cle: str | None, client: httpx.AsyncClient) -> dict:
    """Une mesure : {ok, code, latence_ms, erreur, cert_expire_le}. Jamais le contenu de la réponse."""
    debut = time.monotonic()
    res: dict = {"ok": False, "code": None, "latence_ms": None, "erreur": None, "cert_expire_le": None}
    try:
        await verifier_adresse(url)
        async with client.stream("GET", url) as rep:
            res["code"] = rep.status_code
            res["latence_ms"] = int((time.monotonic() - debut) * 1000)
            res["cert_expire_le"] = _echeance_cert(rep)
            trouve = True
            if mot_cle:
                lu, trouve = b"", False
                async for morceau in rep.aiter_bytes():
                    lu += morceau
                    if mot_cle.encode() in lu or len(lu) >= CORPS_MAX:
                        trouve = mot_cle.encode() in lu
                        break
        bon_code = any(a <= res["code"] <= b for a, b in codes_attendus(attendu))
        res["ok"] = bon_code and trouve
        if not bon_code:
            res["erreur"] = f"réponse {res['code']} (attendu {attendu})"
        elif not trouve:
            res["erreur"] = f"« {mot_cle[:40]} » absent des {CORPS_MAX // 1024} premiers Kio"
    except Exception as e:  # une sonde ne doit jamais casser la passe
        res["erreur"] = _erreur(e)
        if res["latence_ms"] is None and not isinstance(e, AdresseRefusee):
            res["latence_ms"] = int((time.monotonic() - debut) * 1000)
    return res


def client_http() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        timeout=DELAI_S,
        follow_redirects=False,
        headers={"User-Agent": "Kantama-SondeExterieure/1 (+https://kantama.app)", "Accept": "*/*"},
        limits=httpx.Limits(max_connections=SIMULTANEES, max_keepalive_connections=0),
    )


# ── Mesure et alertes ────────────────────────────────────────────────────────
def _hote(url: str) -> str:
    return urlsplit(url).hostname or url


async def _etat_agent(s: AsyncSession, x: SondeExterne) -> str:
    p = (await s.execute(select(Projet).where(Projet.espace_id == x.espace_id, Projet.nom == x.projet))).scalar_one_or_none()
    a = await s.get(Agent, p.agent_id) if p is not None and p.agent_id else None
    if a is None or a.statut != "approved":
        return "aucun agent sur ce projet"
    muet = maintenant() - (a.dernier_signe or 0) > reglages().muet_s
    return "muet" if muet else "connecte"


async def enregistrer(s: AsyncSession, effets: surveillance.Effets, x: SondeExterne, m: dict) -> None:
    t = maintenant()
    if bool(m["ok"]) != bool(x.ok) or x.ok is None:
        x.depuis = t
    x.ok, x.code, x.latence_ms, x.erreur, x.derniere = m["ok"], m["code"], m["latence_ms"], (m["erreur"] or None), t
    x.echecs = 0 if m["ok"] else x.echecs + 1
    if m["cert_expire_le"]:
        x.cert_expire_le = m["cert_expire_le"]
    x.recentes = [*(x.recentes or []), [t, bool(m["ok"]), m["latence_ms"]]][-RECENTES_MAX:]
    hote = _hote(x.url)
    titre_projet = x.projet
    if x.echecs >= ECHECS_PANNE:
        agent = await _etat_agent(s, x)
        contexte = {
            "muet": "l'agent du projet est muet aussi : le serveur ou son réseau est sans doute coupé",
            "connecte": "l'agent est connecté : le serveur tourne, mais n'est pas joignable d'Internet (tunnel, DNS, proxy, pare-feu)",
        }.get(agent, agent)
        await surveillance.ouvrir(
            s,
            effets,
            x.espace_id,
            f"sonde_ext:{x.id}",
            REGLE,
            x.projet,
            f"Injoignable depuis Internet · {titre_projet} · {x.nom or hote}",
            f"{x.erreur} — {x.echecs} échecs de suite depuis l'extérieur ; {contexte}.",
            "panne",
            {"sonde_externe": x.id, "url": x.url, "agent": agent, "lien": f"/projets/{x.projet}/exterieur"},
        )
    elif m["ok"]:
        await surveillance.resoudre(s, effets, x.espace_id, f"sonde_ext:{x.id}", "retour")
    # Certificat vu de l'extérieur.
    if x.cert_expire_le and urlsplit(x.url).scheme == "https":
        jours = (x.cert_expire_le - t) / 86400
        cle = f"sonde_ext_cert:{x.id}"
        if jours <= reglages().cert_alerte_j:
            await surveillance.ouvrir(
                s,
                effets,
                x.espace_id,
                cle,
                REGLE,
                x.projet,
                f"Certificat vu d'Internet · {titre_projet} · {hote}",
                f"le certificat servi à l'extérieur expire {'dans ' + str(max(0, int(jours))) + ' j' if jours > 0 else 'maintenant (expiré)'}.",
                "panne" if jours <= reglages().cert_panne_j else "alerte",
                {"sonde_externe": x.id, "url": x.url, "lien": f"/projets/{x.projet}/exterieur"},
            )
        else:
            await surveillance.resoudre(s, effets, x.espace_id, cle, "renouvele")


async def passe() -> int:
    """Mesure les sondes dues (intervalle écoulé), au plus SIMULTANEES à la fois. Renvoie le nombre mesuré."""
    t = maintenant()
    async with fabrique()() as s:
        dues = [x.id for x in (await s.execute(select(SondeExterne).where(SondeExterne.active.is_(True)))).scalars().all() if t - (x.derniere or 0) >= x.intervalle]
    if not dues:
        return 0
    verrou = asyncio.Semaphore(SIMULTANEES)
    async with client_http() as client:

        async def une(ident: str) -> None:
            async with verrou:
                async with fabrique()() as s:
                    x = await s.get(SondeExterne, ident)
                    if x is None or not x.active:
                        return
                    url, attendu, mot = x.url, x.attendu, x.mot_cle
                m = await sonder(url, attendu, mot, client)
                effets: surveillance.Effets = []
                async with fabrique()() as s:
                    x = await s.get(SondeExterne, ident, with_for_update=True)
                    if x is None:
                        return
                    await enregistrer(s, effets, x, m)
                    await s.commit()
                webhooks.notifier(effets)

        await asyncio.gather(*(une(i) for i in dues))
    return len(dues)


async def boucle() -> None:
    """Tâche de fond à part : une adresse lente ne retarde jamais les autres règles du central."""
    while True:
        try:
            await passe()
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("sondes extérieures : passe en échec")
        await asyncio.sleep(reglages().sondes_ext_s)


# ── Console ──────────────────────────────────────────────────────────────────
class Saisie(BaseModel):
    url: str = Field(min_length=8, max_length=500)
    nom: str = Field(default="", max_length=60)
    attendu: str = Field(default="200-399", max_length=64)
    mot_cle: str | None = Field(default=None, max_length=100)
    intervalle: int = Field(default=60, ge=60, le=3600)
    active: bool = True


def vue(x: SondeExterne) -> dict:
    return {
        "id": x.id,
        "url": x.url,
        "hote": _hote(x.url),
        "nom": x.nom,
        "attendu": x.attendu,
        "mot_cle": x.mot_cle,
        "intervalle": x.intervalle,
        "active": x.active,
        "ok": x.ok,
        "code": x.code,
        "latence_ms": x.latence_ms,
        "erreur": x.erreur,
        "echecs": x.echecs,
        "depuis": x.depuis,
        "derniere": x.derniere,
        "cert_expire_le": x.cert_expire_le,
        "recentes": x.recentes or [],
        "cree_le": x.cree_le,
    }


async def _projet(s: AsyncSession, c: Courant, nom: str) -> Projet:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p


async def _saisie_propre(x: Saisie) -> Saisie:
    try:
        x.url = adresse_propre(x.url)
        await verifier_adresse(x.url)
    except AdresseRefusee as e:
        raise HTTPException(422, {"code": "adresse_refusee", "message": str(e)}) from e
    x.attendu = x.attendu.replace(" ", "")
    if not _ATTENDU.match(x.attendu) or any(a > b for a, b in codes_attendus(x.attendu)):
        raise HTTPException(422, {"code": "attendu_invalide", "message": "Codes attendus : par exemple 200, 200-399 ou 200,301-302."})
    x.mot_cle = (x.mot_cle or "").strip() or None
    x.nom = x.nom.strip()
    return x


@r.get("/projets/{nom}/exterieur")
async def lister(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p = await _projet(s, c, nom)
    q = select(SondeExterne).where(SondeExterne.espace_id == c.espace_id, SondeExterne.projet == p.nom).order_by(SondeExterne.cree_le)
    lignes = (await s.execute(q)).scalars().all()
    # Suggestions : les domaines dont l'agent relève déjà le certificat, pas encore sondés de l'extérieur.
    hotes = {_hote(x.url) for x in lignes}
    certs = (await s.execute(select(Certificat).where(Certificat.espace_id == c.espace_id, Certificat.projet == p.nom))).scalars().all()
    suggestions = sorted({f"https://{ce.hote}/" for ce in certs if ce.hote not in hotes and "." in ce.hote})[:10]
    return {"projet": p.nom, "sondes": [vue(x) for x in lignes], "max": PAR_PROJET_MAX, "suggestions": suggestions, "agent": await _agent_resume(s, p)}


async def _agent_resume(s: AsyncSession, p: Projet) -> dict | None:
    a = await s.get(Agent, p.agent_id) if p.agent_id else None
    if a is None:
        return None
    return {"hote": a.hote, "connecte": maintenant() - (a.dernier_signe or 0) <= reglages().muet_s, "dernier_signe": a.dernier_signe}


@r.post("/projets/{nom}/exterieur", status_code=201)
async def creer(nom: str, x: Saisie, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await exiger_gestionnaire(s, c.utilisateur)
    p = await _projet(s, c, nom)
    n = len((await s.execute(select(SondeExterne.id).where(SondeExterne.espace_id == c.espace_id, SondeExterne.projet == p.nom))).all())
    if n >= PAR_PROJET_MAX:
        raise HTTPException(409, {"code": "trop_de_sondes", "message": f"{PAR_PROJET_MAX} sondes extérieures au plus par projet."})
    x = await _saisie_propre(x)
    t = maintenant()
    sx = SondeExterne(
        id=identifiant("sxt"),
        espace_id=c.espace_id,
        projet=p.nom,
        url=x.url,
        nom=x.nom,
        attendu=x.attendu,
        mot_cle=x.mot_cle,
        intervalle=x.intervalle,
        active=x.active,
        echecs=0,
        depuis=t,
        derniere=0,
        recentes=[],
        cree_le=t,
        cree_par=c.utilisateur.id,
    )
    s.add(sx)
    await journal.inscrire(s, c.espace_id, "sonde_externe.ajoutee", {"projet": p.nom, "sonde": sx.id, "url": x.url, "par": c.utilisateur.id})
    await s.commit()
    return vue(sx)


async def _sonde(s: AsyncSession, c: Courant, p: Projet, ident: str) -> SondeExterne:
    x = await s.get(SondeExterne, ident)
    if x is None or x.espace_id != c.espace_id or x.projet != p.nom:
        raise HTTPException(404, "Sonde inconnue.")
    return x


@r.put("/projets/{nom}/exterieur/{ident}")
async def modifier(nom: str, ident: str, x: Saisie, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await exiger_gestionnaire(s, c.utilisateur)
    p = await _projet(s, c, nom)
    sx = await _sonde(s, c, p, ident)
    x = await _saisie_propre(x)
    if x.url != sx.url:
        sx.ok, sx.code, sx.latence_ms, sx.erreur, sx.echecs, sx.recentes, sx.cert_expire_le, sx.derniere = None, None, None, None, 0, [], None, 0
    sx.url, sx.nom, sx.attendu, sx.mot_cle, sx.intervalle, sx.active = x.url, x.nom, x.attendu, x.mot_cle, x.intervalle, x.active
    effets: surveillance.Effets = []
    if not sx.active:
        await _resoudre_tout(s, effets, sx, "manuelle")
    await journal.inscrire(s, c.espace_id, "sonde_externe.modifiee", {"projet": p.nom, "sonde": sx.id, "url": sx.url, "active": sx.active, "par": c.utilisateur.id})
    await s.commit()
    webhooks.notifier(effets)
    return vue(sx)


async def _resoudre_tout(s: AsyncSession, effets: surveillance.Effets, x: SondeExterne, cause: str) -> None:
    for cle in (f"sonde_ext:{x.id}", f"sonde_ext_cert:{x.id}"):
        await surveillance.resoudre(s, effets, x.espace_id, cle, cause)


@r.delete("/projets/{nom}/exterieur/{ident}", status_code=204)
async def retirer(nom: str, ident: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await exiger_gestionnaire(s, c.utilisateur)
    p = await _projet(s, c, nom)
    sx = await _sonde(s, c, p, ident)
    effets: surveillance.Effets = []
    await _resoudre_tout(s, effets, sx, "retiree")
    await journal.inscrire(s, c.espace_id, "sonde_externe.retiree", {"projet": p.nom, "sonde": sx.id, "url": sx.url, "par": c.utilisateur.id})
    await s.delete(sx)
    await s.commit()
    webhooks.notifier(effets)


@r.post("/projets/{nom}/exterieur/{ident}/essai")
async def essayer(nom: str, ident: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Mesurer maintenant » : une mesure tout de suite, enregistrée comme les autres (règles comprises)."""
    p = await _projet(s, c, nom)
    sx = await _sonde(s, c, p, ident)
    async with client_http() as client:
        m = await sonder(sx.url, sx.attendu, sx.mot_cle, client)
    effets: surveillance.Effets = []
    await enregistrer(s, effets, sx, m)
    await s.commit()
    webhooks.notifier(effets)
    return vue(sx)
