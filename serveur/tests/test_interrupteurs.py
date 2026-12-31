"""Lot N3 : interrupteurs signés (§55, D327 à D333) — ce que fait le CENTRAL : inventaire « switches » nettoyé et montré,
préparation de core.switch.set qui refuse ce que l'agent refuserait, résultat signé nettoyé. Ce que l'AGENT garantit (lecture
de l'état, témoin créé ou retiré sans suivre de lien, état relu, refus d'un agent ancien) est essayé sur son code Go
(internal/central/interrupteurs_test.go, internal/ordre/interrupteur_test.go)."""

import json

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

from kantama_central import interrupteurs

DECLARATION = {
    "id": "core.switch.set",
    "label": "Basculer un interrupteur",
    "level": "single",
    "environments": [],
    "params": [
        {"name": "switch", "type": "choice", "required": True, "choices": ["maintenance", "paiements"]},
        {"name": "state", "type": "choice", "required": True, "choices": ["on", "off"]},
    ],
}
SWITCHES = [
    {
        "id": "maintenance",
        "label": "Site en maintenance",
        "environments": ["production"],
        "kind": "file",
        "target": "/var/lib/kaloumshop-urgence/maintenance",
        "state": "off",
        "at": 1,
    },
    {
        "id": "paiements",
        "label": "Paiements coupés",
        "environments": ["production"],
        "kind": "file",
        "target": "/var/lib/kaloumshop-urgence/paiements",
        "state": "peut-être",
        "error": "x" * 900,
        "secret": "<script>",
    },
]


def _inventaire(switches=SWITCHES):
    return {
        "type": "inventory",
        "services": [],
        "switches": switches,
        "manifest": {
            "project": "demo",
            "label": "Démo",
            "sha256": "ef" * 32,
            "environments": ["production", "preproduction"],
            "actions": ["core.switch.set"],
            "declarations": [DECLARATION],
        },
    }


async def _projet(serveur, http, espace, switches=SWITCHES):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(json.dumps(_inventaire(switches)))
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return pk, auth, a, ws


def test_nettoyage():
    x = interrupteurs.propres(SWITCHES)
    assert x[0]["state"] == "off" and x[1]["state"] == "inconnu" and len(x[1]["error"]) == 300 and "secret" not in x[1]
    assert interrupteurs.propres(None) is None and interrupteurs.propres([{"label": "sans id"}]) == []
    b = interrupteurs.bilan_propre({"id": "maintenance", "wanted": "on", "before": "off", "after": "on", "gesture": "fichier créé : /x", "autre": 1})
    assert b == {"id": "maintenance", "wanted": "on", "before": "off", "after": "on", "gesture": "fichier créé : /x", "read_error": None}
    assert interrupteurs.bilan_propre({"wanted": "peut-être"})["wanted"] is None


@pytest.mark.asyncio
async def test_vue_et_preparation(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "interrupteurs")
    v = http.get("/v1/projets/demo/interrupteurs", headers=auth).json()
    assert v["pris_en_charge"] is True and v["droit"] is True and [x["id"] for x in v["interrupteurs"]] == ["maintenance", "paiements"]
    assert v["interrupteurs"][0]["state"] == "off" and v["interrupteurs"][1]["state"] == "inconnu"

    def preparer(env, params):
        return http.post("/v1/ordres/preparation", json={"projet": "demo", "env": env, "action": "core.switch.set", "params": params}, headers=auth)

    # Environnement où l'interrupteur ne se bascule pas, état hors liste : refusés avant toute signature.
    r = preparer("preproduction", {"switch": "maintenance", "state": "on"})
    assert r.status_code == 422 and r.json()["detail"]["champ"] == "switch" and "production seulement" in r.json()["detail"]["message"]
    assert preparer("production", {"switch": "maintenance", "state": "demi"}).status_code == 422
    assert preparer("production", {"switch": "inconnu", "state": "on"}).status_code == 422
    r = preparer("production", {"switch": "maintenance", "state": "on"})
    assert r.status_code == 201, r.text
    o = http.get(f"/v1/ordres/{r.json()['id']}", headers=auth).json()
    assert o["action"] == "core.switch.set" and o["statut"] == "draft"
    await ws.close()


@pytest.mark.asyncio
async def test_agent_sans_interrupteur(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "interrupteurs-ancien", switches=None)
    v = http.get("/v1/projets/demo/interrupteurs", headers=auth).json()
    assert v["interrupteurs"] == []
    await ws.close()
