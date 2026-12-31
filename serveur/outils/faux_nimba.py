"""Faux serveur Nimba (SMS) pour les essais du lot H : JAMAIS de vrai SMS, jamais de vraie clé.

Il imite ce que le central utilise de l'API Nimba (authentification Basic `service_id:secret`) :
  - `POST /v1/messages {sender_name, to: [..], message}` → 201 `{messageid}` ;
  - `POST /v1/verifications {to, sender_name, code_length, message}` → 201 `{verificationid, code}` (code tiré ici) ;
  - `GET /v1/accounts` → `{sms_balance}`.
Il refuse (401) une mauvaise authentification, (400) un expéditeur de plus de 11 caractères ou avec un tiret, un
numéro qui n'est pas en chiffres. Chaque SMS « envoyé » est gardé en mémoire (`envois`) et lisible par
`GET /_essai/envois` (essais navigateur) ; `POST /_essai/panne {"statut": 500}` fait échouer les envois suivants.

En processus pour `pytest`, en ligne de commande pour le navigateur :
  python outils/faux_nimba.py --port 18491 --service-id ID --secret SECRET
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

EXPEDITEUR = re.compile(r"^[A-Za-z0-9 ]{1,11}$")


class FauxNimba:
    def __init__(self, port: int = 0, service_id: str = "", secret: str = "", hote: str = "127.0.0.1"):
        self.service_id = service_id or "sid_" + secrets.token_hex(6)
        self.secret = secret or secrets.token_urlsafe(24)
        self.serveur = ThreadingHTTPServer((hote, port), _Gestion)
        self.serveur.faux = self  # type: ignore[attr-defined]
        self.port = self.serveur.server_address[1]
        self.url = f"http://{hote}:{self.port}"
        self.envois: list[dict] = []
        self.panne: int | None = None
        self.solde = 100
        self._verrou = threading.Lock()

    def demarrer(self) -> FauxNimba:
        threading.Thread(target=self.serveur.serve_forever, daemon=True).start()
        return self

    def arreter(self) -> None:
        self.serveur.shutdown()

    def vider(self) -> None:
        with self._verrou:
            self.envois.clear()
            self.panne = None


class _Gestion(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    @property
    def faux(self) -> FauxNimba:
        return self.server.faux  # type: ignore[attr-defined]

    def _json(self, statut: int, corps: dict) -> None:
        d = json.dumps(corps).encode()
        self.send_response(statut)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(d)))
        self.end_headers()
        self.wfile.write(d)

    def _auth(self) -> bool:
        attendu = "Basic " + base64.b64encode(f"{self.faux.service_id}:{self.faux.secret}".encode()).decode()
        if self.headers.get("Authorization") != attendu:
            self._json(401, {"detail": "Informations d'authentification non valides."})
            return False
        return True

    def _corps(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        try:
            d = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            d = None
        return d if isinstance(d, dict) else {}

    def do_GET(self):
        if self.path == "/_essai/envois":
            with self.faux._verrou:
                return self._json(200, {"envois": list(self.faux.envois)})
        if not self._auth():
            return
        if self.path == "/v1/accounts":
            return self._json(200, {"sms_balance": self.faux.solde})
        self._json(404, {"detail": "introuvable"})

    def do_POST(self):
        if self.path == "/_essai/panne":
            self.faux.panne = self._corps().get("statut")
            return self._json(200, {"panne": self.faux.panne})
        if self.path == "/_essai/vider":
            self.faux.vider()
            return self._json(200, {})
        if not self._auth():
            return
        d = self._corps()
        if not EXPEDITEUR.match(str(d.get("sender_name", ""))):
            return self._json(400, {"sender_name": ["Sender Name invalide pour le canal sms"]})
        if self.faux.panne:
            return self._json(int(self.faux.panne), {"detail": "panne simulée"})
        if self.path == "/v1/messages":
            to = d.get("to")
            if not isinstance(to, list) or not to or not all(isinstance(x, str) and x.isdigit() for x in to) or not isinstance(d.get("message"), str):
                return self._json(400, {"detail": "to (liste de numéros) et message attendus"})
            ident = secrets.token_hex(8)
            with self.faux._verrou:
                for x in to:
                    self.faux.envois.append({"id": ident, "genre": "message", "to": x, "message": d["message"], "sender_name": d["sender_name"]})
                self.faux.solde -= len(to)
            return self._json(201, {"messageid": ident, "url": f"/v1/messages/{ident}"})
        if self.path == "/v1/verifications":
            to = d.get("to")
            longueur = d.get("code_length", 4)
            if not isinstance(to, str) or not to.isdigit() or not isinstance(longueur, int) or not 4 <= longueur <= 8:
                return self._json(400, {"detail": "to (numéro) et code_length attendus"})
            code = f"{secrets.randbelow(10**longueur):0{longueur}d}"
            message = str(d.get("message") or "Votre code : <1234>").replace("<1234>", code)
            ident = secrets.token_hex(8)
            with self.faux._verrou:
                self.faux.envois.append({"id": ident, "genre": "verification", "to": to, "message": message, "code": code, "sender_name": d["sender_name"]})
                self.faux.solde -= 1
            return self._json(201, {"verificationid": ident, "code": code, "message_cost": 1})
        self._json(404, {"detail": "introuvable"})


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--port", type=int, default=18491)
    p.add_argument("--service-id", default="")
    p.add_argument("--secret", default="")
    a = p.parse_args()
    faux = FauxNimba(a.port, a.service_id, a.secret)
    print(f"faux Nimba sur {faux.url}", flush=True)
    faux.serveur.serve_forever()
