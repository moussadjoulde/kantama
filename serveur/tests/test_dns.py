"""Lot N10 : enregistrements DNS attendus (§62, D376 à D380) — ce que fait le CENTRAL : relevé « dns_report » nettoyé, alertes
`dns` ouvertes sur un écart ou une résolution impossible, résolues par la première résolution conforme, fermées quand
l'enregistrement n'est plus déclaré. La résolution et la comparaison sont faites par l'AGENT (Go : internal/dns)."""

import json

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

from kantama_central import dns

MX = {
    "name": "kaloumshop.example",
    "type": "MX",
    "mode": "expect",
    "expected": ["route1.mx.cloudflare.net", "route2.mx.cloudflare.net"],
    "values": ["59 route1.mx.cloudflare.net", "76 route2.mx.cloudflare.net"],
    "ok": True,
}
A = {"name": "kaloumshop.example", "type": "A", "mode": "within", "expected": ["188.114.96.0/20"], "values": ["188.114.97.2"], "ok": True}


def test_propre():
    x = dns.propre({"at": 5, "records": [MX, {"name": "x", "type": "SRV"}, {**A, "mode": "pirate", "values": ["1"] * 99}]})
    assert [e["type"] for e in x["records"]] == ["MX", "A"] and x["records"][1]["mode"] == "expect" and len(x["records"][1]["values"]) == 20
    assert dns.propre({"records": "x"}) is None


@pytest.mark.asyncio
async def test_ecart_alerte_puis_retour(serveur, http):
    pk, auth, a = _agent_approuve(http, "dns")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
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

    def alertes():
        return [x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == "dns" and x["etat"] != "resolue"]

    await ws.send(json.dumps({"type": "dns_report", "report": {"at": 1, "resolver": "système", "records": [MX, A]}}))
    assert await _attendre(lambda: (http.get("/v1/projets/demo/dns", headers=auth).json()["releve"] or {}).get("records"))
    assert alertes() == []
    # Un MX en moins, le domaine sorti des plages Cloudflare : deux alertes, avec ce qui manque et ce qui est en trop.
    mx = {**MX, "values": ["59 route1.mx.cloudflare.net"], "ok": False, "missing": ["route2.mx.cloudflare.net"]}
    a2 = {**A, "values": ["5.75.1.2"], "ok": False, "extra": ["5.75.1.2"]}
    await ws.send(json.dumps({"type": "dns_report", "report": {"at": 2, "records": [mx, a2]}}))
    assert await _attendre(lambda: len(alertes()) == 2)
    d = {x["titre"]: x["detail"] for x in alertes()}
    assert "manque route2.mx.cloudflare.net" in d["DNS kaloumshop.example MX différent de l'attente"]
    assert "hors des plages 5.75.1.2" in d["DNS kaloumshop.example A différent de l'attente"]
    # Le MX revient ; l'enregistrement A n'est plus déclaré : tout se ferme.
    await ws.send(json.dumps({"type": "dns_report", "report": {"at": 3, "records": [MX]}}))
    assert await _attendre(lambda: alertes() == [])
    await ws.close()
