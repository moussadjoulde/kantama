"""Offre libre (KANTAMA_OFFRE, défaut de tout central auto-hébergé) : une formule unique sans limite, ni essai ni
paiement ni commerce ; l'offre payante (kantama.app, réglée par le conftest) n'est essayée qu'ailleurs."""

import os

import pytest
from conftest import inscrire

from kantama_central.config import Reglages
from kantama_central.formules import LIBRE, droits, payante


@pytest.fixture
def libre(serveur):
    from kantama_central.config import reglages

    avant = os.environ.get("KANTAMA_OFFRE")
    os.environ["KANTAMA_OFFRE"] = "libre"
    reglages.cache_clear()
    yield
    os.environ["KANTAMA_OFFRE"] = avant or "payante"
    reglages.cache_clear()


def test_defaut_libre(monkeypatch):
    monkeypatch.delenv("KANTAMA_OFFRE", raising=False)
    assert Reglages().offre == "libre"


def test_offre_libre_sans_limite_ni_paiement(libre, http):
    assert not payante()
    pk, auth = inscrire(http, "offre-libre")
    f = http.get("/v1/formule", headers=auth).json()
    assert f["offre"] == "libre" and f["formule"] == "libre"
    assert f["droits"]["projets"] is None and f["droits"]["agents"] is None and f["droits"]["membres"] is None
    assert f["droits"]["sso"] is True and f["droits"]["scim"] is True
    # Ni essai, ni retour à Solo, ni facturation : ces routes n'existent pas dans l'offre libre.
    for methode, chemin in [("post", "/v1/formule/essai"), ("post", "/v1/formule/retour-solo"), ("delete", "/v1/formule/programme"),
                            ("get", "/v1/facturation"), ("post", "/v1/facturation/passage"), ("post", "/v1/facturation/webhooks/stripe")]:
        r = http.request(methode.upper(), chemin, headers=auth)
        assert r.status_code == 404, (chemin, r.status_code, r.text)
        assert r.json()["detail"]["code"] == "offre_libre"
    # La formule gardée en base (« solo ») n'est pas lue : LIBRE pour tous.
    assert droits(None) is LIBRE


def test_offre_payante_par_defaut_des_essais(http):
    """Le conftest règle l'offre payante : la formule d'un nouvel espace est Solo, l'essai est proposé."""
    assert payante()
    pk, auth = inscrire(http, "offre-payante")
    f = http.get("/v1/formule", headers=auth).json()
    assert f["offre"] == "payante" and f["formule"] == "solo" and f["droits"]["agents"] == 2
