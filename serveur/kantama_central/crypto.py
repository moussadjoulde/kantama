"""Primitives : base64url, empreintes, codes, jetons, signatures Ed25519 des agents."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

# Domaines de signature de l'agent (docs/protocole-central-agent.md §1).
DOMAINE_ENROLEMENT = b"kantama/enrolement/v1"
DOMAINE_ETAT = b"kantama/enrolement-etat/v1"
DOMAINE_CONNEXION = b"kantama/connexion/v1"
DOMAINE_RECU = b"kantama/recu/v1"
DOMAINE_RESULTAT = b"kantama/resultat/v1"  # fin d'exécution d'un ordre (lot 3)
DOMAINE_AVIS = b"kantama/avis/v1"  # fait constaté par l'agent sans ordre : prévisualisation échue (lot 3b)
DOMAINE_CLE_CHIFFREMENT = b"kantama/cle-chiffrement/v1"  # annonce de la clé publique de chiffrement (lot 5)

ALPHABET_CODE = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"  # sans 0 O 1 I


def maintenant() -> int:
    return int(time.time())


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def de64(s: str) -> bytes:
    s = s.strip()
    if any(c in s for c in "+/"):
        raise ValueError("base64url attendu")
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def sha256(b: bytes) -> bytes:
    return hashlib.sha256(b).digest()


def identifiant(prefixe: str, octets: int = 8) -> str:
    return f"{prefixe}_{secrets.token_hex(octets)}"


def empreinte_agent(cle_publique: bytes) -> str:
    """16 caractères hexadécimaux : les 8 premiers octets de SHA-256(clé brute)."""
    return sha256(cle_publique)[:8].hex()


def nouveau_code() -> str:
    c = "".join(secrets.choice(ALPHABET_CODE) for _ in range(9))
    return f"{c[:3]}-{c[3:6]}-{c[6:]}"


def normaliser_code(code: str) -> str:
    c = "".join(ch for ch in code.upper() if ch.isalnum())
    return f"{c[:3]}-{c[3:6]}-{c[6:]}" if len(c) == 9 else code.strip().upper()


def nouveau_jeton() -> tuple[str, bytes]:
    """Jeton de session : renvoyé une seule fois au client, seul son SHA-256 est gardé."""
    j = secrets.token_bytes(32)
    return b64(j), sha256(j)


def message(domaine: bytes, *morceaux: bytes) -> bytes:
    """domaine ‖ 0x00 ‖ m1 ‖ 0x00 ‖ m2 …"""
    out = domaine
    for m in morceaux:
        out += b"\x00" + m
    return out


def verifier_agent(cle_publique: bytes, signature: bytes, msg: bytes) -> bool:
    try:
        Ed25519PublicKey.from_public_bytes(cle_publique).verify(signature, msg)
        return True
    except (InvalidSignature, ValueError):
        return False


def json_canonique(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def egal(a: str | bytes, b: str | bytes) -> bool:
    return hmac.compare_digest(a.encode() if isinstance(a, str) else a, b.encode() if isinstance(b, str) else b)
