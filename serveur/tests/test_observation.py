"""Écrans fidèles : séries « Observer un service », journaux relayés, réglages, pause et retrait,
garde « montant inhabituel » (D81-D85)."""

import asyncio
import base64
import json
import time

import pytest
from test_connexion import _attendre
from test_previsualisations import _resultat
from test_surveillance import _mesures, _projet, _sonde

GARDE = {"above": 5000000, "times_average": 3, "unit": "GNF"}
SEQUESTRE = {
    "id": "escrow.release",
    "label": "Débloquer un séquestre",
    "level": "double",
    "environments": ["production"],
    "params": [
        {"name": "delivery_id", "label": "Livraison", "type": "int", "required": True, "min": 1},
        {"name": "amount", "label": "Montant", "type": "int", "required": True, "min": 1, "unusual": GARDE},
    ],
    "service": "api_core",
    "command": ["python", "-m", "app.ops.sequestres", "release", "--delivery", "{delivery_id}", "--amount", "{amount}"],
}
SOCLE = [
    {"id": i, "label": lib, "level": n, "environments": [], "params": []}
    for i, lib, n in (("core.project.pause", "Mettre le projet en pause", "single"), ("core.project.remove", "Retirer le projet", "double"))
]


def _inventaire(etat=None, topologie=None):
    return {
        "type": "inventory",
        "services": [],
        "manifest": {"project": "demo", "label": "Démo", "sha256": "ab" * 32, "environments": ["production", "preproduction"], "declarations": [SEQUESTRE, *SOCLE]},
        "project_state": etat or {"paused": False, "removed": False},
        "topology": topologie,
    }


@pytest.mark.asyncio
async def test_mesures_et_series_par_fenetre(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "observer")
    t = int(time.time())
    for i, cpu in enumerate((3.0, 5.0)):
        await ws.send(
            json.dumps(
                {
                    "type": "metrics",
                    "at": t - 60 + i * 30,
                    "interval": 30,
                    "containers": [{"service": "api", "env": "", "name": "demo-api-1", "cpu": cpu, "mem": 2_000_000, "mem_limit": 8_000_000}],
                    "requests": [
                        {
                            "service": "web",
                            "env": "production",
                            "count": 10,
                            "errors": 1,
                            "p50_ms": 4,
                            "p95_ms": 40,
                            "p99_ms": 90,
                            "routes": [{"route": "GET /v1/x/:id", "count": 10}],
                        }
                    ],
                }
            )
        )
    await ws.send(_mesures(_sonde(True, latence=12)))
    await ws.send(_mesures(_sonde(True, latence=30)))
    # Valeurs aberrantes ou mal formées : ignorées sans faire tomber la connexion.
    await ws.send(json.dumps({"type": "metrics", "containers": [{"service": "api", "cpu": "beaucoup"}, "x"], "requests": "non"}))

    def series():
        return http.get("/v1/projets/demo/mesures?fenetre=3600", headers=auth).json()

    assert await _attendre(lambda: len([x for x in series()["series"] if x["cle"] == "sonde"]) == 1)
    m = series()
    assert m["cases"] == 60 and m["pas"] == 60
    par = {(x["cle"], x["service"]): x for x in m["series"]}
    cpu = [v for v in par[("cpu", "api")]["moy"] if v is not None]
    assert sorted(cpu) in ([3.0, 5.0], [4.0])
    assert sum(v for v in par[("req", "web")]["somme"] if v) == 20 and sum(v for v in par[("err", "web")]["somme"] if v) == 2
    assert [x["etiquette"] for x in m["series"] if x["cle"] == "route"] == ["GET /v1/x/:id"]
    sonde = [v for v in par[("sonde", "api")]["p50"] if v is not None]
    assert sonde and min(sonde) >= 12  # centiles exacts des mesures brutes de la sonde
    # Filtre par service, fenêtre bornée.
    assert {x["service"] for x in http.get("/v1/projets/demo/mesures?fenetre=3600&service=web", headers=auth).json()["series"]} == {"web"}
    assert http.get("/v1/projets/demo/mesures?fenetre=10", headers=auth).status_code == 422
    assert http.get("/v1/projets/inconnu/mesures", headers=auth).status_code == 404
    await ws.close()


@pytest.mark.asyncio
async def test_journaux_relayes_sans_etre_gardes(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "journaux")
    url = "/v1/projets/demo/journaux?niveau=warn&services=api,web&texte=retrait&limite=50"
    demande = asyncio.create_task(asyncio.to_thread(http.get, url, headers=auth))
    m = json.loads(await asyncio.wait_for(ws.recv(), 10))
    assert m["type"] == "logs_request"
    r = m["request"]
    assert r["min_level"] == "warn" and r["services"] == ["api", "web"] and r["text"] == "retrait" and r["limit"] == 50 and r["until"] > r["since"]
    # Une réponse à un AUTRE identifiant n'est remise à personne.
    await ws.send(json.dumps({"type": "logs", "id": "jrn_inconnu", "lines": [{"text": "intrus"}]}))
    ligne = {"at": int(time.time() * 1000), "service": "api", "level": "error", "text": "Retrait 311 : numéro ••••", "masked": 1, "stream": "stdout"}
    await ws.send(
        json.dumps(
            {
                "type": "logs",
                "id": r["id"],
                "lines": [ligne],
                "total": 1,
                "read": 7,
                "truncated": False,
                "histogram": {"start": r["since"], "step": 60000, "counts": [1], "errors": [1]},
            }
        )
    )
    rep = await asyncio.wait_for(demande, 10)
    assert rep.status_code == 200, rep.text
    corps = rep.json()
    assert corps["lines"] == [ligne] and corps["read"] == 7 and corps["agent"]["id"] == a.id
    # Agent hors ligne : 503 explicite (rien n'est inventé).
    await ws.close()
    await asyncio.sleep(0.3)
    assert (await asyncio.to_thread(http.get, "/v1/projets/demo/journaux", headers=auth)).status_code == 503


@pytest.mark.asyncio
async def test_reglages_pause_et_retrait(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "reglages")
    topologie = {
        "machine": {"cpus": 8, "memory": 16 << 30, "os": "Ubuntu 24.04"},
        "compose": [{"service": "api", "image": "x", "depends_on": ["db"], "declared": True}],
        "containers": [],
    }
    await ws.send(json.dumps(_inventaire(topologie=topologie)))
    assert await _attendre(lambda: http.get("/v1/projets/demo", headers=auth).json().get("topologie") is not None)
    g = http.get("/v1/projets/demo/reglages", headers=auth).json()
    assert g["id"].startswith("prj_") and g["signatures"]["expiration_s"] == 300 and g["signatures"]["appareils_production"] == 2
    assert g["signatures"]["gardes"] == [
        {"action": "escrow.release", "libelle": "Débloquer un séquestre", "param": "amount", **{k: GARDE[k] for k in ("above", "times_average", "unit")}}
    ]
    assert [(e["nom"], e["protege"], e["signatures_max"]) for e in g["environnements"]] == [("production", True, 2), ("preproduction", False, 2)]
    assert [m["role"] for m in g["membres"]] == ["propriétaire"] and g["membres"][0]["vous"] and g["membres"][0]["passkeys"] == 1
    # Pause annoncée par l'agent (après un ordre core.project.pause exécuté) : visible ; retrait : le projet disparaît.
    await ws.send(json.dumps(_inventaire(etat={"paused": True, "removed": False})))
    assert await _attendre(lambda: http.get("/v1/projets/demo", headers=auth).json()["en_pause"] is True)
    assert http.get("/v1/projets", headers=auth).json()[0]["en_pause"] is True
    await ws.send(json.dumps(_inventaire(etat={"paused": False, "removed": True})))
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() == [])
    assert http.get("/v1/projets/demo", headers=auth).status_code == 404
    # Rien n'est effacé : le journal de l'espace reste lisible.
    assert http.get("/v1/journal/verification", headers=auth).status_code == 200
    await ws.close()


@pytest.mark.asyncio
async def test_garde_montant_inhabituel(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "garde")
    await ws.send(json.dumps(_inventaire()))
    assert await _attendre(lambda: any(d["id"] == "escrow.release" for d in http.get("/v1/projets/demo", headers=auth).json()["actions"]))

    def preparer(montant, verifie=()):
        return http.post(
            "/v1/ordres/preparation",
            json={"projet": "demo", "env": "production", "action": "escrow.release", "params": {"delivery_id": 42, "amount": montant}, "verifie": list(verifie)},
            headers=auth,
        )

    def octets_de(r):
        return json.loads(base64.urlsafe_b64decode(r.json()["octets"] + "=="))

    def verifier(ordre_id, params=("amount",)):
        return http.post(f"/v1/ordres/{ordre_id}/verification", json={"params": list(params)}, headers=auth)

    # Seuil fixe : préparé SANS vérification ; la relecture signale la garde, la case cochée refait les octets.
    r = preparer(6_000_000)
    assert r.status_code == 201, r.text
    assert "verified" not in octets_de(r) and r.json()["gardes"][0]["raison"] == "seuil" and "verifie_le" not in r.json()["gardes"][0]
    o = r.json()
    v = verifier(o["id"])
    assert v.status_code == 200, v.text
    apres = octets_de(v)
    assert apres["id"] == o["id"] and apres["expires_at"] == octets_de(r)["expires_at"] and abs(apres["verified"]["amount"] - time.time()) < 60
    assert v.json()["defi"] != o["defi"] and v.json()["gardes"][0]["verifie_le"] == apres["verified"]["amount"]
    detail = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert detail["gardes"][0]["valeur"] == 6_000_000 and detail["octets"] == v.json()["octets"]
    assert verifier(o["id"], ["delivery_id"]).status_code == 422  # pas de garde sur ce paramètre
    # Cochée d'avance dans le formulaire : directement dans les octets.
    r = preparer(6_000_000, ["amount"])
    assert r.status_code == 201 and set(octets_de(r)["verified"]) == {"amount"}
    # Sous la garde : aucune vérification ajoutée, même si la case a été envoyée.
    r = preparer(100_000, ["amount"])
    assert r.status_code == 201 and "verified" not in octets_de(r) and r.json()["gardes"] == []
    # Multiple de la moyenne : 3 exécutions réussies à 300 000 en moyenne → 1 250 000 est inhabituel (4,2 fois).
    for montant in (300_000, 250_000, 350_000):
        o = preparer(montant).json()
        await ws.send(json.dumps(_resultat(a, base64.urlsafe_b64decode(o["octets"] + "=="))))
    assert await _attendre(lambda: bool(preparer(1_250_000).json()["gardes"]))
    g = preparer(1_250_000).json()["gardes"][0]
    assert g["raison"] == "moyenne" and g["moyenne"] == 300_000 and g["facteur"] == 4.2 and g["unite"] == "GNF"
    await ws.close()


@pytest.mark.asyncio
async def test_reglages_faits_reels_et_libelle(serveur, http):
    """Réglages : dépôt depuis `source`, domaines (zones + DNS), canaux du projet, interrupteurs ; libellé éditable."""
    from test_canaux import JETON, _sql
    from test_equipe import _membre

    pk, auth, a, ws = await _projet(serveur, http, "reglages-faits")
    inv = _inventaire()
    inv["source"] = {
        "env": "production",
        "path": "/opt/demo",
        "branch": "develop",
        "head": {"sha": "b7" * 20, "subject": "Fusion #214", "author": "x", "at": 1795049026},
    }
    inv["switches"] = [{"id": "maintenance", "label": "Site en maintenance", "kind": "file", "state": "off", "environments": ["production"]}]
    # Étape 3 : découverte annoncée par l'agent (le central la borne ; un champ inconnu ne passe pas).
    inv["decouverte"] = {
        "at": 1795049000,
        "projects": 2,
        "other_projects": ["blog"],
        "untracked": [{"projet": "demo", "service": "cache", "image": "redis:7", "etat": "running", "construit": False, "postgres": False, "env": ["X=y"]}],
        "proposal": {"compose_projet": "demo", "services": ["web", "cache"], "backups": [], "source": False, "yaml": "version: 1"},
    }
    inv["connectors"] = [
        {
            "name": "cloudflare",
            "provider": "cloudflare",
            "env": "production",
            "status": "ok",
            "sections": [{"kind": "zones", "items": [{"id": "z1", "title": "demo.example", "state": "active"}]}],
        }
    ]
    await ws.send(json.dumps(inv))
    await ws.send(
        json.dumps(
            {
                "type": "dns_report",
                "report": {
                    "at": 1795075432,
                    "records": [
                        {"name": "demo.example", "type": "A", "ok": True, "values": ["1.2.3.4"], "expected": ["1.2.3.4"]},
                        {"name": "www.demo.example", "type": "CNAME", "ok": False, "values": [], "expected": ["demo.example"], "missing": ["demo.example"]},
                    ],
                },
            }
        )
    )
    r = http.post("/v1/canaux", json={"type": "telegram", "libelle": "Astreinte", "jeton": JETON, "chat": "-100123"}, headers=auth)
    assert r.status_code == 201, r.text

    def lire():
        return http.get("/v1/projets/demo/reglages", headers=auth).json()

    assert await _attendre(lambda: lire().get("source") is not None and lire()["integrations"]["dns"]["enregistrements"] == 2)
    g = lire()
    assert g["decouverte"]["untracked"] == [{"projet": "demo", "service": "cache", "image": "redis:7", "etat": "running", "construit": False, "postgres": False}]
    assert g["decouverte"]["other_projects"] == ["blog"] and g["decouverte"]["proposal"]["compose_projet"] == "demo"
    assert g["source"] == {
        "chemin": "/opt/demo",
        "branche": "develop",
        "env": "production",
        "commit": "b7" * 20,
        "sujet": "Fusion #214",
        "le": 1795049026,
        "erreur": None,
    }
    assert g["integrations"]["domaines"] == ["demo.example"]
    assert g["integrations"]["dns"] == {"enregistrements": 2, "conformes": 1, "noms": ["demo.example", "www.demo.example"]}
    assert [(k["libelle"], k["type"], k["actif"]) for k in g["integrations"]["canaux"]] == [("Astreinte", "telegram", True)]
    assert JETON not in json.dumps(g)
    assert g["interrupteurs"] == [{"id": "maintenance", "libelle": "Site en maintenance", "etat": "off", "envs": ["production"], "erreur": None}]

    # Libellé : rogné, borné, sans caractère de contrôle ; inscrit au journal ; le nom technique ne change pas.
    assert http.put("/v1/projets/demo/libelle", json={"libelle": "   "}, headers=auth).status_code == 422
    assert http.put("/v1/projets/demo/libelle", json={"libelle": "x" * 81}, headers=auth).status_code == 422
    assert http.put("/v1/projets/demo/libelle", json={"libelle": "a\x07b"}, headers=auth).status_code == 422
    r = http.put("/v1/projets/demo/libelle", json={"libelle": "  Boutique   en ligne "}, headers=auth)
    assert r.status_code == 200 and r.json() == {"nom": "demo", "libelle": "Boutique en ligne"}
    assert lire()["libelle"] == "Boutique en ligne" and lire()["nom"] == "demo"
    assert http.put("/v1/projets/inconnu/libelle", json={"libelle": "x"}, headers=auth).status_code == 404
    assert http.get("/v1/journal/verification", headers=auth).status_code == 200

    # Droits : un lecteur ne renomme pas.
    await _sql("UPDATE espaces SET formule = 'equipe' WHERE slug = 'reglages-faits'")
    _, auth_lecteur, _, _ = _membre(http, auth, {"production": "lecteur", "preproduction": "lecteur"}, "Awa", "awa@exemple.com", pk, auth)
    assert http.put("/v1/projets/demo/libelle", json={"libelle": "Autre"}, headers=auth_lecteur).status_code == 403
    assert lire()["libelle"] == "Boutique en ligne"
    await ws.close()
