"""Premier démarrage : KANTAMA_ADRESSE suffit ; les secrets internes sont créés une
fois dans le dossier des données, puis relus."""

import json
import os
import stat
import sys

import pytest
from pydantic import ValidationError

from kantama_central.config import SECRETS_GENERES, Reglages


@pytest.fixture(autouse=True)
def _environnement_vide(monkeypatch):
    """Les essais du reste de la suite posent des KANTAMA_* (conftest) : ici, on part d'un environnement vide."""
    for k in list(os.environ):
        if k.startswith("KANTAMA_"):
            monkeypatch.delenv(k)


def test_adresse_seule_suffit():
    r = Reglages(_env_file=None, adresse="https://Kantama.Maison.fr/")
    assert r.rp_id == "kantama.maison.fr"
    assert r.origines == ["https://kantama.maison.fr"]
    assert r.cookie_securise is True
    assert r.url_console == r.url_publique == r.url_reception == "https://kantama.maison.fr"


def test_essai_local_en_http_et_port():
    r = Reglages(_env_file=None, adresse="http://localhost:8190")
    assert (r.rp_id, r.origines, r.cookie_securise) == ("localhost", ["http://localhost:8190"], False)


def test_reglage_explicite_garde_la_main():
    r = Reglages(_env_file=None, adresse="https://kantama.maison.fr", url_publique="https://central.maison.fr", cookie_securise=False)
    assert r.url_publique == "https://central.maison.fr" and r.cookie_securise is False
    assert r.rp_id == "kantama.maison.fr"


@pytest.mark.parametrize("mauvaise", ["kantama.maison.fr", "ftp://kantama.fr", "https://kantama.fr/console", "https://kantama.fr/?a=1"])
def test_adresse_mal_formee_refusee(mauvaise):
    with pytest.raises(ValidationError):
        Reglages(_env_file=None, adresse=mauvaise)


def test_sans_adresse_rien_ne_change():
    r = Reglages(_env_file=None)
    assert r.rp_id == "localhost" and r.origines == ["http://localhost:3000"] and r.canaux_cle == ""


def test_secrets_crees_une_fois_puis_relus(tmp_path):
    d = tmp_path / "donnees"
    r1 = Reglages(_env_file=None, donnees=str(d))
    for c in SECRETS_GENERES:
        assert len(getattr(r1, c)) == 43  # 32 octets en base64url sans remplissage
    assert r1.canaux_cle != r1.sso_cle
    fichier = d / "secrets.json"
    assert json.loads(fichier.read_text(encoding="utf-8")) == {c: getattr(r1, c) for c in SECRETS_GENERES}
    if sys.platform != "win32":
        assert stat.S_IMODE(os.stat(fichier).st_mode) == 0o600
    r2 = Reglages(_env_file=None, donnees=str(d))
    assert (r2.canaux_cle, r2.sso_cle) == (r1.canaux_cle, r1.sso_cle)


def test_cle_de_l_environnement_jamais_remplacee(tmp_path):
    r = Reglages(_env_file=None, donnees=str(tmp_path), canaux_cle="cle-posee")
    assert r.canaux_cle == "cle-posee"
    assert "canaux_cle" not in json.loads((tmp_path / "secrets.json").read_text(encoding="utf-8"))
