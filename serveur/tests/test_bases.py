"""Lot N6 : console SQL en lecture seule (§58, D348 à D355) — ce que fait le CENTRAL : bases annoncées, relais d'une lecture
déclarée ou libre (formule, gestionnaire, base qui le permet), journal sans valeurs, réponse jamais gardée. La lecture seule
elle-même est garantie par l'AGENT (Go : internal/lecturesql, dont un essai avec un vrai PostgreSQL)."""

import asyncio
import json

import asyncpg
import pytest
from conftest import BASE_TEST
from test_connexion import _agent_approuve, _attendre, _ouvrir

BASES = [
    {
        "name": "base",
        "service": "postgres",
        "database": "kaloumshop",
        "user": "lecture",
        "env": "production",
        "free": True,
        "timeout_s": 10,
        "mask": ["password", "telephone"],
        "queries": [{"id": "impayes", "label": "Commandes impayées", "sql": "select count(*) from orders where status = 'pending'"}],
        "mot_de_passe": "jamais",
    },
    {"name": "archives", "service": "postgres", "database": "archives", "user": "lecture", "env": "production", "free": False, "queries": []},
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
                "databases": BASES,
                "manifest": {"project": "demo", "label": "Démo", "sha256": "ab" * 32, "environments": ["production"], "declarations": []},
            }
        )
    )
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return auth, ws


async def _repondre(ws, **champs):
    m = json.loads(await asyncio.wait_for(ws.recv(), 10))
    assert m["type"] == "sql_request"
    await ws.send(json.dumps({"type": "sql", "id": m["request"]["id"], **champs}))
    return m["request"]


@pytest.mark.asyncio
async def test_lectures_relayees_et_journal(serveur, http):
    auth, ws = await _projet(serveur, http, "bases")
    v = http.get("/v1/projets/demo/bases", headers=auth).json()
    assert [b["name"] for b in v["bases"]] == ["base", "archives"] and "mot_de_passe" not in str(v) and v["console_sql"] == "declarees"
    # Requête déclarée : relayée, réponse rendue telle que l'agent l'a masquée.
    t = asyncio.create_task(asyncio.to_thread(http.post, "/v1/projets/demo/bases/base/lecture", json={"requete": "impayes"}, headers=auth))
    demande = await _repondre(ws, columns=["count"], rows=[["12"]], truncated=False, masked_columns=[], duration_ms=8, read_only=True)
    rep = await asyncio.wait_for(t, 10)
    assert demande["query"] == "impayes" and demande["sql"] == "" and rep.status_code == 200 and rep.json()["rows"] == [["12"]] and rep.json()["read_only"] is True
    # Requête libre : refusée en Solo (402), puis permise en Équipe pour un gestionnaire, et sur une base qui le permet.
    r = http.post("/v1/projets/demo/bases/base/lecture", json={"sql": "select 1"}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "console_sql"
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    await c.execute("UPDATE espaces SET formule = 'equipe' WHERE slug = 'bases'")
    await c.close()
    assert http.post("/v1/projets/demo/bases/archives/lecture", json={"sql": "select 1"}, headers=auth).status_code == 403
    assert http.post("/v1/projets/demo/bases/base/lecture", json={"sql": "select 1", "requete": "impayes"}, headers=auth).status_code == 422
    assert http.post("/v1/projets/demo/bases/inconnue/lecture", json={"requete": "impayes"}, headers=auth).status_code == 404
    t = asyncio.create_task(asyncio.to_thread(http.post, "/v1/projets/demo/bases/base/lecture", json={"sql": "select nom, telephone from clients"}, headers=auth))
    await _repondre(ws, columns=["nom", "telephone"], rows=[["Awa", "••••"]], masked_columns=["telephone"], read_only=True)
    rep = await asyncio.wait_for(t, 10)
    assert rep.json()["masked_columns"] == ["telephone"]
    # L'agent refuse (écriture, délai) : 422 avec SA raison.
    t = asyncio.create_task(
        asyncio.to_thread(http.post, "/v1/projets/demo/bases/base/lecture", json={"sql": "with x as (delete from t returning *) select * from x"}, headers=auth)
    )
    await _repondre(ws, error="ERROR:  cannot execute DELETE in a read-only transaction")
    rep = await asyncio.wait_for(t, 10)
    assert rep.status_code == 422 and "read-only transaction" in rep.json()["detail"]["message"]
    # Journal : qui a lu quoi, jamais une valeur.
    j = [e for e in http.get("/v1/journal?derniers=100", headers=auth).json() if e["type"] == "sql.lu"]
    assert len(j) == 3 and "Awa" not in json.dumps(j, ensure_ascii=False)
    await ws.close()
