"""Assistant de diagnostic (lot 1) : relais « Expliquer » vers l'agent, réponse rangée et nettoyée, refus lisibles.

L'agent rassemble et masque le contexte et appelle l'API Claude ; le central relaie, range et ne décide de rien."""

from __future__ import annotations

import asyncio
import json
import time

import pytest
from conftest import inscrire
from test_connexion import _attendre
from test_cycle import sql
from test_procedures import _agent

from kantama_central import diagnostics


def test_resultat_propre_liste_blanche():
    x = diagnostics.resultat_propre(
        {
            "summary": "api redémarre en boucle",
            "causes": [{"cause": "postgres arrêté", "evidence": ["connexion refusée"], "secret": "ne doit pas passer"}],
            "checks": ["état de postgres", 42],
            "actions": [{"action_id": "core.service.restart", "label": "Redémarrer", "params": {"service": "api", "x": 1}, "why": "relancer"}],
            "confidence": "certaine",
            "prompt": "le contexte envoyé à Anthropic",
        }
    )
    assert x["resume"] == "api redémarre en boucle" and x["confiance"] == "faible"
    assert x["causes"] == [{"cause": "postgres arrêté", "indices": ["connexion refusée"]}]
    assert x["verifications"] == ["état de postgres"]
    assert x["actions"][0]["params"] == {"service": "api"}
    assert "prompt" not in json.dumps(x) and "ne doit pas passer" not in json.dumps(x)


async def _demande_recue(ws) -> dict:
    for _ in range(20):
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if m.get("type") == "diagnostic_request":
            return m["request"]
    raise AssertionError("aucune demande de diagnostic relayée")


async def _inventaire(ws, projet: str, assistant: dict | None):
    from test_procedures import DECLARATIONS, SOCLE_J, _manifeste

    inv = {"type": "inventory", "services": [], "manifest": _manifeste(projet, [*DECLARATIONS, *SOCLE_J])}
    if assistant is not None:
        inv["assistant"] = assistant
    await ws.send(json.dumps(inv))


@pytest.mark.asyncio
async def test_expliquer_une_alerte(serveur, http):
    _, auth = inscrire(http, "diag-esp")
    a, ws = await _agent(serveur, http, auth, "boutique")
    url = "/v1/projets/boutique/diagnostics"
    espace = sql("SELECT espace_id FROM projets WHERE nom = 'boutique' AND espace_id IN (SELECT espace_id FROM agents WHERE id = $1)", a.id)[0][0]
    t = int(time.time())
    sql(
        "INSERT INTO alertes (id, espace_id, projet, regle, cle, titre, detail, gravite, etat, ouverte_le, maj_le, donnees) "
        "VALUES ('alr_diag1', $1, 'boutique', 'sonde', 'k', 'api ne répond plus', 'HTTP 502', 'panne', 'ouverte', $2, $2, '{}')",
        espace,
        t,
    )
    corps = {"sujet": "alert", "ref": "alr_diag1", "question": "pourquoi ?"}

    # Agent qui n'annonce pas d'assistant (ancien ou non déclaré) : refus lisible.
    r = http.post(url, json=corps, headers=auth)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "assistant_non_active"

    # Déclaré mais clé absente.
    await _inventaire(ws, "boutique", {"enabled": True, "key_set": False, "env": "production", "variable": "ANTHROPIC_API_KEY", "daily_limit": 20, "remaining": 20})
    assert await _attendre(lambda: http.get(url, headers=auth).json()["etat"]["annonce"])
    r = http.post(url, json=corps, headers=auth)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "cle_absente" and "ANTHROPIC_API_KEY" in r.json()["detail"]["message"]

    # Clé réglée : la demande part à l'agent avec ce que le central sait de l'alerte.
    await _inventaire(ws, "boutique", {"enabled": True, "key_set": True, "env": "production", "variable": "ANTHROPIC_API_KEY", "daily_limit": 20, "remaining": 19})
    assert await _attendre(lambda: http.get(url, headers=auth).json()["etat"]["cle_reglee"])
    r = http.post(url, json=corps, headers=auth)
    assert r.status_code == 202, r.text
    did = r.json()["id"]
    req = await _demande_recue(ws)
    assert req["id"] == did and req["subject"] == "alert" and req["context"]["title"] == "api ne répond plus" and req["question"] == "pourquoi ?"
    assert http.get(f"{url}/{did}", headers=auth).json()["statut"] == "en_cours"

    # Réponse de l'agent : rangée, nettoyée ; ni contexte ni champ inconnu.
    await ws.send(
        json.dumps(
            {
                "type": "diagnostic_result",
                "id": did,
                "status": "ok",
                "model": "claude-opus-5-5",
                "usage": {"input_tokens": 1500, "output_tokens": 300},
                "result": {
                    "summary": "La sonde échoue : api est arrêté.",
                    "causes": [{"cause": "api arrêté", "evidence": ["HTTP 502"]}],
                    "checks": ["journaux d'api"],
                    "actions": [{"action_id": "core.service.restart", "label": "Redémarrer", "params": {"service": "api"}, "why": "relancer"}],
                    "confidence": "moyenne",
                    "context_sent": "NE DOIT PAS ÊTRE GARDÉ",
                },
            }
        )
    )
    assert await _attendre(lambda: http.get(f"{url}/{did}", headers=auth).json()["statut"] == "ok")
    d = http.get(f"{url}/{did}", headers=auth).json()
    assert d["resultat"]["confiance"] == "moyenne" and d["resultat"]["actions"][0]["action_id"] == "core.service.restart"
    assert d["usage"]["input_tokens"] == 1500 and "NE DOIT PAS" not in json.dumps(d)
    # Filtre par sujet et référence (panneau d'une alerte).
    assert [x["id"] for x in http.get(url, params={"sujet": "alert", "ref": "alr_diag1"}, headers=auth).json()["diagnostics"]] == [did]

    # Erreur de l'agent (quota, refus…) : rangée avec son code et son message.
    r = http.post(url, json={"sujet": "alert", "ref": "alr_diag1"}, headers=auth)
    did2 = r.json()["id"]
    await _demande_recue(ws)
    await ws.send(json.dumps({"type": "diagnostic_result", "id": did2, "status": "error", "error_code": "refused", "error": "l'assistant a décliné"}))
    assert await _attendre(lambda: http.get(f"{url}/{did2}", headers=auth).json()["statut"] == "erreur")
    assert http.get(f"{url}/{did2}", headers=auth).json()["code"] == "refused"

    # Sujet inconnu de ce projet / mal formé.
    assert http.post(url, json={"sujet": "alert", "ref": "alr_inexistante"}, headers=auth).status_code == 404
    assert http.post(url, json={"sujet": "autre", "ref": "x"}, headers=auth).status_code == 422

    # Quota épuisé annoncé par l'agent : refus avant tout envoi.
    await _inventaire(ws, "boutique", {"enabled": True, "key_set": True, "env": "production", "variable": "ANTHROPIC_API_KEY", "daily_limit": 20, "remaining": 0})
    assert await _attendre(lambda: http.get(url, headers=auth).json()["etat"]["restant"] == 0)
    assert http.post(url, json=corps, headers=auth).json()["detail"]["code"] == "quota"

    # Cloisonnement : un autre espace ne voit ni le projet ni ses diagnostics.
    _, auth2 = inscrire(http, "diag-autre")
    assert http.get(url, headers=auth2).status_code == 404
    assert http.get(f"{url}/{did}", headers=auth2).status_code == 404
    await ws.close()

    # Agent déconnecté : refus lisible.
    await _attendre(lambda: not http.get(url, headers=auth).json()["etat"]["connecte"])
    r = http.post(url, json=corps, headers=auth)
    assert r.status_code == 409 and r.json()["detail"]["code"] in ("agent_hors_ligne", "quota")
