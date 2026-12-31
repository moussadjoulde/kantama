"""Lot 4 : action métier exécutée par l'agent ; le central garde la sortie en direct et inscrit le
résultat signé (code de sortie, durée, lignes). Rien de neuf dans le protocole : mécanisme du lot 3."""

import asyncio
import hashlib
import json
import time

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

from outils import b64, de64

DECL = {
    "id": "payments.reconcile",
    "label": "Relancer la vérification d'un paiement",
    "level": "single",
    "environments": [],
    "params": [{"name": "reference", "type": "string", "required": True, "pattern": "PAY-[0-9]{1,12}", "max_length": 256}],
    "service": "api_payment",
    "command": ["python", "-m", "app.ops.paiements", "reconcile", "--reference", "{reference}"],
}


def resultat(agent, octets: bytes, statut: str, code: int | None, raison=None) -> dict:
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
            "target": "compose api_payment",
            "command": ["python", "-m", "app.ops.paiements", "reconcile", "--reference", o["params"]["reference"]],
            "exit_code": code,
            "duration_ms": 1234,
            "lines": 2,
            "tail": ["rapprochement de PAY-1042", "statut : payé"],
            "started_at": int(time.time()) - 2,
            "finished_at": int(time.time()),
        },
        ensure_ascii=False,
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


async def _projet(serveur, http, espace):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    manifeste = {"project": "cas", "label": "Cas", "sha256": "ef" * 32, "environments": ["production"], "actions": [DECL["id"]], "declarations": [DECL]}
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": manifeste}))
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return pk, auth, a, ws


async def _signer(http, auth, pk, ws, reference):
    o = http.post("/v1/ordres/preparation", json={"projet": "cas", "env": "production", "action": DECL["id"], "params": {"reference": reference}}, headers=auth).json()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).json()["statut"] == "sent"
    recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
    return o, de64(recu["envelope"]["order"])


@pytest.mark.asyncio
async def test_action_metier_sortie_et_code_de_sortie(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "metier")
    o, octets = await _signer(http, auth, pk, ws, "PAY-1042")
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    lignes = [("debut", "compose api_payment · délai 2m0s"), ("sortie", "rapprochement de PAY-1042"), ("erreur", "avertissement : lent"), ("sortie", "statut : payé")]
    for i, (etape, ligne) in enumerate(lignes, 1):
        await ws.send(json.dumps({"type": "execution", "order_id": o["id"], "seq": i, "at": int(time.time() * 1000), "step": etape, "line": ligne}))
    assert await _attendre(lambda: len(http.get(f"/v1/ordres/{o['id']}/execution", headers=auth).json()) == 4)
    assert [x["etape"] for x in http.get(f"/v1/ordres/{o['id']}/execution", headers=auth).json()] == ["debut", "sortie", "erreur", "sortie"]

    await ws.send(json.dumps(resultat(a, octets, "succeeded", 0)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    r = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["resultat"]
    assert r["exit_code"] == 0 and r["duration_ms"] == 1234 and r["lines"] == 2 and r["target"] == "compose api_payment"
    assert r["command"][-1] == "PAY-1042"
    # Les octets signés sont gardés tels quels : la console y relit les dernières lignes.
    assert json.loads(de64(r["octets"]))["tail"] == ["rapprochement de PAY-1042", "statut : payé"]
    ev = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "ordre.execute"]
    assert ev[-1]["data"]["status"] == "succeeded" and ev[-1]["data"]["exit_code"] == 0 and ev[-1]["data"]["action"] == DECL["id"]
    await ws.close()


@pytest.mark.asyncio
async def test_action_metier_echec_et_refus_distincts(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "metier-echec")
    # Échec d'exécution : le reçu dit « accepted », le résultat signé « failed » avec son code.
    o, octets = await _signer(http, auth, pk, ws, "PAY-1043")
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    await ws.send(json.dumps(resultat(a, octets, "failed", 2, "code de sortie 2")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "failed")
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["recu"]["status"] == "accepted" and d["resultat"]["exit_code"] == 2 and d["resultat"]["reason"] == "code de sortie 2"

    # Refus (même action déjà en cours) : reçu « refused », jamais de résultat.
    o2, octets2 = await _signer(http, auth, pk, ws, "PAY-1044")
    await ws.send(json.dumps(a.recu(octets2, "refused", "une exécution de payments.reconcile est déjà en cours en production")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o2['id']}", headers=auth).json()["statut"] == "refused")
    d2 = http.get(f"/v1/ordres/{o2['id']}", headers=auth).json()
    assert d2["resultat"] is None and "déjà en cours" in d2["recu"]["reason"]
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()
