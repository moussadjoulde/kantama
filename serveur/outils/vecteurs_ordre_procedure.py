"""Génère spec/vecteurs/ordre-procedure-v1.json (lot J : procédures et ordres planifiés).

Une vraie passkey P-256 (clé tirée au hasard à chaque génération, seule la clé PUBLIQUE est écrite), des
assertions WebAuthn réelles sur le défi de chaque ordre, le manifeste de l'agent (bloc procedures) et le verdict
attendu de l'agent à des instants donnés. Relus par l'agent Go (internal/ordre/procedure_test.go), le central
(tests/test_procedures.py) et la console (lib/procedure.test.ts).

    python outils/vecteurs_ordre_procedure.py   (depuis serveur/, avec le venv)
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import pathlib

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

SORTIE = pathlib.Path(__file__).resolve().parents[2] / "spec" / "vecteurs" / "ordre-procedure-v1.json"
RP_ID = "console.exemple.com"
ORIGINE = "https://console.exemple.com"
AGENT = "4b92c1d0e5a70832"
T = 1794300000
H = 3600

MANIFESTE = """version: 1
project: {name: boutique, label: Boutique}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml, health: {http: "http://127.0.0.1:18999/sante"}}
actions:
  - id: cache.clear
    label: Vider le cache
    level: single
    run: {service: outil, command: [clear]}
  - id: db.migrate
    label: Migrer la base
    level: single
    params: [{name: version, type: string, required: true, pattern: "[0-9]{1,6}"}]
    run: {service: outil, command: [migrate, "{version}"]}
procedures:
  - id: release
    label: Mise en production
    environments: [production]
    steps:
      - action: cache.clear
      - action: db.migrate
      - action: core.probe.check
        params: {service: outil, timeout: 120}
"""

# La procédure telle que l'agent la lit (paramètres fixés normalisés en chaînes) ; son empreinte.
PROCEDURE = {
    "id": "release",
    "environments": ["production"],
    "steps": [
        {"action": "cache.clear", "params": {}},
        {"action": "db.migrate", "params": {}},
        {"action": "core.probe.check", "params": {"service": "outil", "timeout": "120"}},
    ],
}


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def defi(octets: bytes) -> bytes:
    return hashlib.sha256(b"kantama/ordre/v1\x00" + octets).digest()


def empreinte(p: dict) -> str:
    """Comme manifeste.Procedure.Empreinte (Go) : JSON compact, champs dans l'ordre id, environments, steps."""
    canon = {"id": p["id"], "environments": p["environments"], "steps": [{"action": e["action"], "params": dict(sorted(e["params"].items()))} for e in p["steps"]]}
    return hashlib.sha256(b"kantama/procedure/v1\x00" + json.dumps(canon, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


ETAPES = [
    {"action": "cache.clear", "params": {}},
    {"action": "db.migrate", "params": {"version": "42"}},
    {"action": "core.probe.check", "params": {"service": "outil", "timeout": 120}},
]


def main() -> None:
    cle = ec.generate_private_key(ec.SECP256R1())
    spki = cle.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    identifiant = b64(hashlib.sha256(spki).digest()[:16])
    sha = empreinte(PROCEDURE)

    def assertion(octets: bytes) -> dict:
        client = json.dumps({"type": "webauthn.get", "challenge": b64(defi(octets)), "origin": ORIGINE, "crossOrigin": False}, separators=(",", ":")).encode()
        auth = hashlib.sha256(RP_ID.encode()).digest() + bytes([0x05]) + b"\x00\x00\x00\x00"
        sig = cle.sign(auth + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return {"credential_id": identifiant, "authenticator_data": b64(auth), "client_data_json": b64(client), "signature": b64(sig)}

    def ordre(n: int, action: str = "core.procedure.run", params: dict | None = None, duree: int = 300, **plus) -> dict:
        o = {
            "v": 1,
            "id": f"ord_procedure_vecteur_{n:04d}",
            "agent": AGENT,
            "project": "boutique",
            "env": "production",
            "action": action,
            "params": params if params is not None else {"procedure": "release", "procedure_sha256": sha},
            "issued_at": T,
            "expires_at": T + duree,
            "nonce": b64(bytes(range(16))),
        }
        o.update(plus)
        return {k: v for k, v in o.items() if v is not None}

    def cas(nom: str, signe: dict, verdicts: list[dict], transmis: dict | None = None, note: str = "") -> dict:
        octets_signes = json.dumps(signe, ensure_ascii=False, separators=(",", ":")).encode()
        x = transmis or signe
        octets = json.dumps(x, ensure_ascii=False, separators=(",", ":")).encode()
        return {
            "nom": nom,
            "note": note,
            "octets": b64(octets),
            "defi": b64(defi(octets)),
            "etapes": len(x.get("steps") or []),
            "not_before": x.get("not_before"),
            "ancien": "steps" in x or "not_before" in x,
            "enveloppe": {"order": b64(octets), "approvals": [assertion(octets_signes)]},
            "verdicts": verdicts,
        }

    def v(a: int, erreur: str = "", mode: str = "reception", agent: str = "connexion", planifie: bool = False) -> dict:
        return {"a": a, "agent": agent, "mode": mode, "erreur": erreur, "planifie": planifie}

    ok = ordre(1, steps=ETAPES)
    plus = copy.deepcopy(ETAPES) + [{"action": "cache.clear", "params": {}}]
    inverse = [ETAPES[1], ETAPES[0], ETAPES[2]]
    timeout30 = copy.deepcopy(ETAPES)
    timeout30[2]["params"]["timeout"] = 30
    autre = copy.deepcopy(PROCEDURE)
    autre["steps"] = autre["steps"][:2]
    nb = T + H
    planifie = ordre(8, action="db.migrate", params={"version": "43"}, duree=H + 1800, deferred=True, not_before=nb)
    planifie_proc = ordre(9, duree=H + 1800, deferred=True, not_before=nb, steps=ETAPES)

    vecteurs = {
        "note": (
            "Lot J : procédures (core.procedure.run, étapes exactes dans le champ signé « steps », empreinte de la procédure de l'agent dans "
            "procedure_sha256) et ordres planifiés (champ signé « not_before », exige deferred: true, fenêtre ≤ 1 h). "
            "Défi = SHA-256(\"kantama/ordre/v1\" ‖ 0x00 ‖ octets). verdicts : décision de l'agent à l'instant « a » ; mode « reception » "
            "(l'ordre arrive) ou « execution » (ordre planifié rejugé à son heure) ; planifie : reçu « scheduled » ; erreur vide = accepté. "
            "« ancien » : un agent d'avant le lot J refuse ces octets (décodage strict). Généré par serveur/outils/vecteurs_ordre_procedure.py ; "
            "seule la clé publique de la passkey est écrite."
        ),
        "agent": AGENT,
        "rp_id": RP_ID,
        "origin": ORIGINE,
        "fenetre_max_s": H,
        "manifeste": MANIFESTE,
        "procedure": {"id": "release", "sha256": sha, "canonique": PROCEDURE},
        "passkey": {"id": identifiant, "alg": -7, "public_key": b64(spki), "label": "vecteur P-256"},
        "cas": [
            cas("procedure", ok, [v(T + 10)], note="trois étapes signées en une fois, exactement celles de la procédure de l'agent"),
            cas("etape_ajoutee", ok, [v(T + 10, "signatures")], transmis=ordre(1, steps=plus), note="une étape ajoutée après la signature : signature invalide"),
            cas("etape_retiree", ok, [v(T + 10, "signatures")], transmis=ordre(1, steps=ETAPES[:2]), note="une étape retirée après la signature : signature invalide"),
            cas("etapes_reordonnees", ok, [v(T + 10, "signatures")], transmis=ordre(1, steps=inverse), note="étapes réordonnées après la signature : signature invalide"),
            cas(
                "reordonnees_signees",
                ordre(2, steps=inverse),
                [v(T + 10, "procedure")],
                note="étapes réordonnées puis signées : ce n'est pas la procédure de l'agent, refusée",
            ),
            cas(
                "parametre_fixe_change",
                ordre(3, steps=timeout30),
                [v(T + 10, "procedure")],
                note="paramètre fixé par la procédure (timeout 120) signé à 30 : refusée",
            ),
            cas(
                "empreinte_autre",
                ordre(4, params={"procedure": "release", "procedure_sha256": empreinte(autre)}, steps=ETAPES),
                [v(T + 10, "procedure")],
                note="empreinte d'une autre version de la procédure : refusée",
            ),
            cas(
                "steps_hors_procedure",
                ordre(5, action="cache.clear", params={}, steps=ETAPES[:1]),
                [v(T + 10, "format")],
                note="« steps » sur une action qui n'est pas une procédure : mal formé",
            ),
            cas(
                "planifie",
                planifie,
                [
                    v(T + 10, planifie=True),
                    v(nb - 1, "planifie", mode="execution"),
                    v(nb, mode="execution"),
                    v(nb + H + 1800, "expire", mode="execution"),
                ],
                note="signé maintenant pour dans une heure : reçu « scheduled » ; rejugé à son heure : rien avant, exécutable à not_before, jamais après expires_at",
            ),
            cas(
                "planifie_rejoue",
                planifie,
                [v(T + 10, planifie=True), v(T + 20, "rejeu")],
                note="le même ordre planifié, transmis deux fois : refusé la seconde fois (registre écrit)",
            ),
            cas(
                "procedure_planifiee",
                planifie_proc,
                [v(T + 10, planifie=True), v(nb + 60, mode="execution")],
                note="une procédure planifiée : gardée, puis exécutable dans sa fenêtre",
            ),
            cas(
                "heure_modifiee",
                planifie,
                [v(T + 10, "signatures")],
                transmis=ordre(8, action="db.migrate", params={"version": "43"}, duree=H + 1800, deferred=True, not_before=T + 1800),
                note="heure avancée après la signature : signature invalide",
            ),
            cas(
                "sans_deferred",
                ordre(10, action="db.migrate", params={"version": "1"}, duree=240, not_before=T + 60),
                [v(T + 10, "planifie")],
                note="not_before sans deferred : refusé",
            ),
            cas(
                "fenetre_trop_longue",
                ordre(11, action="db.migrate", params={"version": "1"}, duree=2 * H + 1, deferred=True, not_before=T + H),
                [v(T + 10, "planifie")],
                note="fenêtre d'exécution de plus d'une heure : refusé",
            ),
            cas(
                "planifie_par_fichier",
                ordre(12, action="db.migrate", params={"version": "1"}, duree=2 * H, deferred=True, not_before=T + H),
                [v(T + 10, "planifie", agent="fichier")],
                note="un ordre planifié ne passe pas par fichier",
            ),
        ],
    }
    SORTIE.write_text(json.dumps(vecteurs, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"écrit : {SORTIE}")


if __name__ == "__main__":
    main()
