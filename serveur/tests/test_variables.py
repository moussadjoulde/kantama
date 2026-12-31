"""Lot 5 : variables et secrets chiffrés de bout en bout.

La « console » de ces essais scelle les valeurs comme lib/secrets.ts (ECDH P-256 éphémère, HKDF-SHA256,
AES-256-GCM) pour la clé annoncée par l'agent factice. On vérifie que le central ne garde que la forme
des lots, refuse les lots incohérents, relaie le lot avec son ordre, et surtout qu'APRÈS un parcours
complet, aucune valeur en clair (ni base64, ni hexadécimal) n'apparaît dans la base ni dans les journaux.
"""

import asyncio
import base64
import hashlib
import json
import logging
import secrets
import time

import asyncpg
import pytest
from conftest import BASE_TEST
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from test_connexion import _agent_approuve, _attendre, _ouvrir

from outils import b64, de64

ALG = "P256-HKDF-SHA256-A256GCM"
SECRETS = ["postgres://app:Tr0ub4dor&3@db/prod-unique-7c1e", "jeton-tres-secret-9d2f4a6b8c", "Valeur avec é et 🌍 unique-55aa"]


class CleAgent:
    """Clé d'échange de l'agent factice (P-256) et son annonce signée par l'identité Ed25519."""

    def __init__(self, agent):
        self.prive = ec.generate_private_key(ec.SECP256R1())
        self.publique = self.prive.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
        self.key_id = hashlib.sha256(self.publique).digest()[:8].hex()
        self.octets = json.dumps({"v": 1, "agent": agent.empreinte, "alg": ALG, "key_id": self.key_id, "public_key": b64(self.publique)}, separators=(",", ":")).encode()
        self.message = {"type": "key", "key": b64(self.octets), "signature": agent.signer(b"kantama/cle-chiffrement/v1", self.octets)}

    def ouvrir(self, scelle: bytes, aad: bytes) -> bytes:
        eph = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), scelle[1:66])
        partage = self.prive.exchange(ec.ECDH(), eph)
        cle = HKDF(hashes.SHA256(), 32, scelle[1:66] + self.publique, b"kantama/secret/v1").derive(partage)
        return AESGCM(cle).decrypt(scelle[66:78], scelle[78:], aad)


def aad(agent, projet, env, service, nom) -> bytes:
    return "\x00".join(["kantama/secret/v1", agent, projet, env, service, nom]).encode()


def sceller(publique: bytes, donnees: bytes, valeur: str) -> bytes:
    """Ce que fait le navigateur (lib/secrets.ts)."""
    eph = ec.generate_private_key(ec.SECP256R1())
    eph_pub = eph.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    partage = eph.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), publique))
    cle = HKDF(hashes.SHA256(), 32, eph_pub + publique, b"kantama/secret/v1").derive(partage)
    nonce = secrets.token_bytes(12)
    return b"\x01" + eph_pub + nonce + AESGCM(cle).encrypt(nonce, valeur.encode(), donnees)


def lot(ag, cle: CleAgent, env: str, service: str, base: int, valeurs: dict, retraits=(), **force) -> bytes:
    changes = []
    for nom in sorted([*valeurs, *retraits]):
        if nom in valeurs:
            changes.append({"name": nom, "op": "set", "value": b64(sceller(cle.publique, aad(ag.empreinte, "cas", env, service, nom), valeurs[nom]))})
        else:
            changes.append({"name": nom, "op": "unset"})
    contenu = {"v": 1, "agent": ag.empreinte, "project": "cas", "env": env, "service": service, "key_id": cle.key_id, "base": base, "changes": changes}
    contenu.update(force)
    return json.dumps(contenu, ensure_ascii=False, separators=(",", ":")).encode()


DECL = {
    "id": "core.secrets.apply",
    "label": "Appliquer un lot de variables",
    "level": "single",
    "levels": {"production": "double", "preproduction": "single"},
    "environments": [],
    "params": [
        {"name": "service", "type": "choice", "required": True, "choices": ["web", "worker"]},
        {"name": "batch", "type": "string", "required": True, "pattern": "[0-9a-f]{64}", "max_length": 64},
    ],
}


def inventaire(revision_prep: int = 0) -> dict:
    fichiers = [
        {
            "env": e,
            "service": s,
            "kind": "app",
            "file": f"/var/lib/kantama-agent/variables/{e}/{s}.env",
            "revision": revision_prep if e == "preproduction" and s == "web" else 0,
            "variables": [],
        }
        for e in ("production", "preproduction")
        for s in ("web", "worker")
    ]
    manifeste = {"project": "cas", "label": "Cas", "sha256": "cd" * 32, "environments": ["production", "preproduction"], "actions": [DECL["id"]], "declarations": [DECL]}
    return {"type": "inventory", "services": [], "manifest": manifeste, "variables": fichiers}


def resultat(agent, octets: bytes, noms: list, retraits: list, revision: int) -> dict:
    o = json.loads(octets)
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": "succeeded",
            "service": o["params"]["service"],
            "revision": revision,
            "set": noms,
            "unset": retraits,
            "file": f"/var/lib/kantama-agent/variables/{o['env']}/{o['params']['service']}.env",
            "effect": "redeployed",
            "started_at": int(time.time()) - 1,
            "finished_at": int(time.time()),
        }
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


class Capture(logging.Handler):
    def __init__(self):
        super().__init__(logging.DEBUG)
        self.lignes: list[str] = []

    def emit(self, record):
        try:
            self.lignes.append(self.format(record))
        except Exception:
            self.lignes.append(str(record.msg))


async def _contenu_de_la_base() -> str:
    """Toutes les lignes de toutes les tables, en texte."""
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    try:
        tables = [r["table_name"] for r in await c.fetch("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")]
        morceaux = []
        for t in tables:
            for r in await c.fetch(f'SELECT t::text AS l FROM "{t}" t'):
                morceaux.append(r["l"])
        return "\n".join(morceaux)
    finally:
        await c.close()


def _formes(v: str) -> list[str]:
    b = v.encode()
    return [v, b.hex(), base64.b64encode(b).decode().rstrip("="), b64(b), json.dumps(v)[1:-1]]


@pytest.mark.asyncio
async def test_variables_parcours_et_aucun_clair_au_central(serveur, http):
    capture = Capture()
    racine = logging.getLogger()
    racine.addHandler(capture)
    niveaux = {n: logging.getLogger(n).level for n in ("sqlalchemy.engine", "uvicorn.access", "uvicorn.error", "kantama_central")}
    for n in niveaux:
        logging.getLogger(n).setLevel(logging.INFO)
    try:
        pk, auth, a = _agent_approuve(http, "variables")
        ws = await _ouvrir(serveur, a)
        await ws.recv()

        # Une annonce à la signature invalide est ignorée (et signalée au journal).
        cle = CleAgent(a)
        await ws.send(json.dumps({**cle.message, "signature": a.signer(b"kantama/connexion/v1", cle.octets)}))
        await ws.send(json.dumps(inventaire()))
        assert await _attendre(lambda: http.get("/v1/projets/cas/variables", headers=auth).status_code == 200)
        assert await _attendre(lambda: any(e["type"] == "agent.cle_signature_invalide" for e in http.get("/v1/journal", headers=auth).json()))
        assert http.get("/v1/projets/cas/variables", headers=auth).json()["cle"] is None
        # Sans clé annoncée, aucun lot n'est accepté.
        assert http.post("/v1/projets/cas/variables/lots", json={"env": "preproduction", "service": "web", "lot": b64(b"{}")}, headers=auth).status_code == 409

        await ws.send(json.dumps(cle.message))
        assert await _attendre(lambda: http.get("/v1/projets/cas/variables", headers=auth).json()["cle"] is not None)
        v = http.get("/v1/projets/cas/variables", headers=auth).json()
        # La console reçoit l'annonce TELLE QUELLE et la clé d'identité : elle peut tout revérifier.
        assert v["cle"]["octets"] == b64(cle.octets) and v["cle"]["key_id"] == cle.key_id
        assert hashlib.sha256(de64(v["agent"]["cle_identite"])).digest()[:8].hex() == a.empreinte
        assert v["niveaux"] == {"production": "double", "preproduction": "single"} and v["gere"] is True

        # Lot en préproduction (une signature) : relayé à l'agent AVEC le lot, qui doit avoir l'empreinte signée.
        octets_lot = lot(a, cle, "preproduction", "web", 0, {"DATABASE_URL": SECRETS[0], "API_TOKEN": SECRETS[1], "MESSAGE": SECRETS[2]}, ["ANCIENNE"])
        r = http.post("/v1/projets/cas/variables/lots", json={"env": "preproduction", "service": "web", "lot": b64(octets_lot)}, headers=auth)
        assert r.status_code == 201, r.text
        o = r.json()
        contenu = json.loads(de64(o["octets"]))
        assert contenu["action"] == "core.secrets.apply" and contenu["params"] == {"service": "web", "batch": hashlib.sha256(octets_lot).hexdigest()}
        assert o["requises"] == 1 and o["lot"]["octets"] == b64(octets_lot)
        assert [c["name"] for c in o["lot"]["changements"]] == ["ANCIENNE", "API_TOKEN", "DATABASE_URL", "MESSAGE"]
        assert http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["lot"]["sha256"] == hashlib.sha256(octets_lot).hexdigest()
        signe = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).json()
        assert signe["statut"] == "sent"
        recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
        assert recu["type"] == "order" and recu["attachment"] == b64(octets_lot)
        octets_ordre = de64(recu["envelope"]["order"])
        assert json.loads(octets_ordre)["params"]["batch"] == hashlib.sha256(de64(recu["attachment"])).hexdigest()
        assert set(recu["envelope"]) == {"order", "approvals"}  # le lot reste hors de l'enveloppe signée
        # L'agent factice ouvre bien ce que la « console » a scellé, pour SA variable seulement.
        ch = {c["name"]: c for c in json.loads(de64(recu["attachment"]))["changes"]}
        assert cle.ouvrir(de64(ch["DATABASE_URL"]["value"]), aad(a.empreinte, "cas", "preproduction", "web", "DATABASE_URL")).decode() == SECRETS[0]

        await ws.send(json.dumps(a.recu(octets_ordre, "accepted")))
        await ws.send(json.dumps(resultat(a, octets_ordre, ["API_TOKEN", "DATABASE_URL", "MESSAGE"], ["ANCIENNE"], 1)))
        assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
        await ws.send(json.dumps(inventaire(revision_prep=1)))
        v = http.get("/v1/projets/cas/variables", headers=auth).json()
        noms = {(x["env"], x["service"], x["nom"]): x for x in v["variables"]}
        assert set(noms) == {("preproduction", "web", "API_TOKEN"), ("preproduction", "web", "DATABASE_URL"), ("preproduction", "web", "MESSAGE")}
        assert all(x["version"] == 1 and x["maj_par"] == "Ibrahima D." and x["ordre"] == o["id"] for x in noms.values())
        assert "chiffre" not in json.dumps(v)  # la console n'a même pas besoin des chiffrés
        ev = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "ordre.execute"][-1]
        assert ev["data"]["variables"]["set"] == ["API_TOKEN", "DATABASE_URL", "MESSAGE"] and ev["data"]["variables"]["revision"] == 1

        # Remplacement : version 2, l'ancienne valeur chiffrée disparaît de la base.
        octets2 = lot(a, cle, "preproduction", "web", 1, {"API_TOKEN": "nouveau-jeton-remplace-3e3e"})
        o2 = http.post("/v1/projets/cas/variables/lots", json={"env": "preproduction", "service": "web", "lot": b64(octets2)}, headers=auth).json()
        http.post(f"/v1/ordres/{o2['id']}/approbations", json={"credential": pk.signer(de64(o2["defi"]))}, headers=auth)
        recu2 = json.loads(await asyncio.wait_for(ws.recv(), 5))
        o2b = de64(recu2["envelope"]["order"])
        await ws.send(json.dumps(a.recu(o2b, "accepted")))
        await ws.send(json.dumps(resultat(a, o2b, ["API_TOKEN"], [], 2)))
        assert await _attendre(lambda: http.get(f"/v1/ordres/{o2['id']}", headers=auth).json()["statut"] == "succeeded")
        api = next(x for x in http.get("/v1/projets/cas/variables", headers=auth).json()["variables"] if x["nom"] == "API_TOKEN")
        assert api["version"] == 2

        # Production : deux appareils exigés.
        octets3 = lot(a, cle, "production", "worker", 0, {"WORKER_SECRET": "secret-de-production-77ab"})
        o3 = http.post("/v1/projets/cas/variables/lots", json={"env": "production", "service": "worker", "lot": b64(octets3)}, headers=auth).json()
        assert o3["requises"] == 2 and o3["niveau"] == "double"
        assert http.post(f"/v1/ordres/{o3['id']}/abandon", headers=auth).status_code == 200

        # Aucune valeur en clair (ni encodée) dans TOUTE la base, ni dans les journaux du central.
        base = await _contenu_de_la_base()
        journaux = "\n".join(capture.lignes)
        assert "sqlalchemy" in journaux.lower() or "INSERT" in journaux  # la capture a bien vu passer des requêtes
        for valeur in [*SECRETS, "nouveau-jeton-remplace-3e3e", "secret-de-production-77ab"]:
            for forme in _formes(valeur):
                assert forme not in base, f"valeur trouvée en base : {valeur!r} ({forme!r})"
                assert forme not in journaux, f"valeur trouvée dans les journaux : {valeur!r}"
        # Le journal chaîné ne garde que des noms : il reste intact.
        assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
        await ws.close()
    finally:
        racine.removeHandler(capture)
        for n, niv in niveaux.items():
            logging.getLogger(n).setLevel(niv)


@pytest.mark.asyncio
async def test_lots_refuses_par_le_central(serveur, http):
    pk, auth, a = _agent_approuve(http, "variables-refus")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    cle = CleAgent(a)
    await ws.send(json.dumps(cle.message))
    await ws.send(json.dumps(inventaire()))
    assert await _attendre(
        lambda: http.get("/v1/projets/cas/variables", headers=auth).status_code == 200 and http.get("/v1/projets/cas/variables", headers=auth).json()["cle"]
    )

    def deposer(octets: bytes, env="preproduction", service="web"):
        return http.post("/v1/projets/cas/variables/lots", json={"env": env, "service": service, "lot": b64(octets)}, headers=auth)

    bon = {"A": "valeur-quelconque"}
    assert deposer(lot(a, cle, "preproduction", "web", 0, bon, agent="0000000000000000")).status_code == 422  # autre agent
    assert deposer(lot(a, cle, "preproduction", "web", 0, bon, key_id="0000000000000000")).status_code == 422  # autre clé
    assert deposer(lot(a, cle, "production", "web", 0, bon)).status_code == 422  # lot pour la production déposé en préproduction
    assert deposer(lot(a, cle, "preproduction", "web", 0, bon), service="inconnu").status_code == 422
    assert deposer(lot(a, cle, "preproduction", "web", 5, bon)).status_code == 409  # révision dépassée
    assert deposer(lot(a, cle, "preproduction", "web", 0, {"KANTAMA_ORDRE": "x" * 8})).status_code == 422
    assert deposer(lot(a, cle, "preproduction", "web", 0, {}, ["A"], changes=[{"name": "A", "op": "set", "value": b64(b"clair")}])).status_code == 422  # pas un chiffré
    doublon = lot(a, cle, "preproduction", "web", 0, bon).replace(b'"v":1,', b'"v":1,"v":1,', 1)
    assert deposer(doublon).status_code == 422
    # La préparation générique refuse core.secrets.apply : un ordre sans son lot ne servirait à rien.
    r = http.post(
        "/v1/ordres/preparation",
        json={"projet": "cas", "env": "preproduction", "action": "core.secrets.apply", "params": {"service": "web", "batch": "ab" * 32}},
        headers=auth,
    )
    assert r.status_code == 422
    assert deposer(lot(a, cle, "preproduction", "web", 0, bon)).status_code == 201
    await ws.close()
