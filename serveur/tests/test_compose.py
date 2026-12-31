"""Déploiement compose (docs/protocole-central-agent.md §52) : ce que fait le CENTRAL — inventaire « source » nettoyé et
montré au projet, préparation qui n'accepte qu'un commit annoncé par l'agent (jamais fabriqué), services build et
gestes après déploiement du manifeste, retour arrière vers un commit déjà déployé, résultat signé du déploiement
(services, santé, gestes, phase), et sonde « santé Docker » qui ouvre une alerte comme une sonde HTTP.

Vrai central, vraie base ; agents factices Ed25519. Ce que l'AGENT garantit (arbre propre, commit sur la branche, git
reset --keep, docker compose up --no-deps, état sain, gestes, pas de retour seul, dérive) est essayé sur son vrai code
(Go : internal/deploiement/compose_test.go ; avec Docker : internal/central/compose_reel_test.go)."""

import asyncio
import hashlib
import json
import time

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir
from test_surveillance import _alertes, _mesures, _sonde

from kantama_central import compose
from outils import b64, de64

V1, V2, HORS = "1" * 40, "2" * 40, "3" * 40
PARAMS = [
    {"name": "commit", "type": "string", "required": True, "pattern": "[0-9a-f]{40}", "max_length": 40},
    {"name": "services", "type": "string", "required": True, "pattern": "[a-z][a-z0-9_-]*(?:,[a-z][a-z0-9_-]*)*", "max_length": 4096},
    {"name": "after_deploy", "type": "string", "required": False, "pattern": "[a-z][a-z0-9_.]*(?:,[a-z][a-z0-9_.]*)*", "max_length": 1024},
]
DECLARATIONS = [
    {"id": "core.compose.deploy", "label": "Déployer un commit (compose)", "level": "single", "environments": ["production"], "params": PARAMS},
    {"id": "core.compose.rollback", "label": "Revenir à un commit déjà déployé (compose)", "level": "single", "environments": ["production"], "params": PARAMS},
]
SOURCE = {
    "env": "production",
    "path": "/opt/kaloum-shop",
    "remote": "origin",
    "branch": "develop",
    "services": ["api_core", "celery_worker", "web"],
    "after_deploy": ["nginx.reload"],
    "head": {"sha": V1, "subject": "v1", "author": "Ibrahima", "at": 1},
    "on_branch": True,
    "modified": 0,
    "commits": [{"sha": V2, "subject": "v2 : paiements", "author": "Ibrahima", "at": 2}, {"sha": V1, "subject": "v1", "author": "Ibrahima", "at": 1}],
    "fetched_at": int(time.time()),
    "fetch_every": 300,
    "history": [],
    "rollback_targets": [],
    "busy": False,
    "inconnu": "<script>",  # tout champ inattendu est écarté
}


async def _projet(serveur, http, espace, source=SOURCE):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(json.dumps(_inventaire(source)))
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return pk, auth, a, ws


def _inventaire(source):
    return {
        "type": "inventory",
        "services": [],
        "source": source,
        "manifest": {
            "project": "demo",
            "label": "Démo",
            "sha256": "cd" * 32,
            "environments": ["production"],
            "actions": [d["id"] for d in DECLARATIONS],
            "declarations": DECLARATIONS,
        },
    }


def _preparer(http, auth, action, params):
    return http.post("/v1/ordres/preparation", json={"projet": "demo", "env": "production", "action": action, "params": params}, headers=auth)


def _resultat(agent, octets: bytes, statut="succeeded", raison=None, **bilan) -> dict:
    o = json.loads(octets)
    b = {
        "path": "/opt/kaloum-shop",
        "remote": "origin",
        "branch": "develop",
        "commit": o["params"]["commit"],
        "previous": V1,
        "services": o["params"]["services"].split(","),
        "phase": "termine",
        "tree_moved": True,
        "health": [{"service": "api_core", "state": "kaloum-shop-api_core-1 running/healthy", "healthy": True}],
        "after_deploy": [{"action": "nginx.reload", "status": "succeeded"}],
        "duration_ms": 61000,
        **bilan,
    }
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": statut,
            "reason": raison,
            "commit": o["params"]["commit"],
            "duration_ms": 61000,
            "compose": b,
            "started_at": int(time.time()) - 61,
            "finished_at": int(time.time()),
        }
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


@pytest.mark.asyncio
async def test_commits_annonces_preparation_et_resultat(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "compose")
    p = http.get("/v1/projets/demo", headers=auth).json()
    src = p["source"]
    assert src["commits"][0]["sha"] == V2 and src["services"] == ["api_core", "celery_worker", "web"] and src["after_deploy"] == ["nginx.reload"]
    assert "inconnu" not in src and src["head"]["sha"] == V1

    # Le central ne fabrique jamais un SHA : un commit que l'agent n'a pas annoncé, un SHA abrégé ou une branche sont refusés.
    for commit in (HORS, V2[:12], "develop"):
        r = _preparer(http, auth, "core.compose.deploy", {"commit": commit, "services": "api_core", "after_deploy": "nginx.reload"})
        assert r.status_code == 422, r.text
    # Services hors build, gestes absents ou différents : refusés avant toute signature (l'agent les refuserait).
    for services, apres in (("nginx", "nginx.reload"), ("api_core", None), ("api_core", "nginx.restart"), ("", "nginx.reload")):
        params = {"commit": V2, "services": services, **({"after_deploy": apres} if apres else {})}
        assert _preparer(http, auth, "core.compose.deploy", params).status_code == 422
    # Un retour arrière ne vise qu'un commit déjà déployé (aucun encore).
    assert _preparer(http, auth, "core.compose.rollback", {"commit": V1, "services": "api_core", "after_deploy": "nginx.reload"}).status_code == 422

    r = _preparer(http, auth, "core.compose.deploy", {"commit": V2, "services": "api_core,celery_worker", "after_deploy": "nginx.reload"})
    assert r.status_code == 201, r.text
    o = r.json()
    octets = de64(o["octets"])
    signe = json.loads(octets)
    # Ce que l'on signe : le commit COMPLET, les services, les gestes après déploiement.
    assert signe["params"] == {"commit": V2, "services": "api_core,celery_worker", "after_deploy": "nginx.reload"}
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).json()["statut"] == "sent"
    env = json.loads(await asyncio.wait_for(ws.recv(), 5))
    assert de64(env["envelope"]["order"]) == octets
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    for i, (etape, ligne) in enumerate([("source", "arbre propre"), ("build", "#5 DONE"), ("sante", "api_core : running/healthy"), ("gestes", "nginx.reload")], 1):
        await ws.send(json.dumps({"type": "execution", "order_id": o["id"], "seq": i, "at": int(time.time() * 1000), "step": etape, "line": ligne}))
    await ws.send(json.dumps(_resultat(a, octets)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    c = d["resultat"]["compose"]
    assert c["commit"] == V2 and c["previous"] == V1 and c["services"] == ["api_core", "celery_worker"] and c["phase"] == "termine"
    assert c["health"][0]["healthy"] is True and c["after_deploy"][0] == {"action": "nginx.reload", "status": "succeeded", "reason": None}
    assert [x["etape"] for x in http.get(f"/v1/ordres/{o['id']}/execution", headers=auth).json()] == ["source", "build", "sante", "gestes"]
    ev = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "ordre.execute"][-1]
    assert ev["data"]["commit"] == V2 and ev["data"]["services"] == ["api_core", "celery_worker"] and ev["data"]["precedent"] == V1
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True

    # L'agent annonce ensuite l'historique : v1 (trouvé avant) devient une cible de retour arrière.
    apres = {
        **SOURCE,
        "head": {"sha": V2, "subject": "v2 : paiements", "author": "Ibrahima", "at": 2},
        "history": [{"order_id": o["id"], "commit": V2, "previous": V1, "services": ["api_core", "celery_worker"], "status": "succeeded", "phase": "termine", "at": 3}],
        "rollback_targets": [V2, V1],
    }
    await ws.send(json.dumps(_inventaire(apres)))
    assert await _attendre(lambda: http.get("/v1/projets/demo", headers=auth).json()["source"]["rollback_targets"] == [V2, V1])
    r = _preparer(http, auth, "core.compose.rollback", {"commit": V1, "services": "api_core,celery_worker", "after_deploy": "nginx.reload"})
    assert r.status_code == 201, r.text
    await ws.close()


@pytest.mark.asyncio
async def test_echec_apres_reconstruction_et_agent_sans_source(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "compose-echec")
    o = _preparer(http, auth, "core.compose.deploy", {"commit": V2, "services": "api_core", "after_deploy": "nginx.reload"}).json()
    octets = de64(o["octets"])
    http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth)
    await asyncio.wait_for(ws.recv(), 5)
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    raison = "services pas sains : api_core : santé Docker : unhealthy ; l'arbre est sur 222222222222, revenir à 111111111111 se signe depuis la console"
    await ws.send(
        json.dumps(_resultat(a, octets, "failed", raison, phase="sante", after_deploy=[], health=[{"service": "api_core", "state": "unhealthy", "healthy": False}]))
    )
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "failed")
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["resultat"]["compose"]["phase"] == "sante" and d["resultat"]["compose"]["previous"] == V1 and "revenir à" in d["resultat"]["reason"]
    # Règle « exécution en échec » : une alerte, comme pour tout ordre signé en échec.
    assert await _attendre(lambda: any(al["regle"] == "execution" for al in _alertes(http, auth)))

    # Un agent qui n'annonce pas de source (manifeste sans bloc source, ou agent d'avant ce lot) : rien ne se prépare.
    await ws.send(json.dumps(_inventaire(None)))
    assert await _attendre(lambda: http.get("/v1/projets/demo", headers=auth).json()["source"] is None)
    assert _preparer(http, auth, "core.compose.deploy", {"commit": V2, "services": "api_core", "after_deploy": "nginx.reload"}).status_code == 422
    await ws.close()


@pytest.mark.asyncio
async def test_sonde_sante_docker_ouvre_une_alerte(serveur, http):
    """La sonde « santé Docker » (health.docker) arrive comme une sonde HTTP : mêmes règles, même historique."""
    pk, auth, a, ws = await _projet(serveur, http, "compose-sonde")
    docker = {"cle": "docker/api_core", "service": "api_core", "target": "santé Docker · compose api_core"}
    await ws.send(_mesures(_sonde(True, **docker)))
    assert await _attendre(lambda: len(http.get("/v1/projets/demo", headers=auth).json()["sondes"]) == 1)
    for _ in range(3):
        await ws.send(_mesures(_sonde(False, erreur="santé Docker : unhealthy (kaloum-shop-api_core-1)", **docker)))
    assert await _attendre(lambda: len(_alertes(http, auth)) == 1)
    al = _alertes(http, auth)[0]
    assert al["regle"] == "sonde" and "api_core" in al["titre"] and "unhealthy" in al["detail"]
    s = http.get("/v1/projets/demo", headers=auth).json()["sondes"][0]
    assert s["cible"] == "santé Docker · compose api_core" and s["ok"] is False
    await ws.send(_mesures(_sonde(True, **docker)))
    assert await _attendre(lambda: _alertes(http, auth) == [])
    await ws.close()


def test_source_et_bilan_bornes():
    assert compose.source_propre(None) is None and compose.source_propre({"path": 3}) is None
    s = compose.source_propre({**SOURCE, "commits": [{"sha": "x"}, *SOURCE["commits"]], "rollback_targets": ["abc", V1], "services": ["ok", "Pas Bon"]})
    assert [c["sha"] for c in s["commits"]] == [V2, V1] and s["rollback_targets"] == [V1] and s["services"] == ["ok"]
    b = compose.bilan_propre({"commit": "pas un sha", "phase": "inconnue", "health": "x", "services": ["api_core"]})
    assert b["commit"] is None and b["phase"] is None and b["health"] == [] and b["services"] == ["api_core"]
