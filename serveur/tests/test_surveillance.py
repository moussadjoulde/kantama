"""Lot 5 : sondes, certificats, règles d'alerte, états, journal, webhook signé, page de statut publique.

Vrai central (uvicorn) sur une vraie base ; un agent factice signe sa connexion et envoie des mesures ;
un vrai serveur HTTP local reçoit les webhooks et vérifie leur signature HMAC."""

import asyncio
import hashlib
import hmac
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import asyncpg
import pytest
from conftest import BASE_TEST
from test_connexion import _agent_approuve, _attendre, _ouvrir
from test_previsualisations import _resultat

from outils import b64, ordre

JOUR = 86400


class Recepteur:
    """Serveur de webhooks local : garde chaque requête ; peut refuser la première tentative."""

    def __init__(self, echouer_premiere: bool = False):
        self.recus: list[dict] = []
        self.tentatives: dict[str, int] = {}
        moi = self

        class Gestion(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                corps = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                liv = self.headers.get("Kantama-Livraison", "")
                moi.tentatives[liv] = moi.tentatives.get(liv, 0) + 1
                if echouer_premiere and moi.tentatives[liv] == 1:
                    self.send_response(503)
                    self.end_headers()
                    return
                moi.recus.append({"entetes": dict(self.headers), "corps": corps})
                self.send_response(204)
                self.end_headers()

            def log_message(self, *_):
                pass

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Gestion)
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}/kantama"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def evenements(self) -> list[str]:
        return [r["entetes"]["Kantama-Evenement"] for r in self.recus]

    def fermer(self):
        self.srv.shutdown()
        self.srv.server_close()


def verifier_signature(secret: str, r: dict, tolerance: int = 300) -> dict:
    """Ce que doit faire un récepteur : recalculer sur le corps BRUT, refuser un horodatage ancien."""
    t, v1 = (x.split("=", 1)[1] for x in r["entetes"]["Kantama-Signature"].split(","))
    attendu = hmac.new(secret.encode(), t.encode() + b"." + r["corps"], hashlib.sha256).hexdigest()
    assert hmac.compare_digest(attendu, v1), "signature HMAC invalide"
    assert abs(int(t) - time.time()) < tolerance
    return json.loads(r["corps"])


def _inventaire(projet="demo"):
    return {"type": "inventory", "services": [], "manifest": {"project": projet, "label": "Démo", "sha256": "ab" * 32, "environments": ["production"], "actions": []}}


def _sonde(ok: bool, cle="health/api", service="api", env="", target="http://10.0.0.7:8080/sante?token=abc", erreur="connexion refusée", latence=12):
    return {
        "key": cle,
        "service": service,
        "env": env,
        "kind": "compose",
        "target": target,
        "ok": ok,
        "code": 200 if ok else 0,
        "latency_ms": latence,
        "error": None if ok else erreur,
        "at": int(time.time()),
    }


def _mesures(*resultats):
    return json.dumps({"type": "probes", "at": int(time.time()), "interval": 30, "results": list(resultats)})


def _certificat(hote="demo.exemple.com", jours=60, valide=True, tls=True, erreur=None):
    t = int(time.time())
    return json.dumps(
        {
            "type": "certificates",
            "at": t,
            "certificates": [
                {
                    "host": hote,
                    "service": "web",
                    "env": "production",
                    "tls": tls,
                    **({"not_before": t - 30 * JOUR, "not_after": t + int(jours * JOUR), "issuer": "R11 · Let's Encrypt", "names": [hote]} if jours is not None else {}),
                    "valid": valide,
                    "error": erreur,
                    "at": t,
                }
            ],
        }
    )


async def _projet(serveur, http, espace):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(json.dumps(_inventaire()))
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return pk, auth, a, ws


def _alertes(http, auth, etat="actives"):
    return http.get(f"/v1/alertes?etat={etat}", headers=auth).json()["alertes"]


def _types(http, auth):
    return [e["type"] for e in http.get("/v1/journal?derniers=500", headers=auth).json()]


@pytest.mark.asyncio
async def test_sonde_en_echec_alerte_webhook_signe_puis_resolue(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "surveille")
    rec = Recepteur(echouer_premiere=True)
    try:
        # Webhook : adresse refusée si elle n'est pas http(s) ou porte des identifiants ; secret montré une fois.
        assert http.put("/v1/webhook", json={"url": "ftp://exemple.com/x"}, headers=auth).status_code == 422
        assert http.put("/v1/webhook", json={"url": "http://moi:motdepasse@127.0.0.1/x"}, headers=auth).status_code == 422
        w = http.put("/v1/webhook", json={"url": rec.url}, headers=auth)
        assert w.status_code == 200, w.text
        secret = w.json()["secret"]
        assert secret.startswith("whsec_") and len(secret) > 40
        lu = http.get("/v1/webhook", headers=auth).json()
        assert lu["webhook"]["url"] == rec.url and secret not in json.dumps(lu) and lu["webhook"]["secret_debut"] == secret[:10]

        # Une mesure saine crée la sonde, visible dans la vue du projet.
        await ws.send(_mesures(_sonde(True)))
        assert await _attendre(lambda: len(http.get("/v1/projets/demo", headers=auth).json()["sondes"]) == 1)
        s = http.get("/v1/projets/demo", headers=auth).json()["sondes"][0]
        assert s["ok"] is True and s["service"] == "api" and s["latence_ms"] == 12 and s["echecs"] == 0
        assert http.get("/v1/projets", headers=auth).json()[0]["sondes"] == {"total": 1, "ok": 1}

        # Deux échecs : pas encore d'alerte (seuil : 3 de suite).
        for _ in range(2):
            await ws.send(_mesures(_sonde(False)))
        assert await _attendre(lambda: http.get("/v1/projets/demo", headers=auth).json()["sondes"][0]["echecs"] == 2)
        assert _alertes(http, auth) == []
        # Troisième échec : alerte ouverte, journalisée, envoyée au webhook (2e tentative après un 503).
        await ws.send(_mesures(_sonde(False)))
        assert await _attendre(lambda: len(_alertes(http, auth)) == 1)
        al = _alertes(http, auth)[0]
        assert al["etat"] == "ouverte" and al["gravite"] == "panne" and al["regle"] == "sonde" and al["projet"] == "demo"
        assert al["titre"] == "demo · api ne répond plus" and "3 échecs de suite" in al["detail"]
        assert http.get("/v1/alertes/compte", headers=auth).json() == {"ouvertes": 1, "prises": 0, "sommeil": 0}
        assert "alerte.ouverte" in _types(http, auth)
        assert await _attendre(lambda: "alerte.ouverte" in rec.evenements(), 60)
        corps = verifier_signature(secret, rec.recus[0])
        assert corps["type"] == "alerte.ouverte" and corps["alerte"]["id"] == al["id"] and corps["espace"] == "surveille"
        assert rec.tentatives[corps["id"]] == 2  # la première a reçu 503
        # Une signature calculée avec un autre secret ne passe pas.
        with pytest.raises(AssertionError):
            verifier_signature("whsec_faux", rec.recus[0])

        # D'autres échecs : toujours UNE alerte.
        await ws.send(_mesures(_sonde(False)))
        assert await _attendre(lambda: http.get("/v1/projets/demo", headers=auth).json()["sondes"][0]["echecs"] == 4)
        assert len(_alertes(http, auth)) == 1

        # Prise en main : état, auteur, journal.
        r = http.post(f"/v1/alertes/{al['id']}/prise", headers=auth)
        assert r.status_code == 200 and r.json()["etat"] == "prise" and r.json()["prise_par"] == "Ibrahima D."
        assert http.get("/v1/alertes/compte", headers=auth).json() == {"ouvertes": 0, "prises": 1, "sommeil": 0}

        # Le service revient : alerte résolue d'elle-même, webhook « alerte.resolue ».
        await ws.send(_mesures(_sonde(True)))
        assert await _attendre(lambda: _alertes(http, auth) == [])
        res = _alertes(http, auth, "resolues")[0]
        assert res["id"] == al["id"] and res["cause"] == "retour" and res["resolue_le"] >= res["ouverte_le"]
        assert await _attendre(lambda: "alerte.resolue" in rec.evenements(), 60)
        assert verifier_signature(secret, rec.recus[-1])["alerte"]["etat"] == "resolue"
        assert http.post(f"/v1/alertes/{al['id']}/prise", headers=auth).status_code == 409

        # Compte rendu des livraisons (console) et essai manuel.
        livs = http.get("/v1/webhook", headers=auth).json()["livraisons"]
        assert any(x["evenement"] == "alerte.ouverte" and x["ok"] and x["tentatives"] == 2 and x["statut_http"] == 204 for x in livs)
        e = http.post("/v1/webhook/essai", headers=auth).json()
        assert e["ok"] is True and e["tentatives"] == 2
        assert verifier_signature(secret, rec.recus[-1])["type"] == "webhook.essai"

        types = _types(http, auth)
        for t_ in ("webhook.configure", "alerte.ouverte", "alerte.prise_en_main", "alerte.resolue"):
            assert t_ in types, t_
        assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True

        # Retrait : plus aucune livraison.
        assert http.delete("/v1/webhook", headers=auth).status_code == 200
        assert http.post("/v1/webhook/essai", headers=auth).status_code == 404
    finally:
        rec.fermer()
        await ws.close()


async def _sql(requete: str, *args):
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    try:
        await c.execute(requete, *args)
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_certificat_sommeil_aggravation_reveil_et_renouvellement(serveur, http):
    _, auth, a, ws = await _projet(serveur, http, "certifs")
    # 60 jours : rien.
    await ws.send(_certificat(jours=60))
    assert await _attendre(lambda: len(http.get("/v1/projets/demo", headers=auth).json()["certificats"]) == 1)
    c = http.get("/v1/projets/demo", headers=auth).json()["certificats"][0]
    assert c["hote"] == "demo.exemple.com" and c["emetteur"] == "R11 · Let's Encrypt" and c["valide"] and c["gravite"] is None
    assert _alertes(http, auth) == []

    # 10 jours : alerte (ambre).
    await ws.send(_certificat(jours=10))
    assert await _attendre(lambda: len(_alertes(http, auth)) == 1)
    al = _alertes(http, auth)[0]
    assert al["gravite"] == "alerte" and al["regle"] == "certificat"
    assert al["titre"] in ("Certificat de demo.exemple.com : expire dans 9 jours", "Certificat de demo.exemple.com : expire dans 10 jours")

    # Sommeil : durée libre refusée ; 1 h acceptée.
    assert http.post(f"/v1/alertes/{al['id']}/sommeil", json={"duree_s": 60}, headers=auth).status_code == 422
    r = http.post(f"/v1/alertes/{al['id']}/sommeil", json={"duree_s": 3600}, headers=auth).json()
    assert r["etat"] == "sommeil" and r["sommeil_jusqua"] > time.time() + 3500

    # Toujours 10 jours : il dort. 2 jours : aggravation → réveil (panne).
    await ws.send(_certificat(jours=10))
    await asyncio.sleep(0.5)
    assert _alertes(http, auth)[0]["etat"] == "sommeil"
    await ws.send(_certificat(jours=2))
    assert await _attendre(lambda: _alertes(http, auth)[0]["etat"] == "ouverte")
    assert _alertes(http, auth)[0]["gravite"] == "panne"
    ev = [e for e in http.get("/v1/journal?derniers=50", headers=auth).json() if e["type"] == "alerte.reveillee"][-1]
    assert ev["data"]["raison"] == "aggravation"

    # Réveil à l'échéance du sommeil (évalué par le central chaque seconde pendant les essais).
    assert http.post(f"/v1/alertes/{al['id']}/sommeil", json={"duree_s": 3600}, headers=auth).json()["etat"] == "sommeil"
    await _sql("UPDATE alertes SET sommeil_jusqua = $1 WHERE id = $2", int(time.time()) - 1, al["id"])
    assert await _attendre(lambda: _alertes(http, auth)[0]["etat"] == "ouverte", 80)
    ev = [e for e in http.get("/v1/journal?derniers=50", headers=auth).json() if e["type"] == "alerte.reveillee"][-1]
    assert ev["data"]["raison"] == "echeance"
    # Réveil manuel.
    http.post(f"/v1/alertes/{al['id']}/sommeil", json={"duree_s": 14400}, headers=auth)
    assert http.post(f"/v1/alertes/{al['id']}/reveil", headers=auth).json()["etat"] == "ouverte"
    assert http.post(f"/v1/alertes/{al['id']}/reveil", headers=auth).status_code == 409

    # Renouvelé : résolue.
    await ws.send(_certificat(jours=89))
    assert await _attendre(lambda: _alertes(http, auth) == [])
    assert _alertes(http, auth, "resolues")[0]["cause"] == "renouvele"

    # Certificat refusé (auto-signé) alors que deploy.tls est déclaré : alerte, même loin de l'échéance.
    await ws.send(_certificat(jours=80, valide=False, erreur="certificat émis par une autorité inconnue"))
    assert await _attendre(lambda: len(_alertes(http, auth)) == 1)
    al2 = _alertes(http, auth)[0]
    assert al2["titre"] == "Certificat de demo.exemple.com refusé" and al2["detail"] == "certificat émis par une autorité inconnue" and al2["gravite"] == "alerte"
    # Sans TLS déclaré, un domaine sans certificat n'est pas une alerte ; un domaine retiré ferme la sienne.
    await ws.send(_certificat(hote="autre.exemple.com", jours=None, valide=False, tls=False, erreur="connexion refusée"))
    assert await _attendre(lambda: _alertes(http, auth) == [])
    assert next(x for x in _alertes(http, auth, "resolues") if x["id"] == al2["id"])["cause"] == "retiree"
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()


@pytest.mark.asyncio
async def test_agent_muet_puis_revenu(serveur, http):
    _, auth, a, ws = await _projet(serveur, http, "muet")
    await ws.close()  # plus de battement : muet au bout de KANTAMA_MUET_S (4 s pendant les essais)
    assert await _attendre(lambda: len(_alertes(http, auth)) == 1, 120)
    al = _alertes(http, auth)[0]
    assert al["regle"] == "agent" and al["gravite"] == "panne" and al["titre"] == "Agent cas-prod-2 muet" and al["projet"] == "demo"
    ws = await _ouvrir(serveur, a)  # reconnexion signée : dernier signe à jour
    await ws.recv()
    assert await _attendre(lambda: _alertes(http, auth) == [], 60)
    assert _alertes(http, auth, "resolues")[0]["cause"] == "retour"
    await ws.close()


@pytest.mark.asyncio
async def test_execution_en_echec_puis_reussie(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "execs")

    async def executer(statut, raison=None):
        octets = ordre(a.empreinte)
        env = {"order": b64(octets), "approvals": [pk.approbation(octets)]}
        assert http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": env}, headers=auth).json()["statut"] == "sent"
        await asyncio.wait_for(ws.recv(), 5)
        await ws.send(json.dumps(a.recu(octets, "accepted")))
        champs = {"status": statut, **({"reason": raison} if raison else {}), "exit_code": 0 if statut == "succeeded" else 2}
        await ws.send(json.dumps(_resultat(a, octets, **champs)))

    await executer("failed", "code de sortie 2")
    assert await _attendre(lambda: len(_alertes(http, auth)) == 1)
    al = _alertes(http, auth)[0]
    assert al["regle"] == "execution" and al["gravite"] == "alerte" and al["titre"] == "kaloum-shop · core.service.restart en échec en production"
    assert al["detail"] == "code de sortie 2" and al["donnees"]["ordre"]
    await executer("failed", "code de sortie 3")
    await asyncio.sleep(0.5)
    assert len(_alertes(http, auth)) == 1 and _alertes(http, auth)[0]["detail"] == "code de sortie 3"
    await executer("succeeded")
    assert await _attendre(lambda: _alertes(http, auth) == [])
    assert _alertes(http, auth, "resolues")[0]["cause"] == "reussite"
    # Résolution manuelle : d'un nouvel échec.
    await executer("failed", "code de sortie 1")
    assert await _attendre(lambda: len(_alertes(http, auth)) == 1)
    r = http.post(f"/v1/alertes/{_alertes(http, auth)[0]['id']}/resolution", headers=auth).json()
    assert r["etat"] == "resolue" and r["cause"] == "manuelle"
    await ws.close()


@pytest.mark.asyncio
async def test_page_de_statut_publique_sans_fuite(serveur, http):
    _, auth, a, ws = await _projet(serveur, http, "statut-public")
    # Une sonde en échec (adresse interne, jeton dans l'adresse, message d'erreur), une saine, un certificat.
    web = {"cle": "app/production/web", "service": "web", "env": "production", "target": "https://127.0.0.1:8443/up (Host: interne.exemple.com)"}
    await ws.send(_mesures(_sonde(True), _sonde(True, **web)))
    for _ in range(3):
        await ws.send(_mesures(_sonde(False), _sonde(True, **web)))
    await ws.send(_certificat(hote="interne.exemple.com", jours=5))
    assert await _attendre(lambda: len(_alertes(http, auth)) == 2)

    # Pas encore publiée : 404, sans session comme avec.
    import httpx

    with httpx.Client(base_url=http.base_url, timeout=10) as anonyme:
        assert anonyme.get("/v1/public/statut/statut-public").status_code == 404
        assert anonyme.get("/v1/surveillance").status_code == 401
        assert anonyme.get("/v1/alertes").status_code == 401
        assert anonyme.post("/v1/projets/demo/statut", json={"public": True}).status_code == 401
        assert http.post("/v1/projets/demo/statut", json={"public": True}, headers=auth).json() == {"nom": "demo", "public": True}
        assert "statut.publie" in _types(http, auth)
        r = anonyme.get("/v1/public/statut/statut-public")
        assert r.status_code == 200 and "public" in r.headers["cache-control"]
        p = r.json()
        assert p["espace"] == "statut-public" and p["en_panne"] == 1
        comp = {c["nom"]: c for c in p["projets"][0]["composants"]}
        assert set(comp) == {"api", "web · production"} and p["projets"][0]["nom"] == "Démo"
        assert comp["api"]["etat"] == "panne" and comp["web · production"]["etat"] == "ok"
        assert len(comp["api"]["jours"]) == 90 and comp["api"]["jours"][-1] == "r" and comp["web · production"]["jours"][-1] == "ok"
        assert comp["api"]["disponibilite"] == 25.0 and comp["web · production"]["disponibilite"] == 100.0
        assert p["incidents"][0]["service"] == "api" and p["incidents"][0]["en_cours"] is True

        # Rien de sensible : ni adresse, ni domaine, ni hôte, ni erreur, ni identifiant.
        brut = r.text
        sondes = http.get("/v1/surveillance", headers=auth).json()["sondes"]
        interdits = [
            "10.0.0.7",
            "8080",
            "8443",
            "127.0.0.1",
            "token",
            "sante",
            "interne.exemple.com",
            "cas-prod-2",
            "connexion refusée",
            "Let's Encrypt",
            a.id,
            a.empreinte,
            *(x["id"] for x in sondes),
            *(x["id"] for x in _alertes(http, auth)),
            "échecs de suite",
            "health/",
            "app/production",
        ]
        for mot in interdits:
            assert mot not in brut, f"fuite sur la page publique : {mot!r}"

        # Retirée : de nouveau 404.
        http.post("/v1/projets/demo/statut", json={"public": False}, headers=auth)
        assert anonyme.get("/v1/public/statut/statut-public").status_code == 404
    await ws.close()


def test_adresses_de_webhook_refusees_en_production():
    from kantama_central.webhooks import _ip_refusee, signer

    for ip in ("127.0.0.1", "10.1.2.3", "192.168.1.10", "172.16.0.1", "169.254.169.254", "::1", "fd00::1", "0.0.0.0"):
        assert _ip_refusee(ip), ip
    for ip in ("93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"):
        assert not _ip_refusee(ip), ip
    # Format de signature stable (documenté au protocole §9).
    assert signer("whsec_x", 1700000000, b"{}") == "t=1700000000,v1=" + hmac.new(b"whsec_x", b"1700000000.{}", hashlib.sha256).hexdigest()


@pytest.mark.asyncio
async def test_p95_de_la_vue_ensemble_sans_les_sondes_docker(serveur, http):
    """Le temps de réponse d'un projet ne compte que ses sondes HTTP : la durée d'un « docker compose ps »
    (sonde docker/<service>) n'est pas une réponse de l'application."""
    pk, auth, a, ws = await _projet(serveur, http, "p95-http")
    try:
        await ws.send(_mesures(_sonde(True, latence=40), _sonde(True, cle="docker/db", service="db", target="santé Docker · compose db", latence=8000)))

        def p95():
            projets = http.get("/v1/vue-ensemble", headers=auth).json()["projets"]
            return projets[0].get("p95_ms") if projets else None

        assert await _attendre(lambda: p95() is not None)
        assert p95() == 40
    finally:
        await ws.close()
