"""SMS (lot H, docs/protocole-central-agent.md §46) : fournisseur générique, Nimba en premier.

Règles :
  - clés dans l'environnement seulement (KANTAMA_NIMBA_SERVICE_ID, KANTAMA_NIMBA_SECRET, KANTAMA_NIMBA_EXPEDITEUR) ;
    sans elles, le SMS est INDISPONIBLE (la console le dit) et rien ne part ;
  - jamais de contenu sensible ni de lien : des textes FIXES, courts, en GSM-7 (un seul segment, 160 caractères) ;
    jamais le texte ni le code dans un journal ; le numéro tronqué seulement ;
  - les essais pointent KANTAMA_NIMBA_URL vers un faux serveur local (serveur/outils/faux_nimba.py) : jamais de vrai SMS.

Nimba (API REST, authentification Basic `service_id:secret`) :
  - `POST /v1/messages {sender_name, to: ["224…"], message}` → 201 ;
  - `POST /v1/verifications {to: "224…", sender_name, code_length, message}` → 201 `{verificationid, code}` : Nimba
    tire le code, l'envoie par sa route dédiée aux codes (mieux acheminée par les opérateurs) et le RENVOIE ; Kantama
    le garde haché et le vérifie lui-même (`<1234>` marque sa place dans le texte) ;
  - nom d'expéditeur : validé chez Nimba, 11 caractères au plus (lettres, chiffres, espace ; pas de tiret).
"""

from __future__ import annotations

import base64
import logging
import re
import secrets

import httpx

from .config import reglages

log = logging.getLogger("kantama.sms")

# Textes FIXES : ni nom d'espace, ni projet, ni service, ni lien. GSM-7 (é, è, à sont dans l'alphabet ; pas de
# tiret cadratin, de guillemets typographiques ni d'apostrophe courbe), un seul segment.
TEXTES = {
    "panne": "Kantama : une panne est ouverte dans votre espace. Ouvrez la console pour la voir.",
    "agent": "Kantama : un agent ne répond plus. Ouvrez la console pour le voir.",
    # Lot L (§50) : accès d'urgence demandé ; envoyé aux gestionnaires, quel que soit l'environnement.
    "urgence": "Kantama : un accès d'urgence est demandé dans votre espace. Ouvrez la console pour le relire.",
    # Lot M (§51) : budget dépassé, seulement si le gestionnaire a choisi la gravité « panne » pour ce budget.
    "budget": "Kantama : un budget est dépassé dans votre espace. Ouvrez la console pour le voir.",
}
TEXTE_CODE = "Kantama : votre code de vérification est <1234>. Ne le donnez à personne."
_GSM7 = set("@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà")
_EXPEDITEUR = re.compile(r"^[A-Za-z0-9 ]{1,11}$")
_NUMERO = re.compile(r"^\+[1-9][0-9]{7,14}$")


def gsm7(texte: str) -> bool:
    return all(c in _GSM7 for c in texte)


def normaliser(brut: str) -> str | None:
    """Numéro au format international E.164 (« +224 621 00 00 00 », « 00224… » acceptés) ; None sinon."""
    n = re.sub(r"[\s.\-()]", "", brut or "")
    if n.startswith("00"):
        n = "+" + n[2:]
    return n if _NUMERO.match(n) else None


def masquer(numero: str) -> str:
    """« +224621000084 » → « +2246••••••84 » : assez pour le reconnaître, pas pour le lire."""
    if len(numero) < 8:
        return "•" * len(numero)
    return numero[:5] + "•" * (len(numero) - 7) + numero[-2:]


class ErreurSms(Exception):
    pass


class Fournisseur:
    """Interface : `envoyer` (texte fixe) et `code` (code de vérification). Un fournisseur sans route dédiée aux
    codes tire le code ici et l'envoie comme un message."""

    nom = "générique"

    async def envoyer(self, numero: str, texte: str) -> str:  # renvoie la référence du fournisseur
        raise NotImplementedError

    async def code(self, numero: str, longueur: int = 6) -> tuple[str, str]:
        code = f"{secrets.randbelow(10**longueur):0{longueur}d}"
        return code, await self.envoyer(numero, TEXTE_CODE.replace("<1234>", code))


class Nimba(Fournisseur):
    nom = "Nimba"

    def __init__(self, url: str, service_id: str, secret: str, expediteur: str, delai: float):
        self.url, self.expediteur, self.delai = url.rstrip("/"), expediteur, delai
        self._auth = "Basic " + base64.b64encode(f"{service_id}:{secret}".encode()).decode()

    def _entetes(self) -> dict:
        return {"Authorization": self._auth, "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "Kantama-Central/1"}

    async def _post(self, chemin: str, corps: dict) -> dict:
        try:
            async with httpx.AsyncClient(timeout=self.delai, follow_redirects=False) as client:
                rep = await client.post(f"{self.url}{chemin}", json=corps, headers=self._entetes())
        except httpx.HTTPError as e:
            raise ErreurSms(f"Nimba injoignable ({type(e).__name__})") from e
        if rep.status_code not in (200, 201):
            # Jamais le corps de la réponse dans l'erreur : il peut reprendre le numéro ou le texte.
            raise ErreurSms(f"Nimba a refusé l'envoi (réponse {rep.status_code})")
        try:
            j = rep.json()
        except ValueError:
            j = {}
        return j if isinstance(j, dict) else {}

    async def envoyer(self, numero: str, texte: str) -> str:
        j = await self._post("/v1/messages", {"sender_name": self.expediteur, "to": [numero.lstrip("+")], "message": texte})
        return str(j.get("messageid") or j.get("message_id") or j.get("id") or "")[:64]

    async def code(self, numero: str, longueur: int = 6) -> tuple[str, str]:
        j = await self._post("/v1/verifications", {"to": numero.lstrip("+"), "sender_name": self.expediteur, "code_length": longueur, "message": TEXTE_CODE})
        code = j.get("code")
        if not isinstance(code, str | int) or not str(code).isdigit():
            raise ErreurSms("Nimba n'a pas renvoyé de code")
        return str(code), str(j.get("verificationid") or j.get("id") or "")[:64]


def indisponible() -> str | None:
    """Pourquoi le SMS est indisponible sur ce central (None : disponible). Ne cite jamais une valeur de clé."""
    r = reglages()
    if r.sms_fournisseur != "nimba":
        return f"fournisseur SMS inconnu : {r.sms_fournisseur[:20]}"
    if not r.nimba_service_id or not r.nimba_secret:
        return "clés du fournisseur SMS absentes sur le serveur central"
    if not r.nimba_expediteur:
        return "nom d'expéditeur SMS absent sur le serveur central"
    if not _EXPEDITEUR.match(r.nimba_expediteur):
        return "nom d'expéditeur SMS invalide (11 caractères au plus : lettres, chiffres, espace)"
    return None


def fournisseur() -> Fournisseur | None:
    if indisponible():
        return None
    r = reglages()
    return Nimba(r.nimba_url, r.nimba_service_id, r.nimba_secret, r.nimba_expediteur, r.sms_delai_s)
