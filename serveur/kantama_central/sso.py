"""Authentification unique, OIDC (lot F, docs/protocole-central-agent.md §44, décisions D164 et suivantes).

Le SSO sert à ENTRER dans la console : identité, appartenance à l'espace, cycle de vie des membres. Il ne remplace
JAMAIS la passkey : une session ouverte par SSO ne signe aucun ordre, ne confirme aucun geste de confiance, et une
passkey créée depuis elle reste « en attente » (inutilisable, jamais remise à un agent) tant qu'un gestionnaire ne
l'a pas approuvée. L'agent, lui, ne connaît que des passkeys : rien de ce module ne le concerne.

Ce module contient le client OIDC, sans dépendance de plus que celles du central :
  - découverte `.well-known/openid-configuration` (émetteur annoncé = émetteur configuré, exactement) ;
  - flux « authorization code » + PKCE (S256), `state` et `nonce` aléatoires, à usage unique ;
  - échange du code (client_secret_basic, client_secret_post, ou client public) ;
  - validation du jeton d'identité : signature par JWKS (RS256 ou ES256 SEULEMENT : `none`, HS* et tout autre
    algorithme refusés), `iss`, `aud` (et `azp` si plusieurs audiences), `exp`, `iat`, `nonce` ; `kid` inconnu →
    JWKS relu une fois (rotation des clés chez le fournisseur), puis refus ;
  - secret client chiffré (AES-256-GCM, KANTAMA_SSO_CLE), jamais renvoyé ni journalisé.
La vérification des signatures passe par PyJWT (déjà requis par le SDK MCP, `pyjwt[crypto]`) et `cryptography`.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import os
import re
import secrets
import socket
import time
from urllib.parse import quote, urlencode, urlsplit

import httpx
import jwt
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .config import reglages

ALGS = ("RS256", "ES256")  # ce que le central accepte d'un fournisseur ; jamais « none » ni HS*
_DOMAINE = re.compile(r"^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
_AAD = b"kantama/sso-secret/v1"


class RefusSso(Exception):
    """Refus lisible (affiché à la personne, inscrit au journal) ; jamais de jeton ni de secret dedans."""


# ── Secret client ──────────────────────────────────────────────────────────
def _cle() -> bytes:
    brut = reglages().sso_cle.strip()
    if not brut:
        raise RefusSso("le chiffrement des secrets SSO n'est pas configuré sur ce serveur (KANTAMA_SSO_CLE)")
    try:
        cle = base64.urlsafe_b64decode(brut + "=" * (-len(brut) % 4))
    except ValueError as e:
        raise RefusSso("KANTAMA_SSO_CLE illisible (32 octets en base64url attendus)") from e
    if len(cle) != 32:
        raise RefusSso("KANTAMA_SSO_CLE doit faire 32 octets")
    return cle


def chiffrer(secret: str, espace_id: str) -> bytes:
    nonce = os.urandom(12)
    return nonce + AESGCM(_cle()).encrypt(nonce, secret.encode(), _AAD + b"\x00" + espace_id.encode())


def dechiffrer(boite: bytes, espace_id: str) -> str:
    return AESGCM(_cle()).decrypt(boite[:12], boite[12:], _AAD + b"\x00" + espace_id.encode()).decode()


# ── Noms ───────────────────────────────────────────────────────────────────
def domaine_email(d: str) -> str:
    n = d.strip().lower().lstrip("@").rstrip(".")
    if not _DOMAINE.match(n):
        raise RefusSso(f"domaine e-mail invalide : {d[:60]!r}")
    return n


def domaine_de(email: str) -> str:
    return email.rsplit("@", 1)[-1].lower() if "@" in email else ""


# ── Adresses du fournisseur ────────────────────────────────────────────────
def _ip_privee(ip: str) -> bool:
    a = ipaddress.ip_address(ip)
    return a.is_private or a.is_loopback or a.is_link_local or a.is_reserved or a.is_multicast or a.is_unspecified


async def controler_url(url: str, quoi: str) -> str:
    """https obligatoire (http seulement sur la boucle locale, essais) ; pas d'identifiants dans l'adresse ;
    adresse privée refusée sauf KANTAMA_SSO_RESEAU_PRIVE (le central ne sert pas de relais vers son réseau)."""
    r = reglages()
    try:
        u = urlsplit(url)
    except ValueError as e:
        raise RefusSso(f"{quoi} : adresse illisible") from e
    local = u.hostname in ("127.0.0.1", "localhost") if u.hostname else False
    if u.scheme != "https" and not (u.scheme == "http" and local and r.sso_http_local):
        raise RefusSso(f"{quoi} : https:// obligatoire")
    if not u.hostname or u.username or u.password or len(url) > 512 or u.fragment:
        raise RefusSso(f"{quoi} : adresse invalide")
    if r.sso_reseau_prive or (local and r.sso_http_local):
        return url
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(u.hostname, u.port or 443, type=socket.SOCK_STREAM)
    except OSError as e:
        raise RefusSso(f"{quoi} : nom de domaine introuvable") from e
    if not infos or any(_ip_privee(i[4][0]) for i in infos):
        raise RefusSso(f"{quoi} : adresse privée ou locale refusée")
    return url


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=reglages().sso_delai_s, follow_redirects=False, headers={"Accept": "application/json", "User-Agent": "kantama-central/sso"})


async def _lire_json(url: str, quoi: str) -> dict:
    await controler_url(url, quoi)
    try:
        async with _client() as c:
            rep = await c.get(url)
    except httpx.HTTPError as e:
        raise RefusSso(f"{quoi} injoignable ({type(e).__name__})") from e
    if rep.status_code != 200:
        raise RefusSso(f"{quoi} : réponse HTTP {rep.status_code}")
    try:
        d = rep.json()
    except ValueError as e:
        raise RefusSso(f"{quoi} : réponse illisible") from e
    if not isinstance(d, dict):
        raise RefusSso(f"{quoi} : réponse illisible")
    return d


# ── Découverte ─────────────────────────────────────────────────────────────
async def decouvrir(emetteur: str) -> dict:
    """Lit `<émetteur>/.well-known/openid-configuration` et ne garde que ce qui sert. L'émetteur annoncé doit être
    EXACTEMENT celui configuré (OpenID Connect Discovery §4.3) : sinon, un jeton d'un autre émetteur pourrait passer."""
    emetteur = emetteur.strip()
    await controler_url(emetteur, "Émetteur")
    d = await _lire_json(emetteur.rstrip("/") + "/.well-known/openid-configuration", "Découverte")
    if d.get("issuer") != emetteur:
        raise RefusSso(f"l'émetteur annoncé par le fournisseur ({str(d.get('issuer'))[:120]}) n'est pas celui saisi ({emetteur[:120]})")
    sortie = {"issuer": emetteur}
    for cle in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
        v = d.get(cle)
        if not isinstance(v, str) or not v:
            raise RefusSso(f"découverte incomplète : {cle} absent")
        sortie[cle] = await controler_url(v, cle)
    if "code" not in (d.get("response_types_supported") or ["code"]):
        raise RefusSso("le fournisseur ne propose pas le flux « authorization code »")
    algs = d.get("id_token_signing_alg_values_supported") or ["RS256"]
    if not set(algs) & set(ALGS):
        raise RefusSso(f"le fournisseur ne signe pas ses jetons en RS256 ni ES256 ({', '.join(map(str, algs))[:80]})")
    methodes = d.get("code_challenge_methods_supported")
    if methodes is not None and "S256" not in methodes:
        raise RefusSso("le fournisseur ne prend pas en charge PKCE (S256)")
    sortie["auth_methods"] = [m for m in (d.get("token_endpoint_auth_methods_supported") or ["client_secret_basic"]) if isinstance(m, str)][:8]
    sortie["lu_le"] = int(time.time())
    return sortie


# ── JWKS ───────────────────────────────────────────────────────────────────
_jwks: dict[str, tuple[float, list[dict]]] = {}  # jwks_uri → (lu à, clés)
_JWKS_DUREE_S = 3600.0


async def _lire_jwks(uri: str) -> list[dict]:
    d = await _lire_json(uri, "JWKS")
    cles = [k for k in d.get("keys") or [] if isinstance(k, dict)]
    _jwks[uri] = (time.monotonic(), cles)
    if len(_jwks) > 200:
        _jwks.clear()
    return cles


async def _cle_pour(uri: str, kid: str | None, alg: str) -> dict:
    """Clé de signature de `kid` (relue une fois si inconnue : rotation chez le fournisseur)."""
    t = time.monotonic()
    vu = _jwks.get(uri)
    frais = vu is None or t - vu[0] >= _JWKS_DUREE_S
    cles = await _lire_jwks(uri) if frais else vu[1]
    trouvee = _choisir(cles, kid, alg)
    if trouvee is None and not frais and t - vu[0] >= reglages().sso_jwks_min_s:
        trouvee = _choisir(await _lire_jwks(uri), kid, alg)
    if trouvee is None:
        raise RefusSso("clé de signature inconnue du fournisseur (kid absent de son JWKS)")
    return trouvee


def _choisir(cles: list[dict], kid: str | None, alg: str) -> dict | None:
    kty = "RSA" if alg == "RS256" else "EC"
    candidates = [k for k in cles if k.get("kty") == kty and k.get("use", "sig") == "sig" and k.get("alg", alg) == alg]
    if alg == "ES256":
        candidates = [k for k in candidates if k.get("crv") == "P-256"]
    if kid is not None:
        return next((k for k in candidates if k.get("kid") == kid), None)
    return candidates[0] if len(candidates) == 1 else None


# ── Flux ───────────────────────────────────────────────────────────────────
def pkce() -> tuple[str, str]:
    """(code_verifier, code_challenge S256), RFC 7636."""
    v = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
    return v, base64.urlsafe_b64encode(hashlib.sha256(v.encode()).digest()).rstrip(b"=").decode()


def url_autorisation(decouverte: dict, client_id: str, redirect_uri: str, state: str, nonce: str, defi_pkce: str, indice: str | None = None) -> str:
    params = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "scope": "openid email profile",
        "state": state,
        "nonce": nonce,
        "code_challenge": defi_pkce,
        "code_challenge_method": "S256",
    }
    if indice:
        params["login_hint"] = indice
    base = decouverte["authorization_endpoint"]
    return base + ("&" if "?" in base else "?") + urlencode(params)


async def echanger(decouverte: dict, client_id: str, secret: str | None, code: str, redirect_uri: str, verifier: str) -> str:
    """Échange le code contre les jetons ; renvoie le jeton d'identité (jamais gardé, jamais journalisé)."""
    corps = {"grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri, "code_verifier": verifier, "client_id": client_id}
    auth = None
    if secret:
        methodes = decouverte.get("auth_methods") or ["client_secret_basic"]
        if "client_secret_basic" in methodes or "client_secret_post" not in methodes:
            # RFC 6749 §2.3.1 : identifiant et secret encodés « form-urlencoded » avant l'en-tête Basic.
            auth = httpx.BasicAuth(quote(client_id, safe=""), quote(secret, safe=""))
        else:
            corps["client_secret"] = secret
    await controler_url(decouverte["token_endpoint"], "Point d'échange")
    try:
        async with _client() as c:
            rep = await c.post(decouverte["token_endpoint"], data=corps, auth=auth)
    except httpx.HTTPError as e:
        raise RefusSso(f"le fournisseur n'a pas répondu à l'échange du code ({type(e).__name__})") from e
    try:
        d = rep.json()
    except ValueError:
        d = {}
    if rep.status_code != 200:
        erreur = d.get("error") if isinstance(d, dict) else None
        raise RefusSso(f"échange du code refusé par le fournisseur ({str(erreur or rep.status_code)[:60]})")
    jeton = d.get("id_token") if isinstance(d, dict) else None
    if not isinstance(jeton, str) or not jeton:
        raise RefusSso("le fournisseur n'a pas rendu de jeton d'identité")
    return jeton


async def valider(jeton: str, decouverte: dict, client_id: str, nonce: str, debut: int) -> dict:
    """Valide le jeton d'identité ; renvoie ses revendications. Lève RefusSso avec une raison lisible."""
    try:
        entete = jwt.get_unverified_header(jeton)
    except jwt.PyJWTError as e:
        raise RefusSso("jeton d'identité illisible") from e
    alg = entete.get("alg")
    if alg not in ALGS:
        raise RefusSso(f"algorithme de signature refusé ({str(alg)[:20]})")
    kid = entete.get("kid")
    jwk = await _cle_pour(decouverte["jwks_uri"], kid if isinstance(kid, str) else None, alg)
    try:
        cle = jwt.PyJWK(jwk, algorithm=alg).key
    except jwt.PyJWTError as e:
        raise RefusSso("clé du fournisseur illisible") from e
    tol = reglages().sso_tolerance_s
    try:
        r = jwt.decode(
            jeton,
            key=cle,
            algorithms=[alg],
            audience=client_id,
            issuer=decouverte["issuer"],
            leeway=tol,
            options={"require": ["exp", "iat", "iss", "aud", "sub"], "verify_signature": True, "verify_exp": True, "verify_iat": True},
        )
    except jwt.ExpiredSignatureError as e:
        raise RefusSso("jeton d'identité expiré") from e
    except jwt.InvalidAudienceError as e:
        raise RefusSso("jeton d'identité destiné à une autre application (aud)") from e
    except jwt.InvalidIssuerError as e:
        raise RefusSso("jeton d'identité d'un autre émetteur (iss)") from e
    except jwt.InvalidSignatureError as e:
        raise RefusSso("signature du jeton d'identité invalide") from e
    except jwt.ImmatureSignatureError as e:
        raise RefusSso("jeton d'identité émis dans le futur (horloges)") from e
    except jwt.PyJWTError as e:
        raise RefusSso(f"jeton d'identité refusé ({type(e).__name__})") from e
    aud = r.get("aud")
    if isinstance(aud, list) and len(aud) > 1 and r.get("azp") != client_id:
        raise RefusSso("jeton d'identité à plusieurs destinataires sans azp")
    if not isinstance(r.get("iat"), int | float) or r["iat"] < debut - tol:
        raise RefusSso("jeton d'identité émis avant cette connexion")
    n = r.get("nonce")
    if not isinstance(n, str) or not hmac.compare_digest(n.encode(), nonce.encode()):
        raise RefusSso("nonce absent ou différent : jeton d'une autre connexion (rejeu)")
    if not isinstance(r.get("sub"), str) or not r["sub"] or len(r["sub"]) > 255:
        raise RefusSso("identifiant (sub) absent")
    return r


def oublier_jwks() -> None:
    _jwks.clear()
