"""Lot N12 : procédures proposées par les alertes (§64, D386 à D389) — lien règle → procédure réservé aux gestionnaires, procédure
déclarée exigée, motif sur le titre (le plus précis l'emporte), proposition sur les alertes actives seulement, procédure retirée du
manifeste plus jamais proposée, rien de lancé (aucun ordre créé)."""

import json

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

PROCEDURES = [
    {"id": "redemarrer-api", "label": "Redémarrer les trois API", "environments": ["production"], "sha256": "a" * 64, "steps": []},
    {"id": "relancer-nginx", "label": "Relancer nginx", "environments": ["production"], "sha256": "b" * 64, "steps": []},
]


def _inventaire(procedures):
    return json.dumps(
        {
            "type": "inventory",
            "services": [],
            "procedures": procedures,
            "manifest": {"project": "demo", "label": "Démo", "sha256": "ab" * 32, "environments": ["production"], "declarations": []},
        }
    )


@pytest.mark.asyncio
async def test_procedure_proposee(serveur, http):
    pk, auth, a = _agent_approuve(http, "runbooks")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(_inventaire(PROCEDURES))
    assert await _attendre(lambda: http.get("/v1/runbooks", headers=auth).json()["procedures"].get("demo"))
    v = http.get("/v1/runbooks", headers=auth).json()
    assert [p["id"] for p in v["procedures"]["demo"]] == ["redemarrer-api", "relancer-nginx"] and "dns" in v["regles"] and v["gestionnaire"]
    # Refus : règle inconnue, procédure non déclarée, projet inconnu.
    assert http.post("/v1/runbooks", json={"projet": "demo", "regle": "pirate", "procedure": "redemarrer-api"}, headers=auth).status_code == 422
    assert http.post("/v1/runbooks", json={"projet": "demo", "regle": "dns", "procedure": "inconnue"}, headers=auth).status_code == 422
    assert http.post("/v1/runbooks", json={"projet": "autre", "regle": "dns", "procedure": "redemarrer-api"}, headers=auth).status_code == 422
    general = http.post("/v1/runbooks", json={"projet": "demo", "regle": "dns", "procedure": "redemarrer-api"}, headers=auth)
    precis = http.post("/v1/runbooks", json={"projet": "demo", "regle": "dns", "motif": "MX", "procedure": "relancer-nginx"}, headers=auth)
    assert general.status_code == 201 and precis.status_code == 201 and precis.json()["label"] == "Relancer nginx"
    # Deux alertes dns : celle dont le titre porte « MX » propose la procédure la plus précise.
    mx = {"name": "kaloumshop.example", "type": "MX", "mode": "expect", "expected": ["a.mx"], "values": [], "ok": False, "missing": ["a.mx"]}
    aa = {"name": "kaloumshop.example", "type": "A", "mode": "within", "expected": ["10.0.0.0/8"], "values": ["5.5.5.5"], "ok": False, "extra": ["5.5.5.5"]}
    await ws.send(json.dumps({"type": "dns_report", "report": {"at": 1, "records": [mx, aa]}}))

    def alertes():
        return {x["titre"]: x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == "dns"}

    assert await _attendre(lambda: len(alertes()) == 2)
    al = alertes()
    assert al["DNS kaloumshop.example MX différent de l'attente"]["procedure_proposee"]["procedure"] == "relancer-nginx"
    assert al["DNS kaloumshop.example A différent de l'attente"]["procedure_proposee"] == {
        "runbook": general.json()["id"],
        "projet": "demo",
        "procedure": "redemarrer-api",
        "label": "Redémarrer les trois API",
    }
    # Rien n'a été lancé : aucun ordre.
    assert http.get("/v1/ordres", headers=auth).json() == []
    # La procédure précise sort du manifeste : plus proposée ; la générale prend le relais.
    await ws.send(_inventaire(PROCEDURES[:1]))
    assert await _attendre(lambda: alertes()["DNS kaloumshop.example MX différent de l'attente"]["procedure_proposee"]["procedure"] == "redemarrer-api")
    assert next(x for x in http.get("/v1/runbooks", headers=auth).json()["runbooks"] if x["procedure"] == "relancer-nginx")["annoncee"] is False
    assert http.delete(f"/v1/runbooks/{general.json()['id']}", headers=auth).status_code == 204
    assert await _attendre(lambda: alertes()["DNS kaloumshop.example A différent de l'attente"]["procedure_proposee"] is None)
    types = [e["type"] for e in http.get("/v1/journal?derniers=100", headers=auth).json() if e["type"].startswith("runbook.")]
    assert types.count("runbook.cree") == 2 and types.count("runbook.retire") == 1
    await ws.close()
