"""Faux serveur DNS local pour les essais du domaine personnalisé (lot E) : JAMAIS de requête vers un vrai DNS.

Il répond en UDP sur 127.0.0.1 aux requêtes TXT, d'après un dictionnaire {nom: [valeurs]} (en mémoire, ou relu à
chaque requête dans un fichier JSON pour le harnais du navigateur). Tout autre nom : NXDOMAIN ; un nom présent
sans valeur : réponse vide (NoAnswer). Le central le joint par KANTAMA_DNS_SERVEURS=["127.0.0.1"] et
KANTAMA_DNS_PORT.

    python outils/faux_dns.py --port 18453 --fichier zones.json
"""

from __future__ import annotations

import argparse
import contextlib
import json
import pathlib
import socket
import threading

import dns.flags
import dns.message
import dns.rcode
import dns.rdataclass
import dns.rdatatype
import dns.rrset


class FauxDNS:
    def __init__(self, port: int = 0, fichier: str | None = None):
        self.enregistrements: dict[str, list[str]] = {}
        self.fichier = pathlib.Path(fichier) if fichier else None
        self.requetes: list[str] = []
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", port))
        self.port = self.sock.getsockname()[1]
        self._fil: threading.Thread | None = None
        self._fin = threading.Event()

    def _table(self) -> dict[str, list[str]]:
        if self.fichier and self.fichier.exists():
            try:
                return {k.lower().rstrip("."): v for k, v in json.loads(self.fichier.read_text(encoding="utf-8")).items()}
            except (ValueError, OSError):
                return {}
        return {k.lower().rstrip("."): v for k, v in self.enregistrements.items()}

    def _repondre(self, donnees: bytes) -> bytes | None:
        try:
            q = dns.message.from_wire(donnees)
        except Exception:
            return None
        rep = dns.message.make_response(q)
        rep.flags |= dns.flags.AA
        if not q.question:
            rep.set_rcode(dns.rcode.FORMERR)
            return rep.to_wire()
        question = q.question[0]
        nom = question.name.to_text().lower().rstrip(".")
        self.requetes.append(nom)
        table = self._table()
        if nom not in table:
            rep.set_rcode(dns.rcode.NXDOMAIN)
        elif question.rdtype == dns.rdatatype.TXT and table[nom]:
            valeurs = [json.dumps(v) for v in table[nom]]
            rep.answer.append(dns.rrset.from_text(question.name, 60, dns.rdataclass.IN, dns.rdatatype.TXT, *valeurs))
        return rep.to_wire()

    def _boucle(self) -> None:
        self.sock.settimeout(0.2)
        while not self._fin.is_set():
            try:
                donnees, adresse = self.sock.recvfrom(4096)
            except TimeoutError:
                continue
            except OSError:
                return
            r = self._repondre(donnees)
            if r:
                self.sock.sendto(r, adresse)

    def demarrer(self) -> FauxDNS:
        self._fil = threading.Thread(target=self._boucle, daemon=True)
        self._fil.start()
        return self

    def arreter(self) -> None:
        self._fin.set()
        if self._fil:
            self._fil.join(timeout=2)
        self.sock.close()


if __name__ == "__main__":
    a = argparse.ArgumentParser(description="Faux serveur DNS (TXT) pour les essais : jamais de vrai DNS.")
    a.add_argument("--port", type=int, required=True)
    a.add_argument("--fichier", required=True, help="JSON {nom: [valeurs TXT]}, relu à chaque requête")
    x = a.parse_args()
    f = FauxDNS(x.port, x.fichier)
    print(f"faux DNS sur 127.0.0.1:{f.port} (UDP), zones : {x.fichier}", flush=True)
    with contextlib.suppress(KeyboardInterrupt):
        f._boucle()
