"""Retrait d'un projet dont l'agent est révoqué (aucun ordre ne peut plus être exécuté) et retours lus par l'opérateur."""

from __future__ import annotations

import json
import os

import pytest
from conftest import inscrire
from test_connexion import _agent_approuve, _attendre, _ouvrir
from test_surveillance import _inventaire

from outils import AgentFactice, de64

OP = "retours-operateur@exemple.com"


def _confirmer(http, auth, pk, but: str, cible: str) -> dict:
    o = http.post("/v1/confirmations/options", json={"but": but, "cible": cible}, headers=auth)
    assert o.status_code == 200, o.text
    return {"defi_id": o.json()["defi_id"], "credential": pk.signer(de64(o.json()["options"]["challenge"]))}


def _projets(http, auth) -> list[str]:
    return [p["nom"] for p in http.get("/v1/projets", headers=auth).json()]


@pytest.mark.asyncio
async def test_retrait_direct_d_un_projet_sans_agent(serveur, http):
    pk, auth, a = _agent_approuve(http, "retrait-direct")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(json.dumps(_inventaire("vitrine")))
    assert await _attendre(lambda: _projets(http, auth) == ["vitrine"])
    await ws.close()
    rg = http.get("/v1/projets/vitrine/reglages", headers=auth).json()
    assert rg["retrait_direct"] is False and rg["agent"]["statut"] == "approved"
    # Agent actif : le retrait reste l'ordre signé, jamais le raccourci de la console.
    conf = _confirmer(http, auth, pk, "projet.retrait", rg["id"])
    assert http.post("/v1/projets/vitrine/retrait-direct", json={"nom": "vitrine", "confirmation": conf}, headers=auth).status_code == 409

    assert http.post(f"/v1/agents/{a.id}/revocation", headers=auth).status_code == 200
    rg = http.get("/v1/projets/vitrine/reglages", headers=auth).json()
    assert rg["retrait_direct"] is True and rg["agent"]["statut"] == "revoked"
    # Ce qui bloquait : sans agent approuvé, l'ordre core.project.remove ne se prépare pas.
    prep = http.post("/v1/ordres/preparation", json={"projet": "vitrine", "env": "production", "action": "core.project.remove", "params": {}}, headers=auth)
    assert prep.status_code == 409

    url = "/v1/projets/vitrine/retrait-direct"
    assert http.post(url, json={"nom": "Vitrine", "confirmation": _confirmer(http, auth, pk, "projet.retrait", rg["id"])}, headers=auth).status_code == 422
    autre = _confirmer(http, auth, pk, "projet.retrait", "prj_autre")
    assert http.post(url, json={"nom": "vitrine", "confirmation": autre}, headers=auth).status_code == 403
    r = http.post(url, json={"nom": "vitrine", "confirmation": _confirmer(http, auth, pk, "projet.retrait", rg["id"])}, headers=auth)
    assert r.status_code == 200, r.text
    assert _projets(http, auth) == []
    assert http.get("/v1/projets/vitrine/reglages", headers=auth).status_code == 404
    j = http.get("/v1/journal?derniers=5", headers=auth).json()
    assert j[-1]["type"] == "projet.retire" and j[-1]["data"]["sans_agent"] is True and j[-1]["data"]["agent"] == a.id

    # Un NOUVEL agent qui annonce le même projet le fait revenir (réenrôlement d'un serveur).
    b = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    b.id = http.post("/v1/agents/enrolement", json=b.enrolement(code)).json()["agent_id"]
    assert http.post(f"/v1/agents/{b.id}/approbation", json={"fingerprint": b.empreinte}, headers=auth).status_code == 200
    ws = await _ouvrir(serveur, b)
    await ws.recv()
    await ws.send(json.dumps(_inventaire("vitrine")))
    assert await _attendre(lambda: _projets(http, auth) == ["vitrine"])
    await ws.close()
    assert http.get("/v1/projets/vitrine/reglages", headers=auth).json()["retrait_direct"] is False


@pytest.fixture
def operateur_retours(serveur, http):
    from kantama_central.config import reglages

    avant = os.environ.get("KANTAMA_OPERATEURS")
    os.environ["KANTAMA_OPERATEURS"] = f'["{OP}"]'
    reglages.cache_clear()
    _, auth = inscrire(http, "retours-op", OP)
    yield auth
    if avant is None:
        os.environ.pop("KANTAMA_OPERATEURS", None)
    else:
        os.environ["KANTAMA_OPERATEURS"] = avant
    reglages.cache_clear()


def test_retours_lus_par_l_operateur(operateur_retours, http):
    _, client = inscrire(http, "retours-client")
    assert http.post("/v1/retours", json={"texte": "J'arrive pas à supprimer un projet"}, headers=client).status_code == 201
    assert http.get("/v1/operateur/retours", headers=client).status_code == 404  # un client ne lit pas les retours (routes opérateur invisibles)
    v = http.get("/v1/operateur/retours", headers=operateur_retours).json()
    x = next(r for r in v["retours"] if r["espace"] == "retours-client")
    assert x["texte"] == "J'arrive pas à supprimer un projet" and x["nom"] and x["par"]
    assert v["sept_jours"] >= 1
    assert all(r["espace"] == "retours-client" for r in http.get("/v1/operateur/retours?espace=retours-client", headers=operateur_retours).json()["retours"])
