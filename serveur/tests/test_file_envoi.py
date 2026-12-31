"""File d'envoi persistante de l'agent (lot H, docs/protocole-central-agent.md §46) : éléments numérotés (époque +
rang), accusés, AUCUN doublon quand l'agent renvoie après une coupure entre le traitement et l'accusé, état de la
file au battement, historique des sondes d'une coupure inscrit sans rouvrir d'alerte. La file elle-même (disque,
redémarrage, priorités) s'essaie côté agent : agent/internal/central/boite_test.go, boite_ws_test.go."""

import asyncio
import json
import secrets
import time

import pytest
from test_connexion import _attendre, _ouvrir
from test_cycle import sql
from test_previsualisations import _avis, _resultat
from test_surveillance import _alertes, _mesures, _projet, _sonde

from outils import b64, ordre


async def _accuse(ws, n: int, e: str) -> None:
    while True:
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if m.get("type") == "queue_ack":
            assert m == {"type": "queue_ack", "e": e, "n": n}
            return


def _compte(requete: str, *args) -> int:
    return sql(requete, *args)[0][0]


@pytest.mark.asyncio
async def test_file_numerotee_sans_doublon(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "file-envoi")
    octets = ordre(a.empreinte)
    oid = json.loads(octets)["id"]
    assert http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": {"order": b64(octets), "approvals": [pk.approbation(octets)]}}, headers=auth).status_code == 202
    await asyncio.wait_for(ws.recv(), 5)
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    e = secrets.token_hex(8)
    ligne = {"type": "execution", "order_id": oid, "seq": 1, "at": int(time.time() * 1000), "step": "run", "line": "bonjour"}
    resultat = _resultat(a, octets, status="succeeded", exit_code=0)
    avis = _avis(a)

    # Première connexion : chaque élément numéroté est traité puis accusé.
    await ws.send(json.dumps({**ligne, "queue": {"e": e, "n": 1}}))
    await _accuse(ws, 1, e)
    await ws.send(json.dumps({**resultat, "queue": {"e": e, "n": 2}}))
    await _accuse(ws, 2, e)
    await ws.send(json.dumps({**avis, "queue": {"e": e, "n": 3}}))
    await _accuse(ws, 3, e)
    await ws.close()

    # Coupure juste avant que les accusés n'arrivent : l'agent (redémarré) renvoie tout, mêmes numéros.
    ws = await _ouvrir(serveur, a)
    pret = json.loads(await ws.recv())
    assert pret["type"] == "ready" and pret["queue"] == 1
    for n, m in ((1, ligne), (2, resultat), (3, avis)):
        await ws.send(json.dumps({**m, "queue": {"e": e, "n": n}}))
        await _accuse(ws, n, e)
    # Un agent d'avant le lot H renverrait sans numéro : le même résultat signé, le même avis restent uniques.
    await ws.send(json.dumps(resultat))
    await ws.send(json.dumps(avis))
    etat = {"persistent": True, "pending": 4, "signed": 1, "bytes": 2048, "oldest": 1700000000, "dropped": 0}
    await ws.send(json.dumps({"type": "heartbeat", "at": int(time.time()), "queue": etat}))
    assert await _attendre(lambda: (http.get(f"/v1/agents/{a.id}", headers=auth).json().get("file") or {}).get("pending") == 4)
    f = http.get(f"/v1/agents/{a.id}", headers=auth).json()["file"]
    assert f["persistent"] is True and f["signed"] == 1 and f["oldest"] == 1700000000

    assert _compte("SELECT count(*) FROM lignes_execution WHERE ordre_id = $1", oid) == 1
    assert _compte("SELECT count(*) FROM journal WHERE type = 'ordre.execute' AND donnees->>'ordre' = $1", oid) == 1
    assert _compte("SELECT count(*) FROM journal j JOIN agents g ON g.espace_id = j.espace_id WHERE g.id = $1 AND j.type = 'previsualisation.expiree'", a.id) == 1
    assert http.get(f"/v1/agents/{a.id}/ordres", headers=auth).json()[0]["statut"] == "succeeded"

    # File de l'agent repartie de zéro (vidée puis redémarrée) : nouvelle époque, le rang 1 est de nouveau traité.
    e2 = secrets.token_hex(8)
    avis2 = _avis(a, branch="feature/autre")
    await ws.send(json.dumps({**avis2, "queue": {"e": e2, "n": 1}}))
    await _accuse(ws, 1, e2)
    assert _compte("SELECT count(*) FROM journal j JOIN agents g ON g.espace_id = j.espace_id WHERE g.id = $1 AND j.type = 'previsualisation.expiree'", a.id) == 2
    assert tuple(sql("SELECT file_epoque, file_dernier FROM agents WHERE id = $1", a.id)[0]) == (e2, 1)
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()


@pytest.mark.asyncio
async def test_historique_des_sondes_d_une_coupure(serveur, http):
    _, auth, a, ws = await _projet(serveur, http, "file-sondes")
    await ws.send(_mesures(_sonde(True, env="production")))  # la sonde existe, en bonne santé
    assert await _attendre(lambda: sql("SELECT count(*) FROM sondes WHERE agent_id = $1", a.id)[0][0] == 1)
    e = secrets.token_hex(8)
    il_y_a = int(time.time()) - 2 * 3600
    # Relevés d'une coupure d'il y a deux heures : trois échecs de suite. Remontés à la reconnexion, ils vont dans
    # l'historique à leur vraie date… sans ouvrir d'alerte (la panne est finie) ni changer l'état courant.
    for i in range(3):
        m = json.loads(_mesures({**_sonde(False, env="production"), "at": il_y_a + 30 * i}))
        await ws.send(json.dumps({**m, "queue": {"e": e, "n": i + 1}}))
        await _accuse(ws, i + 1, e)
    recentes = sql("SELECT recentes, ok, echecs FROM sondes WHERE agent_id = $1", a.id)[0]
    assert [p[1] for p in json.loads(recentes[0]) if p[0] < int(time.time()) - 3600] == [0, 0, 0]
    assert recentes[1] is True and recentes[2] == 0
    heure = il_y_a // 3600 * 3600
    requete = "SELECT g.echecs FROM sondes_agregats g JOIN sondes s ON s.id = g.sonde_id WHERE s.agent_id = $1 AND g.pas = 3600 AND g.debut = $2"
    assert sql(requete, a.id, heure)[0][0] == 3
    await asyncio.sleep(1.5)
    assert [x for x in _alertes(http, auth) if x["regle"] == "sonde"] == []
    await ws.close()
