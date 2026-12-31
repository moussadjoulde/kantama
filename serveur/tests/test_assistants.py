"""Lot 6 : serveur MCP. Un VRAI client MCP (SDK officiel `mcp`, 2.3.0) contre le vrai central d'essai.

Ce qu'on prouve :
  - initialisation dans les deux époques du protocole (poignée de main 2025-11-25 et 2026-07-28 sans état),
    liste des outils, appels en lecture compacts et sans secret ;
  - préparation d'un ordre : brouillon qui attend une signature humaine, signalé « assistant » ;
    l'humain le signe par passkey, l'agent répond, le client lit le reçu et le résultat signés ;
  - aucun chemin vers la signature : ni outil, ni import, ni accès à l'API de la console avec ce jeton ;
  - refus : sans jeton, jeton inconnu, jeton de session, révoqué, expiré, portée insuffisante, Origin ;
  - limites de débit et de brouillons ; chaque appel au journal chaîné, sans la valeur du jeton.
"""

from __future__ import annotations

import ast
import asyncio
import contextlib
import hashlib
import inspect
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import asyncpg
import httpx
import httpx2
import pytest
from conftest import BASE_TEST
from mcp import Client, StdioServerParameters
from mcp.client.streamable_http import streamable_http_client
from test_connexion import _attendre
from test_ordres import _projet_pret

from outils import b64, de64

OUTILS_LECTURE = {
    "lister_projets",
    "lister_agents",
    "voir_projet",
    "lister_deploiements",
    "lister_alertes",
    "lister_erreurs",
    "lister_sauvegardes",
    "lire_journal",
    "lister_ordres",
    "voir_ordre",
}
INITIALISER = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "essai", "version": "1"}},
}
ENTETES_MCP = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}


@contextlib.asynccontextmanager
async def client_mcp(serveur: str, jeton: str, mode: str = "auto"):
    """Client MCP du SDK officiel, jeton dans l'en-tête Authorization (comme Claude Code `--header`)."""
    async with (
        httpx2.AsyncClient(headers={"Authorization": f"Bearer {jeton}"}, timeout=15) as h,
        Client(streamable_http_client(f"http://{serveur}/mcp", http_client=h), mode=mode, cache=None) as c,
    ):
        yield c


def creer_jeton(http, auth, portee="preparation", nom="Claude Code", duree_j=30) -> dict:
    r = http.post("/v1/assistants", json={"nom": nom, "portee": portee, "duree_j": duree_j}, headers=auth)
    assert r.status_code == 201, r.text
    return r.json()


async def appeler(c: Client, outil: str, args: dict | None = None):
    r = await c.call_tool(outil, args or {})
    texte = r.content[0].text if r.content else ""
    return r.is_error, (texte if r.is_error else json.loads(texte))


def resultat_signe(agent, octets: bytes) -> dict:
    o = json.loads(octets)
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": "succeeded",
            "target": "compose api_core",
            "exit_code": 0,
            "duration_ms": 812,
            "lines": 2,
            "tail": ["redémarrage de api_core", "jeton=sk_live_abcdefghijklmnop prêt"],
            "started_at": int(time.time()) - 1,
            "finished_at": int(time.time()),
        },
        ensure_ascii=False,
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


# ── Jetons gérés depuis la console ─────────────────────────────────────────
@pytest.mark.asyncio
async def test_jetons_crees_montres_une_fois_et_revoques(serveur, http):
    _, auth, _, ws = await _projet_pret(serveur, http, "mcp-jetons")
    j = creer_jeton(http, auth, portee="lecture", nom="Claude Desktop")
    assert j["jeton"].startswith("kmcp_") and len(j["jeton"]) == 48 and j["debut"] == j["jeton"][:11]
    assert j["url"].endswith("/mcp") and j["portee"] == "lecture" and j["etat"] == "actif"
    assert j["expire_le"] - j["cree_le"] == 30 * 86400
    liste = http.get("/v1/assistants", headers=auth).json()
    assert [x["id"] for x in liste["jetons"]] == [j["id"]] and "jeton" not in liste["jetons"][0]
    assert j["jeton"] not in json.dumps(liste)  # jamais rendu une seconde fois
    assert http.post("/v1/assistants", json={"nom": "x", "portee": "lecture", "duree_j": 3650}, headers=auth).status_code == 422
    assert http.post("/v1/assistants", json={"nom": "x", "portee": "signature", "duree_j": 30}, headers=auth).status_code == 422
    assert httpx.post(f"http://{serveur}/v1/assistants", json={"nom": "x", "portee": "lecture"}).status_code == 401  # session requise

    async with client_mcp(serveur, j["jeton"]) as c:
        assert (await appeler(c, "lister_projets"))[0] is False
    assert http.post(f"/v1/assistants/{j['id']}/revocation", headers=auth).json()["etat"] == "revoque"
    assert http.post(f"/v1/assistants/{j['id']}/revocation", headers=auth).status_code == 409
    r = httpx.post(f"http://{serveur}/mcp", json=INITIALISER, headers={**ENTETES_MCP, "Authorization": f"Bearer {j['jeton']}"})
    assert r.status_code == 401 and "révoqué" in r.json()["error"]["message"] and r.headers["www-authenticate"].startswith("Bearer")
    with pytest.raises(BaseException):  # noqa: B017 — le client du SDK échoue dès l'ouverture
        async with client_mcp(serveur, j["jeton"]):
            pass

    evenements = http.get("/v1/journal", headers=auth).json()
    types = [e["type"] for e in evenements]
    assert "assistant.jeton_cree" in types and "assistant.jeton_revoque" in types and "assistant.refus" in types
    assert j["jeton"] not in json.dumps(evenements) and j["jeton"][5:] not in json.dumps(evenements)
    await ws.close()


# ── Lecture, dans les deux époques du protocole ────────────────────────────
@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["legacy", "auto"])
async def test_client_mcp_lecture(serveur, http, mode):
    _, auth, a, ws = await _projet_pret(serveur, http, f"mcp-lecture-{mode}")
    j = creer_jeton(http, auth, portee="lecture")
    async with client_mcp(serveur, j["jeton"], mode) as c:
        # Initialisation : poignée de main 2025-11-25 (legacy) ou 2026-07-28 sans état (auto).
        assert c.protocol_version == ("2025-11-25" if mode == "legacy" else "2026-07-28")
        assert c.server_info.name == "Kantama" and "passkey" in (c.instructions or "")
        outils = {t.name: t for t in (await c.list_tools()).tools}
        assert set(outils) == OUTILS_LECTURE | {"preparer_ordre"}
        assert all(outils[n].annotations.read_only_hint for n in OUTILS_LECTURE) and outils["preparer_ordre"].annotations.read_only_hint is False
        assert not any(m in n for n in outils for m in ("sign", "approu", "approv", "transm", "relai", "secret", "variable"))

        err, projets = await appeler(c, "lister_projets")
        assert not err and projets == [
            {"nom": "kaloum-shop", "libelle": "KALOUM-SHOP", "environnements": ["staging", "production"],
                "agent": projets[0]["agent"], "alertes_actives": 0, "actions": 3}
        ]
        assert projets[0]["agent"]["en_ligne"] is True and projets[0]["agent"]["statut"] == "approved"
        err, p = await appeler(c, "voir_projet", {"projet": "kaloum-shop"})
        assert not err and {d["id"]: d["niveau"] for d in p["actions"]} == {"core.service.restart": "single", "escrow.release": "double", "payments.reconcile": "single"}
        reconcile = next(d for d in p["actions"] if d["id"] == "payments.reconcile")
        assert reconcile["params"] == [{"name": "reference", "type": "string", "required": True, "pattern": "PAY-[0-9]{6}"}]
        err, agents = await appeler(c, "lister_agents")
        assert not err and agents[0]["empreinte"] == a.empreinte and agents[0]["en_ligne"] is True
        for outil, args in (
            ("lister_deploiements", {"projet": "kaloum-shop"}),
            ("lister_alertes", {}),
            ("lister_erreurs", {"projet": "kaloum-shop"}),
            ("lister_sauvegardes", {}),
            ("lister_sauvegardes", {"projet": "kaloum-shop"}),
            ("lister_ordres", {}),
        ):
            err, rep = await appeler(c, outil, args)
            assert not err, (outil, rep)
        err, journal = await appeler(c, "lire_journal", {"type": "assistant.", "derniers": 5})
        assert not err and {e["type"] for e in journal["evenements"]} <= {"assistant.jeton_cree", "assistant.appel"}
        assert journal["evenements"][-1]["data"]["outil"] == "lister_ordres"

        # Projet inconnu, paramètre hors liste : erreur d'outil lisible, pas d'exception du serveur.
        err, msg = await appeler(c, "voir_projet", {"projet": "inconnu"})
        assert err and "Projet inconnu" in msg
        err, msg = await appeler(c, "lister_alertes", {"etat": "toutes"})
        assert err and "etat" in msg
    await ws.close()


# ── Préparation par un assistant, signature humaine, résultat signé ────────
@pytest.mark.asyncio
async def test_preparation_signature_humaine_et_resultat(serveur, http):
    pk, auth, a, ws = await _projet_pret(serveur, http, "mcp-preparation")
    j = creer_jeton(http, auth, nom="Claude Code · portable")
    async with client_mcp(serveur, j["jeton"]) as c:
        err, prep = await appeler(c, "preparer_ordre", {"projet": "kaloum-shop", "env": "production",
            "action": "core.service.restart", "params": {"service": "api_core"}})
        assert not err, prep
        oid = prep["ordre"]
        assert prep["lien"] == f"http://localhost:3000/a-signer?ordre={oid}" and prep["statut"].startswith("draft")
        assert prep["resume"] == {
            "action": "core.service.restart",
            "libelle": "Redémarrer un service",
            "projet": "kaloum-shop",
            "env": "production",
            "params": {"service": "api_core"},
            "signatures_requises": 1,
        }

        # Côté console : un brouillon ordinaire, signalé comme préparé par l'assistant (nom du jeton).
        o = http.get(f"/v1/ordres/{oid}", headers=auth).json()
        assert o["statut"] == "draft" and o["signees"] == 0 and o["assistant"] == {"jeton": j["id"], "nom": "Claude Code · portable"}
        contenu = json.loads(de64(o["octets"]))
        assert set(contenu) == {"v", "id", "agent", "project", "env", "action", "params", "issued_at", "expires_at", "nonce"}  # aucun champ « assistant » signé
        assert [x["id"] for x in http.get("/v1/ordres?statut=draft", headers=auth).json()] == [oid]
        with contextlib.suppress(asyncio.TimeoutError):  # rien n'a été transmis à l'agent
            m = json.loads(await asyncio.wait_for(ws.recv(), 0.5))
            assert m["type"] != "order"

        err, vu = await appeler(c, "voir_ordre", {"ordre_id": oid})
        assert not err and vu["statut"] == "draft" and vu["signatures"] == "0/1" and vu["assistant"] == "Claude Code · portable"

        # L'humain relit et signe par passkey (session de la console) : l'ordre part vers l'agent.
        r = http.post(f"/v1/ordres/{oid}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth)
        assert r.status_code == 200 and r.json()["statut"] == "sent"
        recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
        assert recu["type"] == "order" and recu["envelope"]["order"] == o["octets"]
        octets = de64(o["octets"])
        await ws.send(json.dumps(a.recu(octets, "accepted")))
        await ws.send(json.dumps(resultat_signe(a, octets)))
        assert await _attendre(lambda: http.get(f"/v1/ordres/{oid}", headers=auth).json()["statut"] == "succeeded")

        err, vu = await appeler(c, "voir_ordre", {"ordre_id": oid})
        assert not err and vu["statut"] == "succeeded" and vu["recu_agent"]["statut"] == "accepted" and vu["signataires"] == ["PC HP"]
        res = vu["resultat"]
        assert res["signe_par_agent"] and res["code_de_sortie"] == 0 and res["statut"] == "succeeded" and res["lignes"] == 2
        assert res["dernieres_lignes"][0] == "redémarrage de api_core" and "sk_live_abcdefghijklmnop" not in json.dumps(vu)  # masqué

    ev = http.get("/v1/journal", headers=auth).json()
    prepa = next(e for e in ev if e["type"] == "ordre.prepare")
    assert prepa["data"]["assistant"] == j["id"]
    appel = next(e for e in ev if e["type"] == "assistant.appel" and e["data"]["outil"] == "preparer_ordre")
    assert appel["data"] == {"jeton": j["id"], "nom": "Claude Code · portable", "outil": "preparer_ordre", "par": prepa["data"]["par"], "ok": True, "ordre": oid}
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    assert j["jeton"] not in json.dumps(ev)
    liste = http.get("/v1/assistants", headers=auth).json()["jetons"][0]
    assert liste["ordres_prepares"] == 1 and liste["appels"] == 3 and liste["utilise_le"] is not None
    await ws.close()


# ── Aucun chemin vers la signature ─────────────────────────────────────────
@pytest.mark.asyncio
async def test_aucun_chemin_vers_la_signature(serveur, http):
    pk, auth, a, ws = await _projet_pret(serveur, http, "mcp-sans-signature")
    j = creer_jeton(http, auth)
    mcp_auth = {"Authorization": f"Bearer {j['jeton']}"}

    # 1. Le module du serveur MCP n'importe ni la vérification des passkeys, ni le relais vers les agents.
    from kantama_central import assistants

    arbre = ast.parse(inspect.getsource(assistants))
    imports = [n for n in ast.walk(arbre) if isinstance(n, ast.Import | ast.ImportFrom)]
    importes = {a.name for n in imports for a in n.names} | {n.module or "" for n in imports if isinstance(n, ast.ImportFrom)}
    utilises = {n.attr for n in ast.walk(arbre) if isinstance(n, ast.Attribute)} | {n.id for n in ast.walk(arbre) if isinstance(n, ast.Name)}
    for interdit in ("passkeys", "relais", "transmettre", "approuver", "verifier_connexion", "Approbation", "envoyer", "_enveloppe", "Passkey"):
        assert interdit not in importes and interdit not in utilises, interdit
    assert "approbations" not in {n.value for n in ast.walk(arbre) if isinstance(n, ast.Constant) and isinstance(n.value, str)}

    async with client_mcp(serveur, j["jeton"]) as c:
        # 2. Aucun outil ne signe, n'approuve ni ne transmet ; un nom inventé est refusé.
        noms = {t.name for t in (await c.list_tools()).tools}
        assert noms == OUTILS_LECTURE | {"preparer_ordre"}
        err, msg = await appeler(c, "approuver_ordre", {"ordre_id": "x"})
        assert err
        # 3. Glisser des « approbations » dans les paramètres : refusé comme paramètre inconnu.
        err, msg = await appeler(
            c, "preparer_ordre", {"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core", "approvals": [{}]}}
        )
        assert err and "approvals" in msg
        err, prep = await appeler(c, "preparer_ordre", {"projet": "kaloum-shop", "env": "production",
            "action": "core.service.restart", "params": {"service": "api_core"}})
        assert not err
    oid = prep["ordre"]

    # 4. Le jeton MCP n'ouvre pas l'API de la console : ni approbation, ni préparation, ni lecture.
    o = http.get(f"/v1/ordres/{oid}", headers=auth).json()
    assertion = {"credential": pk.signer(de64(o["defi"]))}
    assert http.post(f"/v1/ordres/{oid}/approbations", json=assertion, headers=mcp_auth).status_code == 401
    assert http.post("/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "core.service.restart"}, headers=mcp_auth).status_code == 401
    assert http.get("/v1/ordres", headers=mcp_auth).status_code == 401
    assert http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": {"order": o["octets"], "approvals": []}}, headers=mcp_auth).status_code == 401
    # 5. Le point MCP ne relaie aucune méthode inconnue (ni « approbation » JSON-RPC détournée).
    r = httpx.post(
        f"http://{serveur}/mcp",
        json={"jsonrpc": "2.0", "id": 9, "method": "ordres/approbations", "params": {"ordre": oid, "credential": assertion["credential"]}},
        headers={**ENTETES_MCP, **mcp_auth, "MCP-Protocol-Version": "2025-11-25"},
    )
    assert "error" in r.json() and r.json()["error"]["code"] == -32601
    # L'ordre attend toujours une signature : rien n'est parti vers l'agent.
    o = http.get(f"/v1/ordres/{oid}", headers=auth).json()
    assert o["statut"] == "draft" and o["signees"] == 0
    with contextlib.suppress(asyncio.TimeoutError):
        m = json.loads(await asyncio.wait_for(ws.recv(), 0.5))
        assert m["type"] != "order"
    await ws.close()


# ── Refus ──────────────────────────────────────────────────────────────────
@pytest.mark.asyncio
async def test_refus_sans_jeton_inconnu_session_expire_portee_origine(serveur, http):
    _, auth, _, ws = await _projet_pret(serveur, http, "mcp-refus")
    url = f"http://{serveur}/mcp"
    assert httpx.post(url, json=INITIALISER, headers=ENTETES_MCP).status_code == 401
    assert httpx.post(url, json=INITIALISER, headers={**ENTETES_MCP, "Authorization": "Bearer kmcp_" + "A" * 43}).status_code == 401
    session = auth["Authorization"].split()[1]  # le jeton de session de la console n'ouvre pas /mcp
    assert httpx.post(url, json=INITIALISER, headers={**ENTETES_MCP, "Authorization": f"Bearer {session}"}).status_code == 401
    assert httpx.post(url, json=INITIALISER, headers={**ENTETES_MCP, "Cookie": f"kantama_session={session}"}).status_code == 401
    with pytest.raises(BaseException):  # noqa: B017
        async with client_mcp(serveur, "kmcp_inconnu"):
            pass

    lecture = creer_jeton(http, auth, portee="lecture", nom="lecture seule")
    ok = {**ENTETES_MCP, "Authorization": f"Bearer {lecture['jeton']}"}
    assert httpx.post(url, json=INITIALISER, headers=ok).status_code == 200
    # Origin présent et non autorisé : 403 (protection DNS-rebinding de la spécification).
    assert httpx.post(url, json=INITIALISER, headers={**ok, "Origin": "https://malveillant.example"}).status_code == 403

    # Portée insuffisante : l'outil répond par une erreur, tracée au journal, aucun ordre créé.
    async with client_mcp(serveur, lecture["jeton"]) as c:
        err, msg = await appeler(c, "preparer_ordre", {"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}})
        assert err and "Portée insuffisante" in msg
    assert http.get("/v1/ordres", headers=auth).json() == []
    refus = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "assistant.appel" and e["data"]["ok"] is False]
    assert refus[-1]["data"]["outil"] == "preparer_ordre" and "Portée insuffisante" in refus[-1]["data"]["raison"]

    # Jeton expiré (échéance passée en base) : refusé, tracé.
    expire = creer_jeton(http, auth, portee="preparation", nom="expiré")
    cx = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    await cx.execute("UPDATE jetons_mcp SET expire_le = $1 WHERE id = $2", int(time.time()) - 1, expire["id"])
    await cx.close()
    r = httpx.post(url, json=INITIALISER, headers={**ENTETES_MCP, "Authorization": f"Bearer {expire['jeton']}"})
    assert r.status_code == 401 and "expiré" in r.json()["error"]["message"]
    assert next(x for x in http.get("/v1/assistants", headers=auth).json()["jetons"] if x["id"] == expire["id"])["etat"] == "expire"
    assert any(e["type"] == "assistant.refus" and e["data"]["jeton"] == expire["id"] for e in http.get("/v1/journal", headers=auth).json())
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()


# ── Limites ────────────────────────────────────────────────────────────────
@pytest.mark.asyncio
async def test_limites_de_brouillons_et_de_debit(serveur, http):
    # conftest : 3 brouillons en attente au plus par jeton, 4 préparations par minute.
    _, auth, _, ws = await _projet_pret(serveur, http, "mcp-limites")
    j = creer_jeton(http, auth)
    args = {"projet": "kaloum-shop", "env": "staging", "action": "core.service.restart", "params": {"service": "api_core"}}
    async with client_mcp(serveur, j["jeton"]) as c:
        ids = []
        for _ in range(3):
            err, prep = await appeler(c, "preparer_ordre", args)
            assert not err, prep
            ids.append(prep["ordre"])
        err, msg = await appeler(c, "preparer_ordre", args)
        assert err and "attendent déjà une signature" in msg
        for oid in ids:  # un humain abandonne les brouillons
            assert http.post(f"/v1/ordres/{oid}/abandon", headers=auth).status_code == 200
        err, msg = await appeler(c, "preparer_ordre", args)  # 4e préparation de la minute : acceptée
        assert not err
        err, msg = await appeler(c, "preparer_ordre", args)  # 5e : limite de débit
        assert err and "par minute" in msg
        # Les lectures restent possibles.
        assert (await appeler(c, "lister_ordres", {"statut": "draft"}))[0] is False
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()


# ── Pont stdio (clients de bureau qui ne lancent que des serveurs locaux) ──
@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["legacy", "auto"])
async def test_pont_stdio(serveur, http, mode):
    _, auth, _, ws = await _projet_pret(serveur, http, f"mcp-pont-{mode}")
    j = creer_jeton(http, auth, nom="Bureau · pont stdio")
    pont = str(Path(__file__).resolve().parent.parent / "outils" / "pont_mcp.py")
    params = StdioServerParameters(command=sys.executable, args=[pont, f"http://{serveur}/mcp"], env={**os.environ, "KANTAMA_MCP_JETON": j["jeton"]})
    async with Client(params, mode=mode, cache=None) as c:
        assert c.protocol_version == ("2025-11-25" if mode == "legacy" else "2026-07-28")
        assert {t.name for t in (await c.list_tools()).tools} == OUTILS_LECTURE | {"preparer_ordre"}
        err, projets = await appeler(c, "lister_projets")
        assert not err and projets[0]["nom"] == "kaloum-shop"
        err, prep = await appeler(c, "preparer_ordre", {"projet": "kaloum-shop", "env": "staging", "action": "core.service.restart", "params": {"service": "api_core"}})
        assert not err and http.get(f"/v1/ordres/{prep['ordre']}", headers=auth).json()["assistant"]["nom"] == "Bureau · pont stdio"
        err, msg = await appeler(c, "voir_projet", {"projet": "inconnu"})
        assert err and "Projet inconnu" in msg
    # Jeton absent de l'environnement : le pont refuse de démarrer, sans rien envoyer.
    sans_jeton = {k: v for k, v in os.environ.items() if k != "KANTAMA_MCP_JETON"}
    r = subprocess.run([sys.executable, pont, f"http://{serveur}/mcp"], env=sans_jeton, capture_output=True, timeout=20)
    assert r.returncode == 2
    await ws.close()
