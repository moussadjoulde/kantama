"""Tests de fumée après déploiement — ce que fait le CENTRAL : rapport nettoyé par liste blanche ; échec → alerte « fumee »
(canaux prévenus comme pour toute alerte) et retour arrière PROPOSÉ, préparé seulement au clic, pré-rempli ; réussite
(déploiement suivant ou vérifications relancées) → alerte résolue ; « Relancer les vérifications » envoie « smoke_check » ;
cloisonnement. Ce que l'AGENT garantit (appels depuis le serveur, essais, ni corps ni en-têtes) est essayé en Go
(internal/fumee)."""

import asyncio
import json
from types import SimpleNamespace

import pytest
from conftest import inscrire
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from test_connexion import _attendre
from test_cycle import _manifeste
from test_domaine import entreprise
from test_procedures import _agent
from test_surveillance import _alertes, _types

from kantama_central import compose, fumee
from kantama_central.config import reglages
from kantama_central.modeles import Agent
from outils import de64

A, AVANT = "a" * 40, "0" * 40
PARAMS = [
    {"name": "commit", "type": "string", "required": True, "pattern": "[0-9a-f]{40}", "max_length": 40},
    {"name": "services", "type": "string", "required": True, "pattern": "[a-z][a-z0-9_-]*(?:,[a-z][a-z0-9_-]*)*", "max_length": 4096},
    {"name": "after_deploy", "type": "choice", "required": True, "choices": ["nginx.reload"]},
]
DECLS = [
    {"id": "core.compose.deploy", "label": "Déployer un commit (compose)", "level": "single", "environments": ["production"], "params": PARAMS},
    {"id": "core.compose.rollback", "label": "Revenir à un commit déjà déployé (compose)", "level": "single", "environments": ["production"], "params": PARAMS},
]


def _rapport(ok: bool) -> dict:
    return {
        "status": "passed" if ok else "failed",
        "at": 1795000000,
        "duration_ms": 1200,
        "checks": [
            {"name": "accueil", "url": "https://boutique.test/", "expect": 200, "status": 200, "ok": True, "attempts": 1, "duration_ms": 80},
            {
                "name": "api",
                "url": "https://boutique.test/api",
                "expect": 200,
                "status": 200 if ok else 502,
                "ok": ok,
                "attempts": 1 if ok else 3,
                "duration_ms": 40,
                **({} if ok else {"reason": "code 502 au lieu de 200"}),
            },
        ],
    }


def _ordre(rapport: dict, rollback=False) -> SimpleNamespace:
    bilan = compose.bilan_propre(
        {
            "commit": AVANT if rollback else A,
            "previous": A if rollback else AVANT,
            "services": ["api_core", "web"],
            "rollback": rollback,
            "phase": "done",
            "after_deploy": [{"action": "nginx.reload", "status": "succeeded"}],
            "smoke": rapport,
        }
    )
    # Procédure « Mettre en production » : le bilan compose est dans l'étape.
    return SimpleNamespace(id="ord_fumee", projet="boutique", env="production", resultat={"steps": [{"step": 2, "action": "core.compose.deploy", "compose": bilan}]})


def test_rapport_liste_blanche():
    x = compose.fumee_propre({**_rapport(False), "headers": {"Set-Cookie": "SECRET"}, "checks": [{**_rapport(False)["checks"][1], "body": "SECRET"}]})
    assert "SECRET" not in json.dumps(x) and x["status"] == "failed" and x["checks"][0]["reason"] == "code 502 au lieu de 200"
    assert compose.fumee_propre({"status": "inventé"}) is None


async def _juger(agent_id: str, o) -> None:
    """Comme à la réception d'un résultat signé (ws.py) ; connexion propre au test (le serveur tourne dans une autre
    boucle)."""
    moteur = create_async_engine(reglages().base_url)
    try:
        async with async_sessionmaker(moteur, expire_on_commit=False)() as s:
            a = await s.get(Agent, agent_id)
            await fumee.juger_ordre(s, [], a, o)
            await s.commit()
    finally:
        await moteur.dispose()


@pytest.mark.asyncio
async def test_echec_alerte_et_retour_propose(serveur, http):
    pk, auth = inscrire(http, "fumee")
    entreprise("fumee", "equipe")
    a, ws = await _agent(serveur, http, auth, "boutique", procs=None, decls=DECLS)
    # L'agent annonce son clone de travail (cible de retour arrière) et ses tests de fumée.
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "manifest": _manifeste("boutique", DECLS),
                "source": {
                    "path": "/srv/b",
                    "env": "production",
                    "remote": "origin",
                    "branch": "main",
                    "services": ["api_core", "web"],
                    "after_deploy": ["nginx.reload"],
                    "head": {"sha": A, "subject": "fix"},
                    "commits": [{"sha": A, "subject": "fix"}],
                    "rollback_targets": [AVANT],
                },
                "smoke": {"checks": ["accueil", "api"]},
            }
        )
    )
    url = "/v1/projets/boutique/fumee"
    assert await _attendre(lambda: http.get(url, headers=auth).json()["declares"] == ["accueil", "api"])
    assert http.get(url, headers=auth).json()["echec"] is None
    # Sans échec en cours : rien à proposer.
    assert http.post(f"{url}/retour", headers=auth).json()["detail"]["code"] == "sans_retour"

    # Déploiement réussi, fumée en échec : alerte « fumee » ; AUCUN ordre préparé d'office.
    await _juger(a.id, _ordre(_rapport(False)))
    e = http.get(url, headers=auth).json()["echec"]
    assert e["commit"] == A and e["retour"] == {"commit": AVANT, "services": "api_core,web", "after_deploy": "nginx.reload"}
    al = next(x for x in _alertes(http, auth) if x["regle"] == "fumee")
    assert al["titre"].startswith("Tests de fumée en échec après le déploiement de aaaaaaa") and "api : code 502" in al["detail"]
    assert "fumee.echec" in _types(http, auth) and "ordre.prepare" not in _types(http, auth)

    # « Relire et signer le retour arrière » : core.compose.rollback pré-rempli, préparé MAINTENANT.
    r = http.post(f"{url}/retour", headers=auth)
    assert r.status_code == 201, r.text
    contenu = json.loads(de64(r.json()["octets"]))
    assert contenu["action"] == "core.compose.rollback" and contenu["params"] == {"commit": AVANT, "services": "api_core,web", "after_deploy": "nginx.reload"}

    # « Relancer les vérifications » : smoke_check envoyé à l'agent (lecture seule).
    assert http.post(f"{url}/verification", headers=auth).status_code == 202
    for _ in range(20):
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if m.get("type") == "smoke_check":
            break
    else:
        raise AssertionError("smoke_check non transmis")
    # Le rapport relancé passe : l'alerte se résout.
    await ws.send(json.dumps({"type": "smoke_report", "commit": A, "report": _rapport(True)}))
    assert await _attendre(lambda: not any(x["regle"] == "fumee" for x in _alertes(http, auth)))
    assert http.get(url, headers=auth).json()["echec"] is None

    # Nouvel échec puis déploiement suivant dont la fumée passe : résolu aussi.
    await _juger(a.id, _ordre(_rapport(False)))
    assert any(x["regle"] == "fumee" for x in _alertes(http, auth))
    await _juger(a.id, _ordre(_rapport(True), rollback=True))
    assert not any(x["regle"] == "fumee" for x in _alertes(http, auth))

    # Cloisonnement : un autre espace ne voit ni le projet ni l'échec.
    _, auth2 = inscrire(http, "fumee-autre")
    assert http.get(url, headers=auth2).status_code == 404
    assert http.post(f"{url}/retour", headers=auth2).status_code == 404
    await ws.close()
