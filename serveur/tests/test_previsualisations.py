"""Lot 3b : prévisualisations par branche. Le central les affiche (inventaire), prépare les ordres
core.preview.deploy / core.preview.remove, garde le résultat signé et inscrit au journal les avis
signés de l'agent (prévisualisation retirée à son échéance)."""

import asyncio
import hashlib
import json
import time

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

from outils import b64, de64

SHA_A = "c" * 40
MOTIF_BRANCHE = r"[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*(?:/[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)*"
SERVICE = {"name": "service", "type": "choice", "required": True, "choices": ["web"]}
BRANCHE = {"name": "branch", "type": "string", "required": True, "pattern": MOTIF_BRANCHE, "max_length": 200}
DECL_PV = {
    "id": "core.preview.deploy",
    "label": "Prévisualiser une branche",
    "level": "single",
    "environments": ["preproduction"],
    "params": [SERVICE, BRANCHE, {"name": "commit", "type": "string", "required": True, "pattern": "[0-9a-f]{40}", "max_length": 40}],
}
DECL_RETRAIT = {"id": "core.preview.remove", "label": "Retirer une prévisualisation", "level": "single", "environments": ["preproduction"], "params": [SERVICE, BRANCHE]}
PREVISUS = [
    {
        "env": "preproduction",
        "service": "web",
        "production_branch": "main",
        "host": "{branch}.preview.demo.test",
        "max": 3,
        "ttl": 259200,
        "tls": False,
        "branches": [{"name": "feature/nouvelle-page", "sha": SHA_A, "author": "Ibrahima", "at": 3, "subject": "nouvelle page"}],
        "online": [],
    }
]


async def _projet(serveur, http, espace):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "deployments": [],
                "previews": PREVISUS,
                "manifest": {
                    "project": "demo",
                    "label": "Démo",
                    "sha256": "cd" * 32,
                    "environments": ["production", "preproduction"],
                    "actions": ["core.preview.deploy", "core.preview.remove"],
                    "declarations": [DECL_PV, DECL_RETRAIT],
                },
            }
        )
    )
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return pk, auth, a, ws


def _preparer(http, auth, action, params, env="preproduction"):
    return http.post("/v1/ordres/preparation", json={"projet": "demo", "env": env, "action": action, "params": params}, headers=auth)


def _resultat(agent, octets: bytes, **champs) -> dict:
    o = json.loads(octets)
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": "succeeded",
            "started_at": int(time.time()) - 3,
            "finished_at": int(time.time()),
            **champs,
        }
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


def _avis(agent_, domaine=b"kantama/avis/v1", **champs) -> dict:
    a = json.dumps(
        {
            "v": 1,
            "agent": agent_.empreinte,
            "kind": "preview.expired",
            "project": "demo",
            "env": "preproduction",
            "service": "web",
            "branch": "feature/nouvelle-page",
            "commit": SHA_A,
            "host": "feature-nouvelle-page.preview.demo.test",
            "expires_at": int(time.time()) - 1,
            "at": int(time.time()),
            **champs,
        }
    ).encode()
    return {"type": "notice", "notice": b64(a), "signature": agent_.signer(domaine, a)}


@pytest.mark.asyncio
async def test_previsualisation_preparee_executee_et_journalisee(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "previsu")
    p = http.get("/v1/projets/demo", headers=auth).json()
    assert p["previsualisations"][0]["branches"][0]["name"] == "feature/nouvelle-page" and p["previsualisations"][0]["max"] == 3

    # Refusés avant signature : branche de production, noms que git interpréterait, mauvais environnement.
    for mauvaise in ("main", "a..b", "-x", "x.lock", "a/b.lock", "HEAD", "a b", "a@{1}"):
        r = _preparer(http, auth, "core.preview.deploy", {"service": "web", "branch": mauvaise, "commit": SHA_A})
        assert r.status_code == 422, mauvaise
    assert "production" in _preparer(http, auth, "core.preview.deploy", {"service": "web", "branch": "main", "commit": SHA_A}).json()["detail"]["message"]
    assert _preparer(http, auth, "core.preview.deploy", {"service": "web", "branch": "feature/x", "commit": SHA_A}, env="production").status_code == 422
    assert _preparer(http, auth, "core.preview.deploy", {"service": "web", "branch": "feature/x", "commit": "abc1234"}).status_code == 422

    # Ordre signé : la branche ET le commit sont dans les octets signés.
    o = _preparer(http, auth, "core.preview.deploy", {"service": "web", "branch": "feature/nouvelle-page", "commit": SHA_A})
    assert o.status_code == 201, o.text
    o = o.json()
    contenu = json.loads(de64(o["octets"]))
    assert contenu["params"] == {"service": "web", "branch": "feature/nouvelle-page", "commit": SHA_A} and contenu["env"] == "preproduction"
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).json()["statut"] == "sent"
    octets = de64(json.loads(await asyncio.wait_for(ws.recv(), 5))["envelope"]["order"])
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    hote = "feature-nouvelle-page.preview.demo.test"
    await ws.send(
        json.dumps(_resultat(a, octets, commit=SHA_A, branch="feature/nouvelle-page", host=hote, expires_at=int(time.time()) + 259200, image_id="sha256:" + "3" * 64))
    )
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    res = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["resultat"]
    assert res["branch"] == "feature/nouvelle-page" and res["host"] == hote and res["expires_at"] > time.time()
    ev = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "ordre.execute"][-1]
    assert ev["data"]["branch"] == "feature/nouvelle-page" and ev["data"]["host"] == hote and ev["data"]["action"] == "core.preview.deploy"

    # Retrait : préparé sans commit ; un échec signé (limite, branche absente…) est gardé tel quel.
    o = _preparer(http, auth, "core.preview.remove", {"service": "web", "branch": "essai"}).json()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).json()["statut"] == "sent"
    octets = de64(json.loads(await asyncio.wait_for(ws.recv(), 5))["envelope"]["order"])
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    await ws.send(json.dumps(_resultat(a, octets, status="failed", reason="déploiement refusé : aucune prévisualisation de la branche essai en ligne", branch="essai")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "failed")
    assert "aucune prévisualisation" in http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["resultat"]["reason"]
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()


@pytest.mark.asyncio
async def test_avis_d_echeance_signe(serveur, http):
    _, auth, a, ws = await _projet(serveur, http, "echeance")

    def types():
        return [e["type"] for e in http.get("/v1/journal", headers=auth).json()]

    # Signé sous le domaine des résultats : refusé, rien d'inscrit comme échéance.
    await ws.send(json.dumps(_avis(a, domaine=b"kantama/resultat/v1")))
    assert await _attendre(lambda: "avis.signature_invalide" in types())
    # Type inconnu, ou attribué à un autre agent : incohérent.
    await ws.send(json.dumps(_avis(a, kind="preview.deleted_everything")))
    await ws.send(json.dumps(_avis(a, agent="0" * 16)))
    assert await _attendre(lambda: types().count("avis.incoherent") == 2)
    assert "previsualisation.expiree" not in types()
    # Avis valide : inscrit au journal chaîné, avec la branche, le commit et l'adresse.
    await ws.send(json.dumps(_avis(a)))
    assert await _attendre(lambda: "previsualisation.expiree" in types())
    ev = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "previsualisation.expiree"][0]
    assert ev["data"]["branch"] == "feature/nouvelle-page" and ev["data"]["commit"] == SHA_A and ev["data"]["host"].startswith("feature-nouvelle-page.")
    assert len(ev["data"]["avis_sha256"]) == 64
    # L'inventaire suivant (sans la prévisualisation) remplace l'affichage.
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()
