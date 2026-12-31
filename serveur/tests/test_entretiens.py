"""Entretiens planifiés (§68) : pendant la plage, une alerte qui s'ouvre pour le projet naît en sommeil, sans notification ;
résolue pendant la plage, elle se ferme sans bruit ; encore active à la fin (ou à la fin anticipée), elle se réveille."""

import time

import pytest
from conftest import inscrire
from test_connexion import _attendre
from test_derive import _projet
from test_exterieur import _Site, site  # noqa: F401  (fixture : faux site local)

from kantama_central import surveillance


def test_regles_jamais_en_sourdine():
    assert surveillance._sourdine_possible("sonde_externe", "panne")
    assert surveillance._sourdine_possible("agent", "panne")
    assert surveillance._sourdine_possible("derive", "alerte")
    assert not surveillance._sourdine_possible("derive", "panne")
    for regle in ("signalement", "urgence", "faille", "securite", "budget", "anomalie_cout"):
        assert not surveillance._sourdine_possible(regle, "alerte")


def _alerte(http, auth, etat="actives"):
    return [x for x in http.get(f"/v1/alertes?etat={etat}", headers=auth).json()["alertes"] if x["regle"] == "sonde_externe"]


def _journal(http, auth):
    return http.get("/v1/journal?derniers=80", headers=auth).json()


@pytest.mark.asyncio
async def test_entretien_parcours(serveur, http, site):  # noqa: F811
    pk, auth = inscrire(http, "entretien")
    a, ws = await _projet(serveur, http, auth, "ent")
    t = int(time.time())
    # Refus : plage à l'envers, plus de 24 h, déjà passée, projet inconnu.
    assert http.post("/v1/entretiens", json={"projet": "ent", "debut": t + 600, "fin": t + 60}, headers=auth).status_code == 422
    assert http.post("/v1/entretiens", json={"projet": "ent", "debut": t, "fin": t + 25 * 3600}, headers=auth).status_code == 422
    assert http.post("/v1/entretiens", json={"projet": "ent", "debut": t - 7200, "fin": t - 3600}, headers=auth).status_code == 422
    assert http.post("/v1/entretiens", json={"projet": "inconnu", "debut": t, "fin": t + 600}, headers=auth).status_code == 404
    # À venir, puis annulé : aucune incidence.
    futur = http.post("/v1/entretiens", json={"projet": "ent", "debut": t + 86400, "fin": t + 90000, "motif": "montée de version"}, headers=auth).json()
    assert futur["etat"] == "a_venir"
    assert http.post(f"/v1/entretiens/{futur['id']}/terminer", headers=auth).json()["etat"] == "annule"
    # Entretien en cours (début passé = tout de suite).
    e = http.post("/v1/entretiens", json={"projet": "ent", "debut": t - 5, "fin": t + 3600, "motif": "migration de la base"}, headers=auth)
    assert e.status_code == 201, e.text
    e = e.json()
    assert e["etat"] == "en_cours" and e["cree_par"]
    # Une panne pendant l'entretien : l'alerte naît en sommeil, sans notification (journal seulement).
    sx = http.post("/v1/projets/ent/exterieur", json={"url": site + "/", "nom": "Site", "intervalle": 3600}, headers=auth).json()
    essai = lambda: http.post(f"/v1/projets/ent/exterieur/{sx['id']}/essai", headers=auth).json()  # noqa: E731
    _Site.code = 503
    essai()
    essai()
    (al,) = _alerte(http, auth)
    assert al["etat"] == "sommeil" and al["donnees"]["entretien"] == e["id"] and al["sommeil_jusqua"] == e["fin"] + 300
    ouv = [j for j in _journal(http, auth) if j["type"] == "alerte.ouverte" and j["data"].get("alerte") == al["id"]]
    assert ouv and ouv[0]["data"]["entretien"] == e["id"]
    # Retour pendant l'entretien : fermée sans bruit.
    _Site.code = 200
    essai()
    assert _alerte(http, auth) == []
    # Nouvelle panne, puis fin anticipée : l'alerte encore active se réveille (raison « fin d'entretien »).
    _Site.code = 503
    essai()
    essai()
    assert _alerte(http, auth)[0]["etat"] == "sommeil"
    fini = http.post(f"/v1/entretiens/{e['id']}/terminer", headers=auth).json()
    assert fini["etat"] == "termine"
    assert await _attendre(lambda: (_alerte(http, auth) or [{}])[0].get("etat") == "ouverte", essais=100)
    rev = [j for j in _journal(http, auth) if j["type"] == "alerte.reveillee"]
    assert rev and rev[0]["data"]["raison"] == "fin_entretien"
    # Après l'entretien : une nouvelle alerte s'ouvre normalement.
    _Site.code = 200
    essai()
    lst = http.get("/v1/entretiens", headers=auth).json()
    vus = {x["id"]: x for x in lst["entretiens"]}
    assert vus[e["id"]]["etat"] == "termine" and vus[e["id"]]["alertes"] == 2 and vus[futur["id"]]["etat"] == "annule"
    types = [j["type"] for j in _journal(http, auth)]
    assert {"entretien.planifie", "entretien.annule", "entretien.termine"} <= set(types)
    # Fini : plus modifiable.
    assert http.put(f"/v1/entretiens/{e['id']}", json={"fin": t + 7200}, headers=auth).status_code == 409
    await ws.close()
