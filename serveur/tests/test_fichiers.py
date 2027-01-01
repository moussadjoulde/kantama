"""Lot N8 : fichiers de configuration (§60, D362 à D369) — ce que fait le CENTRAL : inventaire « config_files » nettoyé (jamais un
contenu), lecture relayée sans être gardée (journal sans contenu), préparation de core.config.apply avec sa pièce jointe
(empreinte signée, formule, fichier modifiable, contenu masqué refusé), résultat signé nettoyé. Ce que l'AGENT garantit
(écriture en place, test, rechargement, ancien contenu remis, refus d'un agent ancien) est essayé sur son code Go
(internal/fichiers, dont un essai avec un vrai nginx ; internal/ordre)."""

import asyncio
import base64
import json
from hashlib import sha256

import asyncpg
import pytest
from conftest import BASE_TEST
from test_connexion import _agent_approuve, _attendre, _ouvrir

from kantama_central import fichiers

ANCIEN = "add_header X-Frame-Options DENY;\n"
NOUVEAU = "add_header X-Frame-Options SAMEORIGIN;\n"
H = lambda t: sha256(t.encode()).hexdigest()  # noqa: E731

DECLARATION = {
    "id": "core.config.apply",
    "label": "Modifier un fichier de configuration",
    "level": "single",
    "levels": {"production": "double"},
    "environments": [],
    "params": [
        {"name": "file", "type": "choice", "required": True, "choices": ["securite"]},
        {"name": "sha256", "type": "string", "required": True, "pattern": "[0-9a-f]{64}", "max_length": 64},
        {"name": "previous_sha256", "type": "string", "required": True, "pattern": "[0-9a-f]{64}", "max_length": 64},
    ],
}
FICHIERS = [
    {
        "id": "securite",
        "label": "En-têtes de sécurité",
        "path": "/opt/kaloum-shop/infra/nginx/securite.conf",
        "env": "production",
        "editable": True,
        "test": ["nginx", "-t"],
        "reload": ["nginx", "-s", "reload"],
        "size": len(ANCIEN),
        "sha256": H(ANCIEN),
        "modified_at": 1,
        "in_source": True,
        "content": "jamais dans l'inventaire",
    },
    {"id": "geo", "label": "Plages", "path": "/opt/x/geo.conf", "env": "production", "editable": False, "size": 99999999},
]


async def _projet(serveur, http, espace):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "config_files": FICHIERS,
                "manifest": {"project": "demo", "label": "Démo", "sha256": "ab" * 32, "environments": ["production"], "declarations": [DECLARATION]},
            }
        )
    )
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return auth, ws


def test_propres_et_bilan():
    p = fichiers.propres(FICHIERS)
    assert "content" not in json.dumps(p) and p[0]["in_source"] is True and p[1]["size"] is None and p[1]["editable"] is False
    assert fichiers.propres("x") is None
    b = fichiers.bilan_propre(
        {
            "id": "securite",
            "before": "a" * 64,
            "wanted": "b" * 64,
            "after": "a" * 64,
            "restored": True,
            "phase": "restored",
            "test": {"command": ["nginx", "-t"], "exit_code": 1, "tail": ["emerg"]},
        }
    )
    assert b["restored"] is True and b["test"]["exit_code"] == 1 and b["reload"] is None
    assert fichiers.bilan_propre({"phase": "pirate"})["phase"] is None


@pytest.mark.asyncio
async def test_lecture_relayee_et_modification_preparee(serveur, http):
    auth, ws = await _projet(serveur, http, "fichiers")
    v = http.get("/v1/projets/demo/fichiers", headers=auth).json()
    assert [f["id"] for f in v["fichiers"]] == ["securite", "geo"] and v["pris_en_charge"] and v["droit"] is False
    # Lecture : relayée à l'agent, réponse rendue telle qu'il l'a masquée, journal sans contenu.
    t = asyncio.create_task(asyncio.to_thread(http.post, "/v1/projets/demo/fichiers/securite/lecture", headers=auth))
    m = json.loads(await asyncio.wait_for(ws.recv(), 10))
    assert m["type"] == "config_request" and m["request"]["file"] == "securite"
    await ws.send(
        json.dumps({"type": "config", "id": m["request"]["id"], "content": ANCIEN, "sha256": H(ANCIEN), "size": len(ANCIEN), "masked": False, "editable": True})
    )
    rep = (await asyncio.wait_for(t, 10)).json()
    assert rep["content"] == ANCIEN and rep["sha256"] == H(ANCIEN) and rep["editable"] is True
    assert http.post("/v1/projets/demo/fichiers/inconnu/lecture", headers=auth).status_code == 404
    j = [e for e in http.get("/v1/journal?derniers=50", headers=auth).json() if e["type"] == "config.lu"]
    assert len(j) == 1 and "X-Frame" not in json.dumps(j)
    # Modification : 402 en Solo (lire reste permis), puis préparée en Équipe avec sa pièce jointe.
    corps = {"contenu": NOUVEAU, "precedent_sha256": H(ANCIEN)}
    r = http.post("/v1/projets/demo/fichiers/securite/modification", json=corps, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "fichiers_config"
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    await c.execute("UPDATE espaces SET formule = 'equipe' WHERE slug = 'fichiers'")
    await c.close()
    assert http.post("/v1/projets/demo/fichiers/geo/modification", json=corps, headers=auth).status_code == 422  # sans test : lecture seule
    assert (
        http.post("/v1/projets/demo/fichiers/securite/modification", json={"contenu": "password ••••;\n", "precedent_sha256": H(ANCIEN)}, headers=auth).status_code == 422
    )
    assert http.post("/v1/projets/demo/fichiers/securite/modification", json={"contenu": ANCIEN, "precedent_sha256": H(ANCIEN)}, headers=auth).status_code == 422
    assert http.post("/v1/projets/demo/fichiers/securite/modification", json={"contenu": NOUVEAU, "precedent_sha256": "c" * 64}, headers=auth).status_code == 409
    # Par la préparation générique : refusée (le contenu joint manquerait).
    g = http.post(
        "/v1/ordres/preparation",
        json={"projet": "demo", "env": "production", "action": "core.config.apply", "params": {"file": "securite", "sha256": H(NOUVEAU), "previous_sha256": H(ANCIEN)}},
        headers=auth,
    )
    assert g.status_code == 422
    r = http.post("/v1/projets/demo/fichiers/securite/modification", json=corps, headers=auth)
    assert r.status_code == 201, r.text
    o = r.json()
    signe = json.loads(base64.urlsafe_b64decode(o["octets"] + "=" * (-len(o["octets"]) % 4)))
    assert o["action"] == "core.config.apply" and o["niveau"] == "double" and o["requises"] == 2
    assert signe["params"] == {"file": "securite", "sha256": H(NOUVEAU), "previous_sha256": H(ANCIEN)}
    joint = base64.urlsafe_b64decode(o["fichier_joint"]["octets"] + "=" * (-len(o["fichier_joint"]["octets"]) % 4)).decode()
    assert joint == NOUVEAU and "octets" not in json.dumps(o["politique_jointe"] or {})
    # Le détail de l'ordre rend la même pièce (pour le second appareil).
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["fichier_joint"]["octets"] == o["fichier_joint"]["octets"]
    await ws.close()
