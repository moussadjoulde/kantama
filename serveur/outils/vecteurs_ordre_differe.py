"""Génère spec/vecteurs/ordre-differe-v1.json (lot G : ordres « en différé »).

Une vraie passkey P-256 (clé tirée au hasard à chaque génération, seule la clé PUBLIQUE est écrite), des
assertions WebAuthn réelles sur le défi de chaque ordre, et le verdict attendu de l'agent à des instants
donnés. Relus par l'agent Go (internal/ordre/differe_test.go), le central (tests/test_hors_ligne.py), l'app
mobile (lib/ordre.test.ts) et la console (lib/ordre.test.ts).

    python outils/vecteurs_ordre_differe.py   (depuis serveur/, avec le venv)
"""

from __future__ import annotations

import base64
import hashlib
import json
import pathlib

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

SORTIE = pathlib.Path(__file__).resolve().parents[2] / "spec" / "vecteurs" / "ordre-differe-v1.json"
RP_ID = "console.exemple.com"
ORIGINE = "https://console.exemple.com"
AGENT = "4b92c1d0e5a70832"
T = 1794300000


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def defi(octets: bytes) -> bytes:
    return hashlib.sha256(b"kantama/ordre/v1\x00" + octets).digest()


def main() -> None:
    cle = ec.generate_private_key(ec.SECP256R1())
    spki = cle.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    identifiant = b64(hashlib.sha256(spki).digest()[:16])

    def assertion(octets: bytes) -> dict:
        client = json.dumps({"type": "webauthn.get", "challenge": b64(defi(octets)), "origin": ORIGINE, "crossOrigin": False}, separators=(",", ":")).encode()
        auth = hashlib.sha256(RP_ID.encode()).digest() + bytes([0x05]) + b"\x00\x00\x00\x00"
        sig = cle.sign(auth + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return {"credential_id": identifiant, "authenticator_data": b64(auth), "client_data_json": b64(client), "signature": b64(sig)}

    def ordre(n: int, duree: int, **plus) -> dict:
        o = {
            "v": 1,
            "id": f"ord_differe_vecteur_{n:04d}",
            "agent": AGENT,
            "project": "kaloum-shop",
            "env": "production",
            "action": "payments.reconcile",
            "params": {"reference": "PAY-1042"},
            "issued_at": T,
            "expires_at": T + duree,
            "nonce": b64(bytes(range(16))),
        }
        o.update(plus)
        return {k: v for k, v in o.items() if v is not None}

    def cas(nom: str, signe: dict, verdicts: list[dict], transmis: dict | None = None, note: str = "") -> dict:
        octets_signes = json.dumps(signe, ensure_ascii=False, separators=(",", ":")).encode()
        octets = json.dumps(transmis or signe, ensure_ascii=False, separators=(",", ":")).encode()
        env = {"order": b64(octets), "approvals": [assertion(octets_signes)]}
        return {
            "nom": nom,
            "note": note,
            "octets": b64(octets),
            "defi": b64(defi(octets)),
            "differe": (transmis or signe).get("deferred") is True,
            "enveloppe": env,
            "verdicts": verdicts,
        }

    h72 = 72 * 3600
    vecteurs = {
        "note": (
            'Lot G : ordre « en différé » (champ signé deferred: true, validité jusqu\'à 72 h). Défi = SHA-256("kantama/ordre/v1" ‖ 0x00 ‖ octets). '
            "verdicts : décision de l'agent à l'instant « a » (secondes Unix), « agent » = connexion ou fichier, sur un même registre d'ordres vus "
            "(erreur vide = accepté). Généré par serveur/outils/vecteurs_ordre_differe.py ; seule la clé publique de la passkey est écrite."
        ),
        "agent": AGENT,
        "rp_id": RP_ID,
        "origin": ORIGINE,
        "plafond_s": h72,
        "passkey": {"id": identifiant, "alg": -7, "public_key": b64(spki), "label": "vecteur P-256"},
        "cas": [
            cas(
                "differe_72h",
                ordre(1, h72, deferred=True),
                [
                    {"a": T + 3600, "agent": "fichier", "erreur": ""},
                    {"a": T + 7200, "agent": "connexion", "erreur": "rejeu"},
                    {"a": T + h72, "agent": "connexion", "erreur": "expire"},
                ],
                note="appliqué par fichier 1 h après la signature, puis rejoué par la connexion : refusé ; à 72 h : expiré",
            ),
            cas(
                "differe_24h_par_la_connexion",
                ordre(2, 24 * 3600, deferred=True),
                [{"a": T + 23 * 3600, "agent": "connexion", "erreur": ""}, {"a": T + 23 * 3600 + 5, "agent": "fichier", "erreur": "rejeu"}],
                note="reçu par la connexion, puis remis par fichier : refusé",
            ),
            cas(
                "validite_modifiee",
                ordre(3, 3600, deferred=True),
                [{"a": T + 60, "agent": "connexion", "erreur": "signatures"}],
                transmis=ordre(3, h72, deferred=True),
                note="validité prolongée après la signature : la signature ne correspond plus",
            ),
            cas("trop_long", ordre(4, h72 + 1, deferred=True), [{"a": T + 60, "agent": "connexion", "erreur": "duree"}], note="72 h + 1 s, signé : refusé"),
            cas(
                "sans_champ_1h",
                ordre(5, 3600),
                [{"a": T + 60, "agent": "connexion", "erreur": "duree"}],
                note="format d'avant le lot G : plus de 5 min sans deferred, refusé",
            ),
            cas("deferred_false", ordre(6, 3600, deferred=False), [{"a": T + 60, "agent": "connexion", "erreur": "format"}], note="deferred vaut true ou est absent"),
        ],
    }
    SORTIE.write_text(json.dumps(vecteurs, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"écrit : {SORTIE}")


if __name__ == "__main__":
    main()
