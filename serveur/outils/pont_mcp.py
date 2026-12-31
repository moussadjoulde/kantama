"""Pont stdio → serveur MCP de Kantama, pour les clients de bureau qui ne lancent que des serveurs stdio.

Claude Code parle directement au point HTTP (`claude mcp add --transport http … --header …`). D'autres clients
de bureau ne savent que lancer une commande locale et lui parler sur son entrée et sa sortie standard : ce
fichier, sans aucune dépendance (bibliothèque standard de Python 3.10+), relaie chaque message JSON-RPC reçu
sur stdin vers `POST <url>` avec le jeton, et écrit la réponse sur stdout. Il ne garde rien et ne décide rien.

    KANTAMA_MCP_JETON=kmcp_… python pont_mcp.py https://central.exemple.com/mcp

Le jeton est lu dans l'environnement (jamais en argument : il serait visible dans la liste des processus).
"""

from __future__ import annotations

import base64
import json
import os
import sys
import urllib.error
import urllib.request

CLE_VERSION = "io.modelcontextprotocol/protocolVersion"
AVEC_NOM = ("tools/call", "resources/read", "prompts/get")


def _valeur_entete(v: str) -> str:
    """Spécification 2026-07-28 : une valeur non ASCII imprimable passe en base64 « =?base64?…?= »."""
    if v and all(0x20 <= ord(c) <= 0x7E for c in v) and v == v.strip() and not (v.startswith("=?base64?") and v.endswith("?=")):
        return v
    return "=?base64?" + base64.b64encode(v.encode()).decode() + "?="


class Pont:
    def __init__(self, url: str, jeton: str) -> None:
        self.url, self.jeton = url, jeton
        self.version_poignee: str | None = None  # version négociée par `initialize` (époque 2025)

    def entetes(self, m: dict) -> dict[str, str]:
        h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": f"Bearer {self.jeton}"}
        params = m.get("params") if isinstance(m.get("params"), dict) else {}
        meta = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
        version = meta.get(CLE_VERSION) or self.version_poignee
        if version:
            h["MCP-Protocol-Version"] = str(version)
        if "method" in m:
            h["Mcp-Method"] = _valeur_entete(str(m["method"]))
            nom = params.get("name") or params.get("uri")
            if m["method"] in AVEC_NOM and isinstance(nom, str):
                h["Mcp-Name"] = _valeur_entete(nom)
        return h

    def relayer(self, ligne: str) -> list[dict]:
        try:
            m = json.loads(ligne)
        except json.JSONDecodeError:
            return [{"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "JSON illisible"}}]
        if not isinstance(m, dict):
            return [{"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "un message à la fois"}}]
        req = urllib.request.Request(self.url, data=json.dumps(m).encode(), headers=self.entetes(m), method="POST")
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                corps, sorte = r.read(), r.headers.get("Content-Type", "")
        except urllib.error.HTTPError as e:  # 4xx/5xx : on rend l'erreur JSON-RPC du central à la requête
            corps, sorte = e.read(), e.headers.get("Content-Type", "")
            if "id" not in m:
                return []
            try:
                err = json.loads(corps).get("error") or {}
            except (json.JSONDecodeError, AttributeError):
                err = {}
            return [
                {
                    "jsonrpc": "2.0",
                    "id": m["id"],
                    "error": {"code": err.get("code", -32000), "message": err.get("message") or f"HTTP {e.code}", **({"data": err["data"]} if "data" in err else {})},
                }
            ]
        except (urllib.error.URLError, TimeoutError) as e:
            return [{"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32000, "message": f"central injoignable : {e}"}}] if "id" in m else []
        if not corps:
            return []  # notification acceptée (202)
        sortie = []
        if "text/event-stream" in sorte:
            for bloc in corps.decode().split("\n\n"):
                donnees = "\n".join(x[5:].lstrip() for x in bloc.splitlines() if x.startswith("data:"))
                if donnees:
                    sortie.append(json.loads(donnees))
        else:
            sortie.append(json.loads(corps))
        for x in sortie:  # mémorise la version négociée par la poignée de main
            if m.get("method") == "initialize" and isinstance(x.get("result"), dict):
                self.version_poignee = x["result"].get("protocolVersion")
        return sortie


def main() -> int:
    if len(sys.argv) != 2 or not os.environ.get("KANTAMA_MCP_JETON"):
        print("usage : KANTAMA_MCP_JETON=kmcp_… python pont_mcp.py URL_DU_POINT_MCP", file=sys.stderr)
        return 2
    pont = Pont(sys.argv[1], os.environ["KANTAMA_MCP_JETON"])
    # Octets UTF-8 des deux côtés (sous Windows, le texte de la console n'est pas UTF-8 par défaut).
    for brut in sys.stdin.buffer:
        ligne = brut.decode("utf-8", "replace")
        if not ligne.strip():
            continue
        for reponse in pont.relayer(ligne):
            sys.stdout.buffer.write(json.dumps(reponse, ensure_ascii=False).encode() + b"\n")
            sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
