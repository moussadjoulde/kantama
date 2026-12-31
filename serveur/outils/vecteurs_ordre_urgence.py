"""Génère spec/vecteurs/ordre-urgence-v1.json (lot L : accès d'urgence, bris de glace).

Deux vraies passkeys P-256 (clés tirées au hasard à chaque génération, seules les clés PUBLIQUES sont écrites) : celle du
propriétaire et celle d'Awa, gestionnaire (elle signe dans tous les environnements). La politique de l'agent gèle la
production et prévoit l'urgence (deux gestionnaires distincts, carence de 10 min, fenêtre de 15 min, gel franchissable).
Des assertions WebAuthn réelles sur le défi de chaque ordre, et le verdict attendu de l'agent à des instants donnés.
Relus par l'agent Go (internal/ordre/urgence_test.go), le central (tests/test_urgence.py) et la console
(lib/urgence.test.ts).

    python outils/vecteurs_ordre_urgence.py   (depuis serveur/, avec le venv)
"""

from __future__ import annotations

import base64
import hashlib
import json
import pathlib

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

SORTIE = pathlib.Path(__file__).resolve().parents[2] / "spec" / "vecteurs" / "ordre-urgence-v1.json"
RP_ID = "console.exemple.com"
ORIGINE = "https://console.exemple.com"
AGENT = "4b92c1d0e5a70832"
T = 1794300000
CARENCE = 600
FENETRE = 900
RAISON = "Paiements en panne depuis 14 h : correctif 1.4.2 à mettre en ligne"

MANIFESTE = """version: 1
project: {name: boutique, label: Boutique}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: cache.clear
    label: Vider le cache
    level: single
    run: {service: outil, command: [clear]}
"""

POLITIQUE = {
    "version": 1,
    "timezone": "UTC",
    "freezes": [{"env": "production", "until": T + 86400, "reason": "Campagne Tabaski", "set_at": T - 3600, "set_by_order": "ord_gel_vecteur_00001"}],
    "windows": [],
    "rules": [],
    "emergency": {"envs": ["production"], "signers": 2, "delay": CARENCE, "duration": FENETRE, "bypass": ["freeze"]},
    "set_at": T - 7200,
    "set_by_order": "ord_politique_vecteur_1",
}

MEMBRES = [{"id": "usr_awa", "name": "Awa", "sign": ["production", "preproduction"], "set_at": T - 86400}]


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def defi(octets: bytes) -> bytes:
    return hashlib.sha256(b"kantama/ordre/v1\x00" + octets).digest()


class Passkey:
    def __init__(self, libelle: str, membre: str | None) -> None:
        self.cle = ec.generate_private_key(ec.SECP256R1())
        spki = self.cle.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        self.id = b64(hashlib.sha256(spki).digest()[:16])
        self.publique = {"id": self.id, "alg": -7, "public_key": b64(spki), "label": libelle, **({"member": membre} if membre else {})}

    def assertion(self, octets: bytes) -> dict:
        client = json.dumps({"type": "webauthn.get", "challenge": b64(defi(octets)), "origin": ORIGINE, "crossOrigin": False}, separators=(",", ":")).encode()
        auth = hashlib.sha256(RP_ID.encode()).digest() + bytes([0x05]) + b"\x00\x00\x00\x00"
        sig = self.cle.sign(auth + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return {"credential_id": self.id, "authenticator_data": b64(auth), "client_data_json": b64(client), "signature": b64(sig)}


def main() -> None:
    proprietaire, awa = Passkey("PC du propriétaire", None), Passkey("Téléphone d'Awa", "usr_awa")

    def ordre(n: int, action: str = "cache.clear", params: dict | None = None, raison: str | None = RAISON, carence: int = CARENCE, fenetre: int = FENETRE) -> dict:
        o = {
            "v": 1,
            "id": f"ord_urgence_vecteur_{n:04d}",
            "agent": AGENT,
            "project": "boutique",
            "env": "production",
            "action": action,
            "params": params if params is not None else {},
            "issued_at": T,
            "expires_at": T + carence + fenetre,
            "nonce": b64(bytes(range(16))),
        }
        if raison is not None:
            o["emergency"] = {"reason": raison, "not_before": T + carence}
        else:
            o["expires_at"] = T + 300
        return o

    def cas(nom: str, signe: dict, verdicts: list[dict], signataires=None, transmis: dict | None = None, note: str = "") -> dict:
        octets_signes = json.dumps(signe, ensure_ascii=False, separators=(",", ":")).encode()
        x = transmis or signe
        octets = json.dumps(x, ensure_ascii=False, separators=(",", ":")).encode()
        u = x.get("emergency")
        return {
            "nom": nom,
            "note": note,
            "octets": b64(octets),
            "defi": b64(defi(octets)),
            "urgence": u,
            "ancien": u is not None,
            "enveloppe": {"order": b64(octets), "approvals": [p.assertion(octets_signes) for p in (signataires or (proprietaire, awa))]},
            "verdicts": verdicts,
        }

    def v(a: int, erreur: str = "", agent: str = "connexion", franchi: list[str] | None = None) -> dict:
        return {"a": a, "agent": agent, "erreur": erreur, "franchi": franchi}

    ok = ordre(1)
    autre = dict(ok, emergency={"reason": "Une autre raison, écrite après la signature", "not_before": T + CARENCE})
    vecteurs = {
        "note": (
            'Lot L : ordres d\'urgence (champ signé « emergency » {reason, not_before}). Défi = SHA-256("kantama/ordre/v1" ‖ 0x00 ‖ octets). '
            "La politique de l'agent (politique.json) gèle la production et prévoit l'urgence : deux gestionnaires distincts, carence de 10 min, "
            "fenêtre de 15 min, gel franchissable. verdicts : décision de l'agent à l'instant « a » ; erreur vide = accepté (franchi : règles "
            "franchies, dites par le reçu signé) ; « urgence » = forme, carence, transport ; « politique » = la politique de l'agent ne le permet pas ; "
            "« gel » = refusé par le gel (ordre ordinaire). « ancien » : un agent d'avant le lot L refuse ces octets (décodage strict). Généré par "
            "serveur/outils/vecteurs_ordre_urgence.py ; seules les clés publiques des passkeys sont écrites."
        ),
        "agent": AGENT,
        "rp_id": RP_ID,
        "origin": ORIGINE,
        "manifeste": MANIFESTE,
        "politique": POLITIQUE,
        "membres": MEMBRES,
        "passkeys": [proprietaire.publique, awa.publique],
        "carence_s": CARENCE,
        "fenetre_s": FENETRE,
        "cas": [
            cas(
                "urgence",
                ok,
                [v(T + 10, "urgence"), v(T + CARENCE, franchi=["freeze"]), v(T + CARENCE + 1, "rejeu")],
                note="deux gestionnaires distincts, justification signée : refusé pendant la carence, accepté ensuite malgré le gel, une seule fois",
            ),
            cas("un_signataire", ordre(2), [v(T + CARENCE, "signatures")], signataires=(proprietaire,), note="une seule signature : refusé"),
            cas(
                "justification_modifiee",
                ok,
                [v(T + CARENCE, "signatures")],
                transmis=autre,
                note="justification changée après la signature : les deux signatures ne valent plus",
            ),
            cas("sans_justification", ordre(3, raison=""), [v(T + CARENCE, "urgence")], note="justification vide : refusé"),
            cas("expire", ordre(4), [v(T + CARENCE + FENETRE, "expire")], note="après sa fenêtre signée : refusé"),
            cas("carence_trop_courte", ordre(5, carence=60), [v(T + 60, "politique")], note="carence signée de 1 min, la politique en exige 10 : refusé"),
            cas(
                "fenetre_trop_longue",
                ordre(6, carence=CARENCE, fenetre=3601),
                [v(T + CARENCE, "urgence")],
                note="fenêtre de plus d'une heure : refusé avant tout",
            ),
            cas(
                "gouvernance",
                ordre(7, action="core.trust.remove", params={"credential_id": awa.id}),
                [v(T + CARENCE, "politique")],
                note="la confiance de l'agent n'est jamais un ordre d'urgence",
            ),
            cas("par_fichier", ordre(8), [v(T + CARENCE, "urgence", agent="fichier")], note="un ordre d'urgence ne passe jamais par fichier"),
            cas("ordinaire_pendant_gel", ordre(9, raison=None), [v(T + 10, "gel")], note="le même ordre, sans urgence : refusé par le gel"),
        ],
    }
    SORTIE.write_text(json.dumps(vecteurs, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"écrit : {SORTIE}")


if __name__ == "__main__":
    main()
