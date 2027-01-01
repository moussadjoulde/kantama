"""Lot N2 : branchements à la pile de suivi (§54, D317 à D326) — lecture gardée, séries, alertes, recherche Loki relayée."""

import asyncio
import itertools
import json
import time

import pytest
from test_connexion import _attendre as _attendre_court
from test_surveillance import _alertes, _projet

from kantama_central import suivi


async def _attendre(predicat, essais=200):
    """Plafond de 20 s : les alertes de suivi suivent la boucle de surveillance du central ; dans la suite
    complète, sur une machine chargée, 5 s ne suffisaient pas toujours. La condition décide."""
    return await _attendre_court(predicat, essais)


# Chaque lecture a sa date : une lecture rejouée (même date) n'est jugée qu'une fois. Dates tirées de l'heure
# COURANTE (pas de l'heure d'import) : dans la suite complète, des minutes plus tard, elles seraient périmées.
_N = itertools.count()


def _date() -> int:
    return int(time.time()) - 300 + next(_N)


def _prom(valeur, at=None, ok=True, erreur=None):
    return {
        "name": "prometheus",
        "label": "Prometheus",
        "kind": "prometheus",
        "url": "http://suivi_prometheus:9090",
        "env": "production",
        "every": 60,
        "at": at or _date(),
        "ok": ok,
        "error": erreur,
        "latency_ms": 12,
        "prometheus": {
            "queries": [
                {
                    "id": "erreurs_5xx",
                    "label": "Erreurs 5xx",
                    "unit": "r/s",
                    "warn": 0.5,
                    "critical": 2,
                    "value": valeur,
                    "series": [{"labels": "job=nginx", "value": valeur}],
                },
                {"id": "cibles", "label": "Cibles en ligne", "unit": "", "warn": 1, "critical": 0.5, "below": True, "value": 1},
            ]
        }
        if ok
        else {"error": erreur},
    }


def _kuma(statut="up", at=None):
    return {
        "name": "kuma",
        "kind": "uptime_kuma",
        "url": "http://suivi_kuma:3001",
        "at": at or _date(),
        "ok": True,
        "uptime_kuma": {"monitors": [{"id": 1, "name": "Site", "status": statut, "ping": 41, "uptime_24h": 0.99, "msg": "timeout" if statut == "down" else "200 - OK"}]},
    }


def _loki():
    return {"name": "loki", "kind": "loki", "url": "http://suivi_loki:3100", "at": int(time.time()), "ok": True, "loki": {"streams": ['{compose_project="kaloum-shop"}']}}


def _message(*sources):
    return json.dumps({"type": "observability", "at": int(time.time()), "sources": list(sources)})


def _vue(http, auth):
    return http.get("/v1/projets/demo/suivi?fenetre=3600", headers=auth).json()


def test_seuils_d_une_requete():
    q = {"value": 3.0, "warn": 0.5, "critical": 2.0, "below": False}
    assert (
        suivi.depasse(q) == "panne"
        and suivi.depasse({**q, "value": 1}) == "alerte"
        and suivi.depasse({**q, "value": 0.1}) is None
        and suivi.depasse({**q, "value": 2.0}) == "alerte"
    )
    bas = {"value": 0.4, "warn": 1.0, "critical": 0.5, "below": True}
    assert suivi.depasse(bas) == "panne" and suivi.depasse({**bas, "value": 0.8}) == "alerte" and suivi.depasse({**bas, "value": 1.0}) is None
    assert suivi.depasse({**bas, "value": None}) is None and suivi.depasse({"value": 5, "warn": None, "critical": None}) is None
    # Nettoyage : genre inconnu écarté, champs bornés, jeton = NOM seulement.
    assert suivi.propre_source({"name": "x", "kind": "datadog"}) is None
    p = suivi.propre_source({**_prom(1.0), "token": "PROM_TOKEN", "label": "x" * 500})
    assert p["token"] == "PROM_TOKEN" and len(p["label"]) == 80 and p["queries"][0]["value"] == 1.0


@pytest.mark.asyncio
async def test_lecture_series_et_alertes(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "suivi-alertes")
    v = _vue(http, auth)
    assert v["sources"] == [] and v["droit"] is True and v["agent"]["id"] == a.id
    t = int(time.time())
    await ws.send(_message(_prom(0.1, at=t - 60), _kuma("up", at=t - 60), _loki()))
    assert await _attendre(lambda: len(_vue(http, auth)["sources"]) == 3)
    v = _vue(http, auth)
    assert {x["kind"] for x in v["sources"]} == {"prometheus", "uptime_kuma", "loki"} and not v["alertes"]
    # Requête au-delà du seuil critique : panne ; moniteur Kuma en panne : panne.
    await ws.send(_message(_prom(3.5), _kuma("down"), _loki()))
    assert await _attendre(lambda: len([x for x in _alertes(http, auth) if x["regle"] == "suivi"]) == 2)
    al = {x["titre"]: x for x in _alertes(http, auth) if x["regle"] == "suivi"}
    assert al["demo · Erreurs 5xx à 3,5 r/s"]["gravite"] == "panne" and al["demo · Site en panne (Uptime Kuma)"]["gravite"] == "panne"
    v = _vue(http, auth)
    etq = {(s["cle"], s["etiquette"]) for s in v["series"]}
    assert ("prom", "prometheus/erreurs_5xx") in etq and ("kuma", "kuma/Site") in etq
    # Sous le seuil critique mais au-delà de warn : atténuée en alerte, même identifiant ; sous warn : fermée.
    ident = al["demo · Erreurs 5xx à 3,5 r/s"]["id"]
    await ws.send(_message(_prom(1.0), _kuma("up"), _loki()))
    assert await _attendre(lambda: any(x["id"] == ident and x["gravite"] == "alerte" for x in _alertes(http, auth)))
    assert not any("Uptime Kuma" in x["titre"] for x in _alertes(http, auth))
    await ws.send(_message(_prom(0.1), _kuma("up"), _loki()))
    assert await _attendre(lambda: not any(x["regle"] == "suivi" for x in _alertes(http, auth)))
    # Source injoignable trois lectures de suite : alerte ; une lecture rejouée (même date) ne compte pas deux fois.
    for i in range(3):
        m = _message(_prom(None, at=int(time.time()) + i, ok=False, erreur="injoignable : connection refused"), _kuma("up"), _loki())
        await ws.send(m)
        if i == 2:
            await ws.send(m)
    assert await _attendre(lambda: any("injoignable" in x["titre"] for x in _alertes(http, auth)))
    assert next(x for x in _vue(http, auth)["sources"] if x["name"] == "prometheus")["echecs"] == 3
    # Source retirée du manifeste : ses alertes se ferment.
    await ws.send(_message(_kuma("up"), _loki()))
    assert await _attendre(lambda: not any(x["regle"] == "suivi" for x in _alertes(http, auth)))
    await ws.close()


@pytest.mark.asyncio
async def test_recherche_loki_relayee_et_actualiser(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "suivi-loki")
    await ws.send(_message(_loki(), _prom(0.1)))
    assert await _attendre(lambda: len(_vue(http, auth)["sources"]) == 2)
    # Flux non déclaré, source inconnue ou d'un autre genre : refusés avant de déranger l'agent.
    assert http.get("/v1/projets/demo/suivi/loki?source=loki&flux=3", headers=auth).status_code == 422
    assert http.get("/v1/projets/demo/suivi/loki?source=prometheus", headers=auth).status_code == 404
    assert http.get("/v1/projets/demo/suivi/loki?source=inconnue", headers=auth).status_code == 404
    url = "/v1/projets/demo/suivi/loki?source=loki&flux=0&texte=refus%C3%A9&limite=50"
    demande = asyncio.create_task(asyncio.to_thread(http.get, url, headers=auth))
    m = json.loads(await asyncio.wait_for(ws.recv(), 10))
    assert m["type"] == "loki_request" and m["request"]["stream"] == 0 and m["request"]["text"] == "refusé" and m["request"]["limit"] == 50
    # Une réponse à un autre identifiant n'est remise à personne.
    await ws.send(json.dumps({"type": "loki", "id": "lki_inconnu", "lines": [{"text": "intrus"}]}))
    ligne = {"at": int(time.time() * 1000), "labels": "container=kaloum-shop-api_core-1", "text": "paiement refusé token=••••"}
    await ws.send(json.dumps({"type": "loki", "id": m["request"]["id"], "lines": [ligne], "truncated": False, "query": '{compose_project="kaloum-shop"} |= "refusé"'}))
    rep = await asyncio.wait_for(demande, 10)
    assert rep.status_code == 200 and rep.json()["lines"] == [ligne] and "intrus" not in rep.text
    # « Actualiser » : un message à l'agent, rien d'autre.
    assert http.post("/v1/projets/demo/suivi/actualiser", headers=auth).status_code == 202
    assert json.loads(await asyncio.wait_for(ws.recv(), 10)) == {"type": "observability_refresh"}
    await ws.close()
