"""Lot N11 : tableaux enregistrés (§63, D381 à D385) — séries proposées = celles que le central garde déjà (relevés de l'hôte
reçus de l'agent), panneau refusé s'il vise une série non gardée, limite de la formule (3 en Solo, 402 ; modifier et retirer
restent permis), données en 60 cases sans valeur inventée, journal."""

import asyncio

import asyncpg
import pytest
from conftest import BASE_TEST
from test_connexion import _agent_approuve, _attendre, _ouvrir
from test_hote import _host, _metrics


@pytest.mark.asyncio
async def test_tableaux(serveur, http):
    pk, auth, a = _agent_approuve(http, "tableaux")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    import json

    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "manifest": {"project": "demo", "label": "Démo", "sha256": "ab" * 32, "environments": ["production"], "declarations": []},
            }
        )
    )
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    await ws.send(_metrics(_host(cpu=12.5, mem=40.0)))
    assert await _attendre(lambda: any(x["cle"] == "h_cpu" for x in http.get("/v1/projets/demo/tableaux", headers=auth).json()["series"]))
    v = http.get("/v1/projets/demo/tableaux", headers=auth).json()
    cles = {(x["cle"], x["etiquette"]) for x in v["series"]}
    assert ("h_cpu", "") in cles and ("h_mem", "") in cles and v["limite"] == 3 and v["usage"] == 0
    disque = next(x for x in v["series"] if x["cle"] == "h_disk")
    assert disque["libelle"].startswith("Disque ") and disque["unite"] == "%"
    corps = {
        "nom": "Production",
        "fenetre": 3600,
        "panneaux": [
            {"titre": "Processeur et mémoire", "series": [{"cle": "h_cpu"}, {"cle": "h_mem"}]},
            {"titre": "Disque", "series": [{"cle": "h_disk", "etiquette": disque["etiquette"]}]},
        ],
    }
    # Une série que le central ne garde pas, une fenêtre hors liste : refusées.
    assert (
        http.post(
            "/v1/projets/demo/tableaux", json={**corps, "panneaux": [{"titre": "x", "series": [{"cle": "prom", "etiquette": "pile/inconnue"}]}]}, headers=auth
        ).status_code
        == 422
    )
    assert http.post("/v1/projets/demo/tableaux", json={**corps, "fenetre": 120}, headers=auth).status_code == 422
    t = http.post("/v1/projets/demo/tableaux", json=corps, headers=auth)
    assert t.status_code == 201, t.text
    tid = t.json()["id"]
    d = http.get(f"/v1/projets/demo/tableaux/{tid}/donnees", headers=auth).json()
    cpu = d["panneaux"][0]["series"][0]
    assert len(cpu["valeurs"]) == 60 and 12.5 in cpu["valeurs"] and cpu["unite"] == "%" and cpu["valeurs"].count(None) >= 50
    # Limite de Solo : trois tableaux par espace ; le quatrième est refusé, modifier et retirer restent permis.
    for n in (2, 3):
        assert http.post("/v1/projets/demo/tableaux", json={**corps, "nom": f"T{n}"}, headers=auth).status_code == 201
    r = http.post("/v1/projets/demo/tableaux", json={**corps, "nom": "T4"}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "tableaux"
    assert http.put(f"/v1/projets/demo/tableaux/{tid}", json={**corps, "nom": "Production (24 h)", "fenetre": 86400}, headers=auth).json()["fenetre"] == 86400
    assert http.delete(f"/v1/projets/demo/tableaux/{tid}", headers=auth).status_code == 204
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    await c.execute("UPDATE espaces SET formule = 'equipe' WHERE slug = 'tableaux'")
    await c.close()
    assert http.post("/v1/projets/demo/tableaux", json={**corps, "nom": "T5"}, headers=auth).status_code == 201
    types = [e["type"] for e in http.get("/v1/journal?derniers=100", headers=auth).json() if e["type"].startswith("tableau.")]
    assert types.count("tableau.cree") == 4 and "tableau.modifie" in types and "tableau.retire" in types
    await asyncio.sleep(0)
    await ws.close()
