"""Lot 3 : déploiement exécuté par l'agent ; le central garde le déroulé et vérifie le résultat signé."""

import asyncio
import hashlib
import json
import time

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

from outils import b64, de64

SHA_V2 = "b" * 40
DECL_DEPLOY = {
    "id": "core.deploy",
    "label": "Déployer un commit",
    "level": "single",
    "environments": [],
    "params": [
        {"name": "service", "type": "choice", "required": True, "choices": ["web"]},
        {"name": "commit", "type": "string", "required": True, "pattern": "[0-9a-f]{40}", "max_length": 40},
    ],
}
DECL_ROLLBACK = {
    "id": "core.rollback",
    "label": "Revenir à la version précédente",
    "level": "single",
    "environments": [],
    "params": [{"name": "service", "type": "choice", "required": True, "choices": ["web"]}],
}
DEPLOIEMENTS = [
    {
        "env": "production",
        "service": "web",
        "branch": "main",
        "hosts": ["demo.exemple.com"],
        "port": 8080,
        "current": {"commit": "a" * 40, "image": "kantama/demo-web:aaaaaaaaaaaa", "image_id": "sha256:" + "1" * 64, "conteneur": "kantama-demo-web-a", "at": 1},
        "previous": None,
        "commits": [{"sha": SHA_V2, "author": "Ibrahima", "at": 2, "subject": "deuxième version"}, {"sha": "a" * 40,
            "author": "Ibrahima", "at": 1, "subject": "première"}],
    }
]


def resultat(agent, octets: bytes, statut="succeeded", raison=None, domaine=b"kantama/resultat/v1") -> dict:
    o = json.loads(octets)
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": statut,
            "reason": raison,
            "commit": o["params"].get("commit"),
            "image": "kantama/demo-web:bbbbbbbbbbbb",
            "image_id": "sha256:" + "2" * 64,
            "started_at": int(time.time()) - 3,
            "finished_at": int(time.time()),
        }
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(domaine, r)}


async def _projet(serveur, http, espace):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "deployments": DEPLOIEMENTS,
                "manifest": {
                    "project": "demo",
                    "label": "Démo",
                    "sha256": "cd" * 32,
                    "environments": ["production"],
                    "actions": ["core.deploy", "core.rollback"],
                    "declarations": [DECL_DEPLOY, DECL_ROLLBACK],
                },
            }
        )
    )
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return pk, auth, a, ws


async def _signer_et_recevoir(http, auth, pk, ws, action, params):
    o = http.post("/v1/ordres/preparation", json={"projet": "demo", "env": "production", "action": action, "params": params}, headers=auth).json()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).json()["statut"] == "sent"
    recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
    return o, de64(recu["envelope"]["order"])


@pytest.mark.asyncio
async def test_deploiement_deroule_et_resultat_signe(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "deploie")
    p = http.get("/v1/projets/demo", headers=auth).json()
    assert p["deploiements"][0]["current"]["commit"] == "a" * 40 and p["deploiements"][0]["commits"][0]["sha"] == SHA_V2

    # Un SHA abrégé ou une branche ne se signent pas.
    for mauvais in ("main", "bbbbbbb"):
        r = http.post(
            "/v1/ordres/preparation", json={"projet": "demo", "env": "production", "action": "core.deploy", "params": {"service": "web", "commit": mauvais}}, headers=auth
        )
        assert r.status_code == 422

    o, octets = await _signer_et_recevoir(http, auth, pk, ws, "core.deploy", {"service": "web", "commit": SHA_V2})
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    for i, (etape, ligne) in enumerate([("source", "commit bbbbbbbbbbbb vérifié sur main"), ("build", "#5 DONE 0.4s"), ("bascule", "en ligne")], 1):
        await ws.send(json.dumps({"type": "execution", "order_id": o["id"], "seq": i, "at": int(time.time() * 1000), "step": etape, "line": ligne}))
    assert await _attendre(lambda: len(http.get(f"/v1/ordres/{o['id']}/execution", headers=auth).json()) == 3)
    lignes = http.get(f"/v1/ordres/{o['id']}/execution", headers=auth).json()
    assert [x["etape"] for x in lignes] == ["source", "build", "bascule"]
    assert http.get(f"/v1/ordres/{o['id']}/execution?apres={lignes[0]['id']}", headers=auth).json()[0]["etape"] == "build"

    await ws.send(json.dumps(resultat(a, octets)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["resultat"]["commit"] == SHA_V2 and d["resultat"]["image_id"].startswith("sha256:")
    # Un reçu rejoué ensuite n'efface pas le résultat.
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    await asyncio.sleep(0.4)
    assert http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded"
    # Une fois l'ordre clos, plus aucune ligne n'est acceptée.
    await ws.send(json.dumps({"type": "execution", "order_id": o["id"], "seq": 9, "at": 1, "step": "x", "line": "trop tard"}))
    await asyncio.sleep(0.3)
    assert len(http.get(f"/v1/ordres/{o['id']}/execution", headers=auth).json()) == 3

    ev = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "ordre.execute"]
    assert ev and ev[-1]["data"]["status"] == "succeeded" and ev[-1]["data"]["commit"] == SHA_V2
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()


@pytest.mark.asyncio
async def test_resultat_falsifie_ou_echec(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "deploie-faux")
    o, octets = await _signer_et_recevoir(http, auth, pk, ws, "core.rollback", {"service": "web"})
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    # Signé sous un autre domaine (celui des reçus) : refusé, l'ordre ne bouge pas.
    await ws.send(json.dumps(resultat(a, octets, domaine=b"kantama/recu/v1")))
    assert await _attendre(lambda: any(e["type"] == "resultat.signature_invalide" for e in http.get("/v1/journal", headers=auth).json()))
    assert http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "accepted"
    # Échec réel signé : gardé tel quel, avec sa raison.
    await ws.send(json.dumps(resultat(a, octets, "failed", "aucune version précédente de web en production")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "failed")
    assert "aucune version précédente" in http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["resultat"]["reason"]
    await ws.close()


@pytest.mark.asyncio
async def test_actualiser_demande_un_inventaire(serveur, http):
    _, auth, _, ws = await _projet(serveur, http, "actualise")
    assert http.post("/v1/projets/demo/actualiser", headers=auth).status_code == 202
    assert json.loads(await asyncio.wait_for(ws.recv(), 5)) == {"type": "refresh"}
    await ws.close()
    assert await _attendre(lambda: http.post("/v1/projets/demo/actualiser", headers=auth).status_code == 409)
    assert http.post("/v1/projets/inconnu/actualiser", headers=auth).status_code == 404
