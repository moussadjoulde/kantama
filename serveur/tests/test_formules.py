"""Droits de l'espace (§36, D411 : Kantama est gratuit) : une seule formule, « Libre », sans limite ; plus d'essai,
de changement de formule ni de facturation."""

from conftest import inscrire

from kantama_central import formules
from kantama_central.modeles import Espace


def test_droits_toujours_libres_quelle_que_soit_la_formule_gardee():
    for ancienne in ("solo", "equipe", "entreprise", "libre", None):
        d = formules.droits(Espace(formule=ancienne))
        assert d is formules.LIBRE
    d = formules.LIBRE
    assert (d.membres, d.projets, d.agents, d.canaux_notification, d.tableaux) == (None,) * 5
    assert d.sso and d.scim and d.hors_ligne and d.conformite and d.acces_urgence and d.alertes_sms and d.ordres_planifies
    assert (d.politiques, d.console_sql, d.restaurations, d.retention_journaux_j) == ("completes", "libres", "quotidienne", 365)
    assert formules.FORMULES == ("libre",)


def test_formule_lue_et_sans_limite(serveur, http):
    _, auth = inscrire(http, "formule-libre")
    v = http.get("/v1/formule", headers=auth).json()
    assert v["formule"] == "libre" and v["libelle"] == "Libre" and v["droits"]["projets"] is None
    assert "essai" not in v and "formules" not in v
    # Plus de 2 codes d'enrôlement (l'ancienne limite Solo des agents) : aucun refus.
    for _ in range(4):
        assert http.post("/v1/agents/codes", headers=auth).status_code in (200, 201)
    # Les gestes de formule et de facturation n'existent plus.
    for chemin in ("/v1/formule/essai", "/v1/formule/retour-solo", "/v1/facturation/passage"):
        assert http.post(chemin, json={}, headers=auth).status_code in (404, 405)
    assert http.get("/v1/facturation", headers=auth).status_code == 404
