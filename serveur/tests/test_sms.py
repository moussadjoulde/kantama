"""SMS d'alerte (lot H, docs/protocole-central-agent.md §46) contre un FAUX serveur Nimba local (jamais de vrai
SMS, jamais de vraie clé) : indisponible sans clé, formule, numéro vérifié par un code reçu par SMS (mauvais code,
essais, renvoi trop rapide), alerte grave envoyée en texte fixe sans contenu sensible ni lien, une fois par alerte,
environnement hors production ignoré, débit limité par membre, agent muet, préférence push."""

import importlib.util
import json
import pathlib
import re
import time

import pytest
from conftest import inscrire
from test_connexion import _attendre, _ouvrir
from test_cycle import sql
from test_domaine import entreprise
from test_surveillance import _alertes, _mesures, _projet, _sonde

from kantama_central import sms
from kantama_central.config import reglages

_spec = importlib.util.spec_from_file_location("faux_nimba", pathlib.Path(__file__).resolve().parent.parent / "outils" / "faux_nimba.py")
faux_nimba = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(faux_nimba)


@pytest.fixture
def nimba():
    """Faux Nimba local, clés d'essai tirées au hasard, posées sur le central (même processus) puis retirées."""
    f = faux_nimba.FauxNimba().demarrer()
    r = reglages()
    avant = {k: getattr(r, k) for k in ("nimba_url", "nimba_service_id", "nimba_secret", "nimba_expediteur", "sms_membre_heure", "sms_code_renvoi_s")}
    r.nimba_url, r.nimba_service_id, r.nimba_secret, r.nimba_expediteur = f.url, f.service_id, f.secret, "Kantama"
    yield f
    for k, v in avant.items():
        setattr(r, k, v)
    f.arreter()


def _verifier_numero(http, auth, nimba, numero: str = "+224 621 00 00 01") -> dict:
    r = http.post("/v1/moi/telephone", json={"numero": numero}, headers=auth)
    assert r.status_code == 200, r.text
    code = next(x["code"] for x in reversed(nimba.envois) if x["genre"] == "verification")
    v = http.post("/v1/moi/telephone/verifier", json={"defi_id": r.json()["defi_id"], "code": code}, headers=auth)
    assert v.status_code == 200, v.text
    return v.json()


def test_sans_cle_indisponible_et_formule(serveur, http):
    pk, auth = inscrire(http, "sms-sans-cle")
    v = http.get("/v1/moi/alertes", headers=auth).json()
    assert v["sms_disponible"] is False and v["droit"] is False and v["push"] is True and v["sms"] is False
    r = http.post("/v1/moi/telephone", json={"numero": "+224621000001"}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "alertes_sms"  # Solo : SMS hors formule
    entreprise("sms-sans-cle", "equipe")
    r = http.post("/v1/moi/telephone", json={"numero": "+224621000001"}, headers=auth)
    assert r.status_code == 503 and r.json()["detail"]["code"] == "sms_indisponible"
    assert http.put("/v1/moi/alertes", json={"sms": True}, headers=auth).status_code == 503
    # Push : la préférence se règle dans toutes les formules.
    assert http.put("/v1/moi/alertes", json={"push": False}, headers=auth).json()["push"] is False


def test_verification_du_numero(serveur, http, nimba):
    pk, auth = inscrire(http, "sms-numero")
    entreprise("sms-numero", "equipe")
    assert http.get("/v1/moi/alertes", headers=auth).json()["sms_disponible"] is True
    assert http.post("/v1/moi/telephone", json={"numero": "621 00 00 01"}, headers=auth).status_code == 422  # pas international
    # SMS impossible avant un numéro vérifié.
    assert http.put("/v1/moi/alertes", json={"sms": True}, headers=auth).status_code == 409
    r = http.post("/v1/moi/telephone", json={"numero": "+224 621 00 00 01"}, headers=auth)
    assert r.status_code == 200 and r.json()["numero"] == "+2246••••••01"
    envoi = nimba.envois[-1]
    assert envoi["genre"] == "verification" and envoi["to"] == "224621000001" and envoi["sender_name"] == "Kantama"
    assert envoi["message"] == sms.TEXTE_CODE.replace("<1234>", envoi["code"]) and sms.gsm7(envoi["message"])
    # Renvoi trop rapide : refusé (débit), rien ne part.
    n = len(nimba.envois)
    assert http.post("/v1/moi/telephone", json={"numero": "+224621000001"}, headers=auth).status_code == 429
    assert len(nimba.envois) == n
    # Mauvais code, puis le bon : le numéro n'est gardé qu'après.
    mauvais = "000000" if envoi["code"] != "000000" else "111111"
    assert http.post("/v1/moi/telephone/verifier", json={"defi_id": r.json()["defi_id"], "code": mauvais}, headers=auth).status_code == 422
    assert http.get("/v1/moi/alertes", headers=auth).json()["telephone"] is None
    v = http.post("/v1/moi/telephone/verifier", json={"defi_id": r.json()["defi_id"], "code": envoi["code"]}, headers=auth)
    assert v.status_code == 200 and v.json()["telephone"]["numero"] == "+224621000001" and v.json()["telephone"]["verifie_le"]
    # Le code ne sert qu'une fois ; il n'est gardé nulle part en clair.
    assert http.post("/v1/moi/telephone/verifier", json={"defi_id": r.json()["defi_id"], "code": envoi["code"]}, headers=auth).status_code == 404
    lignes = json.dumps([list(x) for x in sql("SELECT * FROM sms_envois")], default=str) + json.dumps(
        [e["data"] for e in http.get("/v1/journal?derniers=200", headers=auth).json()], ensure_ascii=False
    )
    assert envoi["code"] not in lignes and "224621000001" not in lignes
    assert http.put("/v1/moi/alertes", json={"sms": True}, headers=auth).json()["sms"] is True
    # Trop d'essais : le code est brûlé.
    reglages().sms_code_renvoi_s = 0
    r2 = http.post("/v1/moi/telephone", json={"numero": "+224621000002"}, headers=auth)
    for _ in range(reglages().sms_code_essais - 1):
        assert http.post("/v1/moi/telephone/verifier", json={"defi_id": r2.json()["defi_id"], "code": mauvais}, headers=auth).status_code == 422
    assert http.post("/v1/moi/telephone/verifier", json={"defi_id": r2.json()["defi_id"], "code": mauvais}, headers=auth).status_code == 429
    assert http.get("/v1/moi/alertes", headers=auth).json()["telephone"]["numero"] == "+224621000001"
    # Oublier le numéro coupe le SMS.
    v = http.delete("/v1/moi/telephone", headers=auth).json()
    assert v["telephone"] is None and v["sms"] is False


@pytest.mark.asyncio
async def test_alerte_grave_par_sms_texte_fixe_et_debit(serveur, http, nimba):
    pk, auth, a, ws = await _projet(serveur, http, "sms-panne")
    entreprise("sms-panne", "equipe")
    _verifier_numero(http, auth, nimba)
    assert http.put("/v1/moi/alertes", json={"sms": True}, headers=auth).json()["sms"] is True
    reglages().sms_membre_heure = 1

    def messages():
        return [x for x in nimba.envois if x["genre"] == "message"]

    # Panne d'un service de PRÉPRODUCTION : alerte, mais pas de SMS.
    for _ in range(3):
        await ws.send(_mesures(_sonde(False, cle="health/pre", env="preproduction")))
    assert await _attendre(lambda: any(x["regle"] == "sonde" for x in _alertes(http, auth)))
    time.sleep(1)
    assert messages() == []
    # Panne d'un service de PRODUCTION : un SMS, texte fixe, sans nom d'espace, de projet, de service, ni lien.
    for _ in range(3):
        await ws.send(_mesures(_sonde(False, cle="health/api", env="production", target="https://api.sms-panne.exemple/sante?token=abc")))
    assert await _attendre(lambda: len(messages()) == 1, 80)
    m = messages()[0]
    assert m["message"] == sms.TEXTES["panne"] and m["to"] == "224621000001" and m["sender_name"] == "Kantama"
    for interdit in ("sms-panne", "demo", "api", "http", "token", "/", "production"):
        assert interdit not in m["message"].lower().replace("kantama :", "")
    assert sms.gsm7(m["message"]) and len(m["message"]) <= 160
    # Aggravation, nouvelle mesure en échec : la même alerte ne renvoie rien.
    await ws.send(_mesures(_sonde(False, cle="health/api", env="production")))
    time.sleep(1)
    assert len(messages()) == 1
    # Une seconde panne la même heure : au-delà du débit du membre (1 par heure ici), notée « limite », non envoyée.
    for _ in range(3):
        await ws.send(_mesures(_sonde(False, cle="health/worker", service="worker", env="production")))
    limites = "SELECT count(*) FROM sms_envois s JOIN espaces e ON e.id = s.espace_id WHERE e.slug = 'sms-panne' AND s.statut = 'limite'"
    assert await _attendre(lambda: sql(limites)[0][0] == 1, 80)
    assert len(messages()) == 1
    v = http.get("/v1/moi/alertes", headers=auth).json()
    assert [x["statut"] for x in v["envois"][:2]] == ["limite", "envoye"] and re.fullmatch(r"\+2246•+01", v["envois"][0]["numero"])
    types = [e["type"] for e in http.get("/v1/journal?derniers=200", headers=auth).json()]
    assert "sms.alerte" in types
    await ws.close()


@pytest.mark.asyncio
async def test_agent_muet_par_sms_et_formule_solo(serveur, http, nimba):
    _, auth, a, ws = await _projet(serveur, http, "sms-muet")
    entreprise("sms-muet", "equipe")
    _verifier_numero(http, auth, nimba, "+33 6 12 34 56 78")
    http.put("/v1/moi/alertes", json={"sms": True}, headers=auth)
    await ws.close()  # plus de battement : agent muet (panne) au bout de KANTAMA_MUET_S
    assert await _attendre(lambda: any(x["genre"] == "message" and x["to"] == "33612345678" for x in nimba.envois), 150)
    assert next(x for x in nimba.envois if x["to"] == "33612345678" and x["genre"] == "message")["message"] == sms.TEXTES["agent"]
    # Retour à Solo : plus aucun SMS ne part (préférences et numéro gardés).
    entreprise("sms-muet", "solo")
    v = http.get("/v1/moi/alertes", headers=auth).json()
    assert v["droit"] is False and v["telephone"]["numero"] == "+33612345678"
    # L'agent revient (alerte résolue) puis se tait de nouveau : nouvelle alerte grave, aucun SMS.
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    assert await _attendre(lambda: not [x for x in _alertes(http, auth) if x["regle"] == "agent"], 80)
    n = len(nimba.envois)
    await ws.close()
    assert await _attendre(lambda: [x for x in _alertes(http, auth) if x["regle"] == "agent"], 150)
    time.sleep(1.5)
    assert len(nimba.envois) == n
