"""Sondes extérieures (§67) : le CENTRAL interroge les adresses publiques d'un projet depuis Internet.

Garde-fou (forme de l'adresse, adresses privées refusées, aucune redirection) essayé sans réseau ; parcours complet contre un
faux site local (le réglage d'essai permet 127.0.0.1) : création, mot-clé, panne après 2 échecs avec l'état de l'agent,
retour, retrait."""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
from conftest import inscrire
from test_connexion import _attendre
from test_derive import _projet

from kantama_central import exterieur


# ── Garde-fou, sans réseau ───────────────────────────────────────────────────
@pytest.mark.parametrize(
    "url,raison",
    [
        ("ftp://exemple.com/", "https://"),
        ("https://exemple.com:22/", "port refusé"),
        ("https://moi:secret@exemple.com/", "identifiants"),
        ("javascript:alert(1)", "https://"),
        ("https:///sans-hote", "invalide"),
    ],
)
def test_forme_de_l_adresse(url, raison):
    with pytest.raises(exterieur.AdresseRefusee, match=raison):
        exterieur.adresse_propre(url)


@pytest.mark.asyncio
@pytest.mark.parametrize("url", ["http://127.0.0.1/", "http://10.0.0.5/", "http://[::1]:8080/", "http://169.254.169.254/latest/meta-data/", "http://localhost/"])
async def test_adresses_privees_refusees(monkeypatch, url):
    monkeypatch.setattr(exterieur, "reglages", lambda: SimpleNamespace(sondes_ext_reseau_local=False))
    with pytest.raises(exterieur.AdresseRefusee):
        await exterieur.verifier_adresse(url)


def test_codes_attendus():
    assert exterieur.codes_attendus("200,301-302") == [(200, 200), (301, 302)]


# ── Parcours contre un faux site ─────────────────────────────────────────────
class _Site(BaseHTTPRequestHandler):
    code = 200
    corps = b"<h1>Bonjour depuis la boutique</h1>"

    def do_GET(self):  # noqa: N802
        if self.path == "/redirige":
            self.send_response(302)
            self.send_header("Location", "http://169.254.169.254/")
            self.end_headers()
            return
        self.send_response(_Site.code)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(_Site.corps)

    def log_message(self, *a):
        pass


@pytest.fixture
def site():
    srv = ThreadingHTTPServer(("127.0.0.1", 8080), _Site)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    _Site.code = 200
    yield "http://127.0.0.1:8080"
    srv.shutdown()
    srv.server_close()


def _alertes(http, auth):
    return [x for x in http.get("/v1/alertes?etat=actives", headers=auth).json()["alertes"] if x["regle"] == "sonde_externe"]


@pytest.mark.asyncio
async def test_sonde_exterieure_parcours(serveur, http, site):
    pk, auth = inscrire(http, "sonde-exterieure")
    a, ws = await _projet(serveur, http, auth, "ext")
    # Refus à la création : port, codes attendus.
    assert http.post("/v1/projets/ext/exterieur", json={"url": "https://exemple.com:22/"}, headers=auth).status_code == 422
    assert http.post("/v1/projets/ext/exterieur", json={"url": site + "/", "attendu": "abc"}, headers=auth).status_code == 422
    # Création : la boucle du central fait la première mesure d'elle-même.
    r = http.post("/v1/projets/ext/exterieur", json={"url": site + "/", "nom": "Boutique", "mot_cle": "Bonjour"}, headers=auth)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    assert await _attendre(lambda: http.get("/v1/projets/ext/exterieur", headers=auth).json()["sondes"][0]["ok"] is True, essais=100)
    v = http.get("/v1/projets/ext/exterieur", headers=auth).json()["sondes"][0]
    assert v["code"] == 200 and v["latence_ms"] is not None and v["erreur"] is None and len(v["recentes"]) == 1
    essai = lambda: http.post(f"/v1/projets/ext/exterieur/{sid}/essai", headers=auth).json()  # noqa: E731
    # Mot-clé absent : échec, sans rien garder de la page.
    _Site.corps = b"<h1>Maintenance</h1>"
    m = essai()
    assert m["ok"] is False and "Bonjour" in m["erreur"] and "Maintenance" not in str(m)
    _Site.corps = b"<h1>Bonjour depuis la boutique</h1>"
    assert essai()["ok"] is True
    # Panne vue d'Internet : 2 échecs de suite → une alerte « panne », avec l'état de l'agent (connecté).
    _Site.code = 503
    assert essai()["echecs"] == 1 and _alertes(http, auth) == []
    assert essai()["echecs"] == 2
    (al,) = _alertes(http, auth)
    assert al["gravite"] == "panne" and al["titre"] == "Injoignable depuis Internet · ext · Boutique"
    assert "réponse 503" in al["detail"] and "l'agent est connecté" in al["detail"]
    # Agent muet aussi : le contexte le dit.
    # (on mesure en attendant : rester 5 s sans requête ferait tomber la connexion gardée ouverte par uvicorn)
    await ws.close()
    assert await _attendre(lambda: essai() and "muet aussi" in _alertes(http, auth)[0]["detail"], essais=120)
    # Retour : résolue.
    _Site.code = 200
    assert essai()["ok"] is True
    assert await _attendre(lambda: _alertes(http, auth) == [])
    # Redirection jamais suivie (ici vers l'adresse des métadonnées d'un hébergeur) : seul le code 302 est vu.
    r2 = http.post("/v1/projets/ext/exterieur", json={"url": site + "/redirige", "attendu": "200"}, headers=auth).json()
    m2 = http.post(f"/v1/projets/ext/exterieur/{r2['id']}/essai", headers=auth).json()
    assert m2["code"] == 302 and m2["ok"] is False and "attendu 200" in m2["erreur"]
    # Retrait : 204, et plus de sonde.
    assert http.delete(f"/v1/projets/ext/exterieur/{sid}", headers=auth).status_code == 204
    assert [x["id"] for x in http.get("/v1/projets/ext/exterieur", headers=auth).json()["sondes"]] == [r2["id"]]
    journal = [e["type"] for e in http.get("/v1/journal?derniers=50", headers=auth).json()]
    assert "sonde_externe.ajoutee" in journal and "sonde_externe.retiree" in journal
