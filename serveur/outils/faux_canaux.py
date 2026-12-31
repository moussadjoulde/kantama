"""Faux services de notification pour les essais du lot N4 : Telegram (Bot API), Slack et Discord (webhooks entrants) et un
webhook générique, sur la boucle locale. Chaque requête reçue est gardée (chemin, en-têtes, corps) pour être relue."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class FauxCanaux:
    def __init__(self) -> None:
        self.recus: list[dict] = []
        self.statut = 200
        moi = self

        class Gestion(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                n = int(self.headers.get("Content-Length") or 0)
                corps = self.rfile.read(n)
                try:
                    donnees = json.loads(corps)
                except ValueError:
                    donnees = None
                moi.recus.append({"chemin": self.path, "entetes": dict(self.headers), "corps": corps, "json": donnees})
                self.send_response(moi.statut)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok": true}')

            def log_message(self, *a):
                pass

        self.serveur = ThreadingHTTPServer(("127.0.0.1", 0), Gestion)
        self.port = self.serveur.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"

    def demarrer(self) -> FauxCanaux:
        threading.Thread(target=self.serveur.serve_forever, daemon=True).start()
        return self
