"""Lot N4 : notifications sortantes (docs/protocole-central-agent.md §56, décisions D334 à D341).

Les alertes de l'espace partent aussi vers les outils où l'équipe parle déjà : Telegram, Slack, Discord, ou un webhook
générique signé (en plus du webhook de l'espace, lot 5). C'est le CENTRAL qui envoie (l'agent n'a rien à voir avec les
alertes) ; il garde donc l'adresse de chaque canal, **chiffrée** (AES-256-GCM, clé `KANTAMA_CANAUX_CLE`, jamais en base)
et ne la rend jamais à la console après la saisie (seulement une forme masquée).

Ce qui part : un texte FIXE, sans contenu sensible — gravité, état, titre de l'alerte (écrit par le central), projet et
lien vers la console. Jamais le détail d'une alerte (message d'erreur d'une sonde…), un journal, une valeur de variable ni
un paramètre d'ordre. Aucun ordre ne part d'un canal : pas de bouton « signer » dans Slack.

Débit : 10 messages par minute et par canal ; au-delà, les alertes sont comptées et le message suivant le dit.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import os
import re
import time
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import cycle, equipe, formules, journal, webhooks
from .auth import Courant, courant
from .config import reglages, url_console
from .crypto import identifiant, maintenant
from .db import fabrique, session
from .modeles import Canal, Espace, Projet

r = APIRouter(prefix="/v1", tags=["canaux"])

TYPES = ("telegram", "slack", "discord", "webhook")
GRAVITES = ("alerte", "panne")
EVENEMENTS = ("alerte.ouverte", "alerte.aggravee", "alerte.reveillee", "alerte.resolue", "deploiement.pret")
DEBIT_MIN = 10
_AAD = b"kantama/canal/v1"
_taches: set[asyncio.Task] = set()
_fenetres: dict[str, list[float]] = {}  # canal → instants des derniers envois (fenêtre glissante d'une minute)
_retenues: dict[str, int] = {}  # canal → alertes non envoyées pendant la limite

RE_JETON_TELEGRAM = re.compile(r"^[0-9]{5,15}:[A-Za-z0-9_-]{30,64}$")
RE_CHAT_TELEGRAM = re.compile(r"^(-?[0-9]{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$")
HOTES = {"slack": ("hooks.slack.com",), "discord": ("discord.com", "discordapp.com")}
CHEMINS = {"slack": "/services/", "discord": "/api/webhooks/"}


class CanalRefuse(ValueError):
    pass


# ── Chiffrement au repos ────────────────────────────────────────────────────
def _cle() -> bytes:
    brut = reglages().canaux_cle.strip()
    if not brut:
        raise HTTPException(503, "Le chiffrement des canaux n'est pas configuré sur ce serveur (KANTAMA_CANAUX_CLE).")
    try:
        cle = base64.urlsafe_b64decode(brut + "=" * (-len(brut) % 4))
    except ValueError as e:
        raise HTTPException(503, "KANTAMA_CANAUX_CLE illisible (32 octets en base64url attendus).") from e
    if len(cle) != 32:
        raise HTTPException(503, "KANTAMA_CANAUX_CLE doit faire 32 octets.")
    return cle


def chiffrer(cible: dict, canal_id: str) -> bytes:
    nonce = os.urandom(12)
    return nonce + AESGCM(_cle()).encrypt(nonce, json.dumps(cible).encode(), _AAD + b"\x00" + canal_id.encode())


def dechiffrer(boite: bytes, canal_id: str) -> dict:
    return json.loads(AESGCM(_cle()).decrypt(boite[:12], boite[12:], _AAD + b"\x00" + canal_id.encode()))


# ── Cibles ──────────────────────────────────────────────────────────────────
def _url_essais(type_: str) -> str | None:
    """Essais seulement : base locale remplaçant l'adresse fixe du service (jamais en production)."""
    return (reglages().canaux_essais or {}).get(type_)


def raison_refus(statut: int, texte: str, secrets_: list | None = None) -> str:
    """« réponse 400 : chat not found » : la raison donnée par le service (Telegram et Discord en JSON — description,
    message —, Slack en texte), courte et nettoyée. Ce qui a servi à joindre le service (jeton, discussion, adresse) n'y
    figure jamais, même si le service le recopie."""
    raison = ""
    try:
        d = json.loads(texte or "")
        if isinstance(d, dict):
            raison = str(d.get("description") or d.get("message") or d.get("error") or "")
    except ValueError:
        if len(texte or "") <= 200 and "<" not in (texte or ""):  # Slack : « invalid_token », « channel_not_found »… ; jamais une page HTML
            raison = texte or ""
    for s in secrets_ or []:
        if s:
            raison = raison.replace(str(s), "…")
    raison = "".join(ch if ch.isprintable() else " " for ch in raison).strip()[:160]
    return f"réponse {statut} : {raison}" if raison else f"réponse {statut}"


async def valider_cible(type_: str, saisie: dict) -> tuple[dict, str]:
    """(cible à chiffrer, forme masquée pour la console) ; CanalRefuse sinon."""
    if type_ == "telegram":
        jeton, chat = str(saisie.get("jeton") or "").strip(), str(saisie.get("chat") or "").strip()
        if not RE_JETON_TELEGRAM.match(jeton):
            raise CanalRefuse("jeton du bot Telegram attendu (« 123456789:AA… », donné par @BotFather)")
        if not RE_CHAT_TELEGRAM.match(chat):
            raise CanalRefuse("identifiant de la discussion attendu (nombre, négatif pour un groupe, ou @canal)")
        return {"jeton": jeton, "chat": chat}, f"bot …{jeton[-4:]} · discussion {chat}"
    url = str(saisie.get("url") or "").strip()
    if type_ in HOTES:
        u = urlsplit(url)
        essais = _url_essais(type_)
        if essais and url.startswith(essais):
            return {"url": url}, f"{u.hostname}/…{url[-4:]}"
        if u.scheme != "https" or u.hostname not in HOTES[type_] or not u.path.startswith(CHEMINS[type_]) or u.username or len(url) > 300:
            raise CanalRefuse(f"adresse de webhook {type_.capitalize()} attendue (https://{HOTES[type_][0]}{CHEMINS[type_]}…)")
        return {"url": url}, f"{u.hostname}{CHEMINS[type_]}…{url[-4:]}"
    if type_ == "webhook":
        try:
            url = await webhooks.verifier_adresse(url)
        except webhooks.AdresseRefusee as e:
            raise CanalRefuse(str(e)) from e
        u = urlsplit(url)
        return {"url": url, "secret": webhooks.nouveau_secret()}, f"{u.scheme}://{u.hostname}/…"
    raise CanalRefuse("type de canal inconnu")


# ── Texte fixe ──────────────────────────────────────────────────────────────
ETATS = {"alerte.ouverte": "ouverte", "alerte.aggravee": "aggravée", "alerte.reveillee": "réveillée", "alerte.resolue": "résolue", "canal.essai": "essai"}


def texte(evenement: str, alerte: dict | None, retenues: int = 0) -> str:
    """Le message : gravité, état, titre (écrit par le central), lien. Jamais le détail ni les données de l'alerte."""
    if evenement == "canal.essai":
        corps = "[essai] Kantama : ce canal recevra les alertes choisies. Aucune action ne se signe ici."
    elif evenement == "deploiement.pret":
        # Déploiement préparé à partir de Git : un commit attend sa signature. Rien ne se signe ici.
        a = alerte or {}
        projet = str(a.get("projet") or "")[:64]
        corps = f"[à signer] {str(a.get('titre') or '')[:200]}\n{url_console()}/projets/{projet}/procedures"
    else:
        a = alerte or {}
        gravite = "panne" if a.get("gravite") == "panne" else "alerte"
        titre = str(a.get("titre") or "")[:200]
        corps = f"[{gravite} · {ETATS.get(evenement, evenement)}] {titre}\n{url_console()}/alertes"
    if retenues:
        corps += f"\n(+{retenues} alerte{'s' if retenues > 1 else ''} non envoyée{'s' if retenues > 1 else ''} : débit limité à {DEBIT_MIN} par minute)"
    return corps


def concerne(c: Canal, evenement: str, alerte: dict | None) -> bool:
    if not c.actif or evenement not in EVENEMENTS or not alerte:
        return False
    if c.gravite_min == "panne" and alerte.get("gravite") != "panne" and evenement != "deploiement.pret":
        return False
    if evenement == "alerte.resolue" and not c.resolues:
        return False
    return not c.projets or alerte.get("projet") in c.projets


def admettre(canal_id: str, t: float | None = None) -> bool:
    """Fenêtre glissante d'une minute : 10 envois au plus ; au-delà, l'alerte est comptée (retenue)."""
    t = time.monotonic() if t is None else t
    f = [x for x in _fenetres.get(canal_id, []) if t - x < 60]
    if len(f) >= DEBIT_MIN:
        _fenetres[canal_id] = f
        _retenues[canal_id] = _retenues.get(canal_id, 0) + 1
        return False
    f.append(t)
    _fenetres[canal_id] = f
    return True


# ── Envoi ───────────────────────────────────────────────────────────────────
async def _poster(type_: str, cible: dict, evenement: str, alerte: dict | None, message: str) -> tuple[bool, str | None]:
    base_essais = _url_essais(type_)
    async with httpx.AsyncClient(timeout=reglages().webhook_delai_s, follow_redirects=False) as client:
        try:
            if type_ == "telegram":
                base = base_essais or "https://api.telegram.org"
                rep = await client.post(f"{base}/bot{cible['jeton']}/sendMessage", json={"chat_id": cible["chat"], "text": message, "disable_web_page_preview": True})
            elif type_ == "slack":
                rep = await client.post(cible["url"], json={"text": message})
            elif type_ == "discord":
                rep = await client.post(cible["url"], json={"content": message[:2000], "allowed_mentions": {"parse": []}})
            else:
                try:
                    await webhooks.verifier_adresse(cible["url"])
                except webhooks.AdresseRefusee as e:
                    return False, str(e)
                corps = json.dumps(
                    {
                        "id": identifiant("cnl"),
                        "type": evenement,
                        "at": maintenant(),
                        "texte": message,
                        "alerte": {k: (alerte or {}).get(k) for k in ("id", "projet", "regle", "titre", "gravite", "etat")} if alerte else None,
                    },
                    ensure_ascii=False,
                    separators=(",", ":"),
                ).encode()
                rep = await client.post(
                    cible["url"],
                    content=corps,
                    headers={
                        "Content-Type": "application/json",
                        "User-Agent": "Kantama-Canal/1",
                        "Kantama-Evenement": evenement,
                        "Kantama-Signature": webhooks.signer(cible["secret"], int(time.time()), corps),
                    },
                )
        except httpx.TimeoutException:
            return False, "délai dépassé"
        except httpx.HTTPError:
            return False, "connexion impossible"
    if 200 <= rep.status_code < 300:
        return True, None
    return False, raison_refus(rep.status_code, rep.text, secrets_=[cible.get("jeton"), cible.get("chat"), cible.get("url")])


async def envoyer(canal_id: str, evenement: str, alerte: dict | None, debit: bool = True) -> dict:
    async with fabrique()() as s:
        c = await s.get(Canal, canal_id)
        if c is None:
            return {"ok": False, "erreur": "canal inconnu"}
        if debit and not admettre(c.id):
            return {"ok": False, "erreur": "débit limité", "retenue": True}
        retenues = _retenues.pop(c.id, 0)
        try:
            cible = dechiffrer(c.cible, c.id)
        except Exception:  # clé changée ou boîte abîmée : le canal le dit, rien ne part
            ok, err = False, "adresse du canal illisible (clé de chiffrement changée ?)"
        else:
            ok, err = await _poster(c.type, cible, evenement, alerte, texte(evenement, alerte, retenues))
        c.dernier_envoi, c.dernier_ok, c.derniere_erreur = maintenant(), ok, err
        await s.commit()
    return {"ok": ok, "erreur": err}


async def _distribuer(espace_id: str, evenement: str, alerte: dict) -> None:
    async with fabrique()() as s:
        canaux = (await s.execute(select(Canal).where(Canal.espace_id == espace_id, Canal.actif.is_(True)))).scalars().all()
        ids = [c.id for c in canaux if concerne(c, evenement, alerte)]
    for i in ids:
        with contextlib.suppress(Exception):
            await envoyer(i, evenement, alerte)


def plus_tard(espace_id: str, evenement: str, alerte: dict | None) -> None:
    """Appelé par webhooks.notifier après la validation en base : rien ne part pour un événement qui n'est pas une alerte."""
    if evenement not in EVENEMENTS or not alerte:
        return
    t = asyncio.get_running_loop().create_task(_distribuer(espace_id, evenement, alerte))
    _taches.add(t)
    t.add_done_callback(_taches.discard)


async def attendre_tout() -> None:
    with contextlib.suppress(Exception):
        await asyncio.gather(*list(_taches), return_exceptions=True)


# ── Routes ──────────────────────────────────────────────────────────────────
def vue_canal(c: Canal) -> dict:
    return {
        "id": c.id,
        "type": c.type,
        "libelle": c.libelle,
        "cible": c.cible_masquee,
        "projets": c.projets or [],
        "gravite_min": c.gravite_min,
        "resolues": c.resolues,
        "actif": c.actif,
        "cree_le": c.cree_le,
        "dernier_envoi": c.dernier_envoi,
        "dernier_ok": c.dernier_ok,
        "derniere_erreur": c.derniere_erreur,
    }


async def _vue(s: AsyncSession, c: Courant) -> dict:
    e = await s.get(Espace, c.espace_id)
    canaux = (await s.execute(select(Canal).where(Canal.espace_id == c.espace_id).order_by(Canal.cree_le))).scalars().all()
    d = formules.droits(e)
    return {
        "canaux": [vue_canal(x) for x in canaux],
        "limite": d.canaux_notification,
        "formule": d.libelle,
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
        "chiffrement": bool(reglages().canaux_cle.strip()),
        "debit_min": DEBIT_MIN,
    }


@r.get("/canaux")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await _vue(s, c)


class Saisie(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: str = Field(pattern="^(telegram|slack|discord|webhook)$")
    libelle: str = Field(min_length=1, max_length=80)
    jeton: str | None = Field(default=None, max_length=100)
    chat: str | None = Field(default=None, max_length=40)
    url: str | None = Field(default=None, max_length=500)
    projets: list[str] = Field(default_factory=list, max_length=50)
    gravite_min: str = Field(default="panne", pattern="^(alerte|panne)$")
    resolues: bool = True


class Modification(BaseModel):
    model_config = ConfigDict(extra="forbid")
    libelle: str | None = Field(default=None, min_length=1, max_length=80)
    projets: list[str] | None = Field(default=None, max_length=50)
    gravite_min: str | None = Field(default=None, pattern="^(alerte|panne)$")
    resolues: bool | None = None
    actif: bool | None = None


async def _ecriture(s: AsyncSession, c: Courant) -> Espace:
    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    return e


async def _projets_valides(s: AsyncSession, espace_id: str, projets: list[str]) -> list[str]:
    connus = set((await s.execute(select(Projet.nom).where(Projet.espace_id == espace_id))).scalars().all())
    inconnus = [p for p in projets if p not in connus]
    if inconnus:
        raise HTTPException(422, {"champ": "projets", "message": f"projet inconnu : {inconnus[0][:64]}"})
    return sorted(set(projets))


@r.post("/canaux", status_code=201)
async def creer(x: Saisie, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Nouveau canal (gestionnaire). Le secret d'un webhook générique est montré UNE fois, dans cette réponse."""
    e = await _ecriture(s, c)
    d = formules.droits(e)
    n = len((await s.execute(select(Canal.id).where(Canal.espace_id == c.espace_id))).scalars().all())
    if d.canaux_notification is not None and n >= d.canaux_notification:
        mot = "canaux" if d.canaux_notification > 1 else "canal"
        raise HTTPException(
            402,
            {
                "code": "limite_formule",
                "ressource": "canaux_notification",
                "formule": d.nom,
                "message": f"{d.libelle} : {d.canaux_notification} {mot} de notification au plus. Les canaux existants continuent d'envoyer.",
            },
        )
    _cle()  # 503 tôt si le chiffrement n'est pas configuré
    try:
        cible, masquee = await valider_cible(x.type, x.model_dump())
    except CanalRefuse as err:
        raise HTTPException(422, {"champ": "jeton" if x.type == "telegram" else "url", "message": str(err)}) from err
    t = maintenant()
    canal = Canal(
        id=identifiant("cnl"),
        espace_id=c.espace_id,
        type=x.type,
        libelle=x.libelle.strip(),
        cible_masquee=masquee,
        projets=await _projets_valides(s, c.espace_id, x.projets),
        gravite_min=x.gravite_min,
        resolues=x.resolues,
        actif=True,
        cree_le=t,
        cree_par=c.utilisateur.id,
    )
    canal.cible = chiffrer(cible, canal.id)
    s.add(canal)
    await journal.inscrire(
        s,
        c.espace_id,
        "canal.cree",
        {"canal": canal.id, "type": x.type, "libelle": canal.libelle, "projets": canal.projets, "gravite_min": canal.gravite_min, "par": c.utilisateur.id},
    )
    await s.flush()
    return {"canal": vue_canal(canal), **({"secret": cible["secret"]} if x.type == "webhook" else {})}


async def _canal(s: AsyncSession, c: Courant, canal_id: str) -> Canal:
    x = await s.get(Canal, canal_id)
    if x is None or x.espace_id != c.espace_id:
        raise HTTPException(404, "Canal inconnu.")
    return x


@r.put("/canaux/{canal_id}")
async def modifier(canal_id: str, x: Modification, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Filtres, libellé, pause. L'adresse ne se modifie pas : on retire le canal et on en crée un autre."""
    await _ecriture(s, c)
    canal = await _canal(s, c, canal_id)
    if x.libelle is not None:
        canal.libelle = x.libelle.strip()
    if x.projets is not None:
        canal.projets = await _projets_valides(s, c.espace_id, x.projets)
    if x.gravite_min is not None:
        canal.gravite_min = x.gravite_min
    if x.resolues is not None:
        canal.resolues = x.resolues
    if x.actif is not None:
        canal.actif = x.actif
    await journal.inscrire(s, c.espace_id, "canal.modifie", {"canal": canal.id, **x.model_dump(exclude_none=True), "par": c.utilisateur.id})
    return {"canal": vue_canal(canal)}


@r.delete("/canaux/{canal_id}")
async def retirer(canal_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await _ecriture(s, c)
    canal = await _canal(s, c, canal_id)
    await s.delete(canal)
    await journal.inscrire(s, c.espace_id, "canal.retire", {"canal": canal_id, "type": canal.type, "libelle": canal.libelle, "par": c.utilisateur.id})
    await s.flush()
    return await _vue(s, c)


@r.post("/canaux/{canal_id}/essai")
async def essai(canal_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Envoie un message d'essai fixe, tout de suite (compté dans le débit)."""
    await _ecriture(s, c)
    await _canal(s, c, canal_id)
    await journal.inscrire(s, c.espace_id, "canal.essai", {"canal": canal_id, "par": c.utilisateur.id})
    await s.commit()
    return await envoyer(canal_id, "canal.essai", None)
