"""Acteurs factices pour les tests : une passkey logicielle et un agent Ed25519."""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import struct
import time

import cbor2
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

RP_ID = "localhost"
ORIGINE = "http://localhost:3000"


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def de64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


class Passkey:
    """Authentificateur logiciel ES256 : attestation « none », drapeaux UP + UV."""

    def __init__(self, origine: str = ORIGINE, rp_id: str = RP_ID):
        self.cle = ec.generate_private_key(ec.SECP256R1())
        self.id = secrets.token_bytes(16)
        self.origine, self.rp_id, self.compteur = origine, rp_id, 0

    def _cose(self) -> bytes:
        n = self.cle.public_key().public_numbers()
        return cbor2.dumps({1: 2, 3: -7, -1: 1, -2: n.x.to_bytes(32, "big"), -3: n.y.to_bytes(32, "big")})

    def _client(self, type_: str, defi: bytes) -> bytes:
        return json.dumps({"type": type_, "challenge": b64(defi), "origin": self.origine, "crossOrigin": False}).encode()

    def creer(self, options: dict) -> dict:
        defi = de64(options["challenge"])
        rp = hashlib.sha256(self.rp_id.encode()).digest()
        auth = rp + bytes([0x45]) + struct.pack(">I", 0) + bytes(16) + struct.pack(">H", len(self.id)) + self.id + self._cose()
        att = cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth})
        return {
            "id": b64(self.id),
            "rawId": b64(self.id),
            "type": "public-key",
            "response": {"clientDataJSON": b64(self._client("webauthn.create", defi)), "attestationObject": b64(att)},
            "clientExtensionResults": {},
        }

    def signer(self, defi: bytes) -> dict:
        self.compteur += 1
        rp = hashlib.sha256(self.rp_id.encode()).digest()
        auth = rp + bytes([0x05]) + struct.pack(">I", self.compteur)
        client = self._client("webauthn.get", defi)
        sig = self.cle.sign(auth + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return {
            "id": b64(self.id),
            "rawId": b64(self.id),
            "type": "public-key",
            "response": {"clientDataJSON": b64(client), "authenticatorData": b64(auth), "signature": b64(sig)},
            "clientExtensionResults": {},
        }

    def approbation(self, octets_ordre: bytes) -> dict:
        """Approbation d'ordre au format de l'enveloppe (protocole des ordres signés v1)."""
        defi = hashlib.sha256(b"kantama/ordre/v1\x00" + octets_ordre).digest()
        r = self.signer(defi)["response"]
        return {"credential_id": b64(self.id), "authenticator_data": r["authenticatorData"], "client_data_json": r["clientDataJSON"], "signature": r["signature"]}

    def spki(self) -> str:
        return b64(self.cle.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo))


class AgentFactice:
    def __init__(self):
        self.cle = Ed25519PrivateKey.generate()
        self.publique = self.cle.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        self.empreinte = hashlib.sha256(self.publique).digest()[:8].hex()
        self.id: str | None = None

    def signer(self, domaine: bytes, *morceaux: bytes) -> str:
        m = domaine
        for x in morceaux:
            m += b"\x00" + x
        return b64(self.cle.sign(m))

    def enrolement(self, code: str, preuve_code: str | None = None) -> dict:
        return {
            "code": code,
            "public_key": b64(self.publique),
            "fingerprint": self.empreinte,
            "hostname": "cas-prod-2",
            "version": "0.4.2",
            "os": "linux/amd64",
            "proof": self.signer(b"kantama/enrolement/v1", (preuve_code or code).encode(), self.empreinte.encode()),
        }

    def entetes_etat(self, decalage: int = 0) -> dict:
        t = str(int(time.time()) + decalage)
        return {"X-Kantama-Agent-Time": t, "X-Kantama-Agent-Proof": self.signer(b"kantama/enrolement-etat/v1", self.id.encode(), t.encode())}

    def recu(self, octets_ordre: bytes, statut: str = "accepted", raison: str | None = None) -> dict:
        o = json.loads(octets_ordre)
        r = json.dumps(
            {
                "v": 1,
                "order_id": o["id"],
                "order_sha256": hashlib.sha256(octets_ordre).hexdigest(),
                "agent": self.empreinte,
                "status": statut,
                "reason": raison,
                "at": int(time.time()),
            }
        ).encode()
        return {"type": "receipt", "receipt": b64(r), "signature": self.signer(b"kantama/recu/v1", r)}


def ordre(agent: str, action: str = "core.service.restart", duree: int = 120, id_: str | None = None) -> bytes:
    t = int(time.time())
    return json.dumps(
        {
            "v": 1,
            "id": id_ or secrets.token_hex(12),
            "agent": agent,
            "project": "kaloum-shop",
            "env": "production",
            "action": action,
            "params": {"service": "api_payment"},
            "issued_at": t,
            "expires_at": t + duree,
            "nonce": b64(secrets.token_bytes(16)),
        }
    ).encode()
