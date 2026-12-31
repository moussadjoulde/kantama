"""Canal WebSocket : preuve Ed25519, inventaire, relais d'ordres tels quels, reçus signés, journal chaîné."""

import asyncio
import json

import pytest
from conftest import inscrire
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed

from outils import AgentFactice, b64, de64, ordre


def _agent_approuve(http, espace):
    pk, auth = inscrire(http, espace)
    a = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    a.id = http.post("/v1/agents/enrolement", json=a.enrolement(code)).json()["agent_id"]
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte}, headers=auth).status_code == 200
    return pk, auth, a


async def _ouvrir(serveur, a: AgentFactice, signature=None):
    ws = await connect(f"ws://{serveur}/v1/agents/connexion")
    defi = json.loads(await ws.recv())
    assert defi["type"] == "challenge"
    sig = signature or a.signer(b"kantama/connexion/v1", de64(defi["nonce"]))
    await ws.send(json.dumps({"type": "auth", "agent_id": a.id, "signature": sig, "version": "0.4.2"}))
    return ws


async def _attendre(predicat, essais=50):
    for _ in range(essais):
        if predicat():
            return True
        await asyncio.sleep(0.1)
    return False


@pytest.mark.asyncio
async def test_parcours_complet(serveur, http):
    pk, auth, a = _agent_approuve(http, "parcours")
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv()) == {"type": "ready", "heartbeat": 15, "queue": 1}  # lot H : accusés de la file d'envoi
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [{"name": "api_payment", "image": "kaloumshop/api-payment:06d7f6b", "state": "running", "health": "healthy"}],
                "manifest": {"project": "kaloum-shop", "sha256": "ab" * 32, "actions": ["escrow.release", "payments.retry"]},
            }
        )
    )
    assert await _attendre(lambda: http.get(f"/v1/agents/{a.id}/projets", headers=auth).json() != [])
    assert http.get(f"/v1/agents/{a.id}/projets", headers=auth).json()[0]["actions"] == ["escrow.release", "payments.retry"]
    assert http.get(f"/v1/agents/{a.id}", headers=auth).json()["connecte"] is True

    octets = ordre(a.empreinte)
    env = {"order": b64(octets), "approvals": [pk.approbation(octets)]}
    r = http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": env}, headers=auth)
    assert r.status_code == 202 and r.json()["statut"] == "sent"
    recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
    assert recu == {"type": "order", "envelope": env}  # transmis tel quel, octet pour octet
    assert de64(recu["envelope"]["order"]) == octets

    await ws.send(json.dumps(a.recu(octets, "accepted")))
    assert await _attendre(lambda: http.get(f"/v1/agents/{a.id}/ordres", headers=auth).json()[0]["statut"] == "accepted")
    await ws.close()

    types = [e["type"] for e in http.get("/v1/journal", headers=auth).json()]
    for t in ("espace.cree", "agent.enrole", "agent.approuve", "agent.connecte", "ordre.recu", "ordre.transmis", "ordre.recu_agent"):
        assert t in types
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True


@pytest.mark.asyncio
async def test_recu_falsifie_ignore(serveur, http):
    pk, auth, a = _agent_approuve(http, "falsifie")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    octets = ordre(a.empreinte)
    http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": {"order": b64(octets), "approvals": [pk.approbation(octets)]}}, headers=auth)
    await ws.recv()
    faux = a.recu(octets, "accepted")
    faux["signature"] = AgentFactice().signer(b"kantama/recu/v1", de64(faux["receipt"]))
    await ws.send(json.dumps(faux))
    assert await _attendre(lambda: "recu.signature_invalide" in [e["type"] for e in http.get("/v1/journal", headers=auth).json()])
    assert http.get(f"/v1/agents/{a.id}/ordres", headers=auth).json()[0]["statut"] == "sent"
    await ws.close()


@pytest.mark.asyncio
async def test_ordre_mis_en_attente_puis_rattrape(serveur, http):
    pk, auth, a = _agent_approuve(http, "rattrapage")
    octets = ordre(a.empreinte)
    r = http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": {"order": b64(octets), "approvals": [pk.approbation(octets)]}}, headers=auth)
    assert r.json()["statut"] == "waiting"
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    assert de64(json.loads(await asyncio.wait_for(ws.recv(), 5))["envelope"]["order"]) == octets
    await ws.close()


@pytest.mark.asyncio
async def test_preuve_invalide_et_agent_non_approuve(serveur, http):
    _, auth, a = _agent_approuve(http, "preuves")
    ws = await _ouvrir(serveur, a, signature=b64(b"\x00" * 64))
    with pytest.raises(ConnectionClosed) as e:
        await ws.recv()
    assert e.value.rcvd.code == 4401

    http.post(f"/v1/agents/{a.id}/revocation", headers=auth)
    ws = await _ouvrir(serveur, a)
    with pytest.raises(ConnectionClosed) as e:
        await ws.recv()
    assert e.value.rcvd.code == 4403


@pytest.mark.asyncio
async def test_nouvelle_connexion_remplace_l_ancienne(serveur, http):
    _, _, a = _agent_approuve(http, "remplacement")
    premiere = await _ouvrir(serveur, a)
    await premiere.recv()
    seconde = await _ouvrir(serveur, a)
    assert json.loads(await seconde.recv())["type"] == "ready"
    with pytest.raises(ConnectionClosed) as e:
        await premiere.recv()
    assert e.value.rcvd.code == 4409
    await seconde.close()


def test_ordres_controles_avant_relais(http):
    pk, auth, a = _agent_approuve(http, "controles")
    autre = ordre("ffffffffffffffff")
    assert http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": {"order": b64(autre), "approvals": [pk.approbation(autre)]}}, headers=auth).status_code == 422
    perime = ordre(a.empreinte, duree=-5)
    assert http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": {"order": b64(perime), "approvals": [pk.approbation(perime)]}}, headers=auth).status_code == 422
    ok = ordre(a.empreinte, id_="ordre-unique-0001")
    env = {"envelope": {"order": b64(ok), "approvals": [pk.approbation(ok)]}}
    assert http.post(f"/v1/agents/{a.id}/ordres", json=env, headers=auth).status_code == 202
    assert http.post(f"/v1/agents/{a.id}/ordres", json=env, headers=auth).status_code == 409


def test_journal_detecte_une_modification(http):
    _, auth = inscrire(http, "falsification")
    http.post("/v1/agents/codes", headers=auth)
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True

    import asyncio as aio
    import os

    import asyncpg

    async def trafiquer():
        c = await asyncpg.connect(os.environ["KANTAMA_BASE_URL"].replace("+asyncpg", ""))
        await c.execute("UPDATE journal SET donnees = '{\"espace\":\"autre\"}' WHERE seq = 1 AND espace_id = (SELECT id FROM espaces WHERE slug = 'falsification')")
        await c.close()

    aio.run(trafiquer())
    v = http.get("/v1/journal/verification", headers=auth).json()
    assert v["intact"] is False and v["rupture"]["seq"] == 1


@pytest.mark.asyncio
async def test_recu_immediat_non_ecrase(serveur, http):
    """L'agent répond pendant que la requête de relais est encore en cours : le reçu doit
    trouver l'ordre en base, et le statut « accepted » ne doit pas être écrasé par « sent »."""
    pk, auth, a = _agent_approuve(http, "reponse-immediate")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    octets = ordre(a.empreinte)

    async def agent_reactif():
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        await ws.send(json.dumps(a.recu(de64(m["envelope"]["order"]), "accepted")))

    tache = asyncio.create_task(agent_reactif())
    env = {"envelope": {"order": b64(octets), "approvals": [pk.approbation(octets)]}}
    r = await asyncio.to_thread(http.post, f"/v1/agents/{a.id}/ordres", json=env, headers=auth)
    assert r.status_code == 202
    await tache
    assert await _attendre(lambda: http.get(f"/v1/agents/{a.id}/ordres", headers=auth).json()[0]["statut"] == "accepted")
    await asyncio.sleep(0.5)
    assert http.get(f"/v1/agents/{a.id}/ordres", headers=auth).json()[0]["statut"] == "accepted"
    assert "recu.incoherent" not in [e["type"] for e in http.get("/v1/journal", headers=auth).json()]
    await ws.close()
