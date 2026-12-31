"""Petit client MCP en ligne de commande (SDK officiel `mcp`), pour les essais de bout en bout.

    KANTAMA_MCP_JETON=kmcp_… python outils/client_mcp.py URL outils
    KANTAMA_MCP_JETON=kmcp_… python outils/client_mcp.py URL appel NOM_OUTIL '{"arg": …}'

Écrit sur stdout une ligne JSON : {"ok": true, "protocole": …, "resultat": …} ou {"ok": false, "erreur": …}.
Utilisé par console/outils/assistants_navigateur.mjs (le navigateur signe, ce client prépare et relit).
"""

from __future__ import annotations

import asyncio
import json
import os
import sys

import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client


async def principal(url: str, commande: str, args: list[str]) -> dict:
    entetes = {"Authorization": f"Bearer {os.environ['KANTAMA_MCP_JETON']}"}
    async with (
        httpx2.AsyncClient(headers=entetes, timeout=20) as h,
        Client(streamable_http_client(url, http_client=h), cache=None) as c,
    ):
        if commande == "outils":
            return {"ok": True, "protocole": c.protocol_version, "resultat": sorted(t.name for t in (await c.list_tools()).tools)}
        r = await c.call_tool(args[0], json.loads(args[1]) if len(args) > 1 else {})
        texte = r.content[0].text if r.content else ""
        if r.is_error:
            return {"ok": False, "protocole": c.protocol_version, "erreur": texte}
        return {"ok": True, "protocole": c.protocol_version, "resultat": json.loads(texte)}


def main() -> int:
    if len(sys.argv) < 3 or "KANTAMA_MCP_JETON" not in os.environ:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        sortie = asyncio.run(principal(sys.argv[1], sys.argv[2], sys.argv[3:]))
    except BaseException as e:  # connexion refusée (401…) : le SDK lève un groupe d'exceptions
        while isinstance(e, BaseExceptionGroup) and e.exceptions:
            e = e.exceptions[0]
        sortie = {"ok": False, "erreur": f"{type(e).__name__}: {e}"[:500]}
    sys.stdout.buffer.write(json.dumps(sortie, ensure_ascii=False).encode() + b"\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
