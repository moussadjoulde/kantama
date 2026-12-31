"""Lot N9 : sécurité de l'hôte (§61, D370 à D375) — ce que fait le CENTRAL : relevé « host_security » nettoyé et borné (une
adresse non tronquée n'est jamais gardée), alertes `securite` ouvertes et résolues, vue de la page Serveur. Ce que l'AGENT
garantit (lecture sans commande, adresses tronquées, aucune ligne brute) est essayé sur son code Go (internal/securite)."""

import json
import time

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

from kantama_central import securite


def _releve(**sur):
    t = int(time.time())
    r = {
        "at": t,
        "updates": {"known": True, "pending": 14, "security": 7, "computed_at": t - 60},
        "reboot": {"known": True, "required": True, "since": t - 9 * 86400, "packages": ["linux-image-6.8.0-49-generic"]},
        "ssh": {
            "log_known": True,
            "log": "/var/log/auth.log",
            "accepted": [
                {"user": "root", "method": "password", "from": "203.0.113.0/24", "at": t - 100},
                {"user": "deploy", "method": "publickey", "from": "203.0.113.45", "at": t},
            ],
            "accepted_count": 2,
            "failed": 12,
            "failed_sources": 3,
            "config_known": True,
            "permit_root_login": "yes",
            "password_authentication": "yes",
            "ligne_brute": "Accepted password for root from 203.0.113.45",
        },
        "firewall": {"known": True, "enabled": True, "rules": [{"action": "allow", "proto": "tcp", "port": "22", "from": "198.51.100.7/32", "direction": "in"}]},
    }
    for k, v in sur.items():
        r[k] = {**r[k], **v}
    return r


def test_propre_et_constats():
    x = securite.propre(_releve())
    brut = json.dumps(x)
    assert "203.0.113.45" not in brut and "198.51.100" not in brut and "ligne_brute" not in brut
    assert x["ssh"]["accepted"][1]["from"] == "masquée" and x["firewall"]["rules"][0]["from"] == "restreint"
    assert sorted(c[0] for c in securite.constats(x, int(time.time()))) == ["maj", "redemarrage", "ssh_root"]
    y = securite.propre(_releve(reboot={"since": int(time.time()) - 86400}, updates={"security": 0}, ssh={"password_authentication": "no"}))
    assert securite.constats(y, int(time.time())) == []
    assert securite.propre("x") is None


@pytest.mark.asyncio
async def test_releve_alertes_et_vue(serveur, http):
    pk, auth, a = _agent_approuve(http, "securite")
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
    v = http.get("/v1/projets/demo/securite", headers=auth).json()
    assert v["releve"] is None and v["droit"] is True
    await ws.send(json.dumps({"type": "host_security", "report": _releve()}))
    assert await _attendre(lambda: http.get("/v1/projets/demo/securite", headers=auth).json()["releve"] is not None)
    v = http.get("/v1/projets/demo/securite", headers=auth).json()
    assert v["releve"]["updates"]["security"] == 7 and "203.0.113.45" not in json.dumps(v)

    def regles():
        alertes = http.get("/v1/alertes", headers=auth).json()["alertes"]
        return sorted(x["titre"].split(" · ")[0] for x in alertes if x["regle"] == "securite" and x["etat"] != "resolue")

    assert await _attendre(lambda: len(regles()) == 3)
    assert regles() == ["7 mise(s) à jour de sécurité en attente", "Connexion root par mot de passe permise", "Redémarrage requis depuis 9 jours"]
    # Relevé suivant : mises à jour faites, redémarré, mots de passe refusés : tout se résout.
    await ws.send(
        json.dumps({"type": "host_security", "report": _releve(updates={"pending": 0, "security": 0}, reboot={"required": False}, ssh={"password_authentication": "no"})})
    )
    assert await _attendre(lambda: regles() == [])
    await ws.close()
