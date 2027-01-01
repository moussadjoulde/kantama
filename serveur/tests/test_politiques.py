"""Politiques signées (lot I, docs/protocole-central-agent.md §47) : ce que fait le CENTRAL — reflet de la politique
annoncée par l'agent, verdict affiché avant la signature (sans jamais bloquer l'ordre), préparation du gel en un geste,
de la politique (pièce jointe dont l'ordre signe l'empreinte), niveaux serrer / desserrer, formule, fin des gels.

Vrai central, vraie base ; agents factices Ed25519. Ce que l'AGENT garantit (gel appliqué quel que soit le transport,
desserrer à deux appareils, politique non signée ignorée, survie au redémarrage) est essayé sur le vrai code de l'agent
(Go : internal/politique, internal/central/politique_test.go)."""

import asyncio
import hashlib
import json
import time

import pytest
from conftest import inscrire
from test_connexion import _attendre, _ouvrir
from test_cycle import _enroler, _manifeste, _signer, _types, sql
from test_domaine import entreprise
from test_ordres import DECLARATIONS

from kantama_central import politiques
from outils import de64

POLITIQUE = [
    {
        "id": "core.freeze.set",
        "label": "Geler l'environnement",
        "level": "single",
        "environments": [],
        "params": [{"name": "until", "type": "int", "required": True, "min": 1}, {"name": "reason", "type": "string", "required": True, "max_length": 120}],
    },
    {"id": "core.freeze.lift", "label": "Lever le gel", "level": "double", "environments": [], "params": []},
    {
        "id": "core.policy.set",
        "label": "Définir la politique",
        "level": "single",
        "environments": [],
        "params": [{"name": "policy_sha256", "type": "string", "required": True, "pattern": "[0-9a-f]{64}", "max_length": 64}],
    },
    {"id": "core.policy.clear", "label": "Effacer la politique", "level": "double", "environments": [], "params": []},
]
H = 3600


def _politique(t: int, gels=(), plages=(), regles=(), ouvert=None, tz="Africa/Conakry") -> dict:
    return {
        "version": 1,
        "sha256": "cd" * 32,
        "clock": t,
        "timezone": tz,
        "freezes": [{"env": e, "until": u, "reason": r, "until_local": f"{u} {tz}", "set_at": t, "set_by_order": "ord_x"} for e, u, r in gels],
        "windows": list(plages),
        "rules": list(regles),
        "open": ouvert or {},
        "open_horizon": [t - 86400, t + 14 * 86400],
        "summary": {e: "lun–ven 09:00–17:00" for e in (ouvert or {})},
        "set_at": t,
    }


async def _agent(serveur, http, auth, projet: str, politique: dict | None, decls=None):
    a = _enroler(http, auth)
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    inv = {"type": "inventory", "services": [], "manifest": _manifeste(projet, decls if decls is not None else [*DECLARATIONS, *POLITIQUE])}
    if politique is not None:
        inv["policy"] = politique
    await ws.send(json.dumps(inv))
    assert await _attendre(lambda: projet in [p["nom"] for p in http.get("/v1/projets", headers=auth).json()])
    return a, ws


async def _inventaire(ws, http, auth, projet: str, politique: dict, decls=None):
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste(projet, decls or [*DECLARATIONS, *POLITIQUE]), "policy": politique}))
    sha = politique["sha256"]
    assert await _attendre(lambda: any((x["politique"] or {}).get("sha256") == sha for x in http.get("/v1/politiques", headers=auth).json()["agents"]))


async def _ordre_recu(ws) -> dict:
    for _ in range(20):
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if m.get("type") == "order":
            return m
    raise AssertionError("aucun ordre transmis")


@pytest.mark.asyncio
async def test_reflet_verdict_avant_signature_jamais_bloquant(serveur, http):
    """Le gel annoncé par l'agent est affiché ; le tiroir dit « refusé par la politique de l'agent » AVANT la
    signature ; le central transmet quand même (seul l'agent décide) ; les gestes de secours passent."""
    pk, auth = inscrire(http, "pol-reflet")
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _politique(t, gels=[("production", t + 2 * H, "Campagne Tabaski")]))
    v = http.get("/v1/politiques", headers=auth).json()
    assert v["droit"] == "gel" and v["secours"] == list(politiques.SECOURS)
    ag = v["agents"][0]
    assert ag["applique"] is True and ag["politique"]["freezes"][0]["reason"] == "Campagne Tabaski"
    assert ag["maintenant"]["production"]["etat"] == "refuse" and ag["maintenant"]["staging"]["etat"] == "permis"
    assert v["calendrier"][0]["actif"] is True and v["calendrier"][0]["env"] == "production"
    assert abs(ag["decalage_s"]) <= 2

    o = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "payments.reconcile", "params": {"reference": "PAY-123456"}}, headers=auth
    )
    assert o.status_code == 201, o.text
    assert (
        o.json()["politique"]["etat"] == "refuse" and "gel de production" in o.json()["politique"]["raison"] and "(Campagne Tabaski)" in o.json()["politique"]["raison"]
    )
    d = http.get(f"/v1/ordres/{o.json()['id']}", headers=auth).json()
    assert d["politique"]["regle"] == "gel" and d["politique"]["jusqua"] == t + 2 * H
    # Signé : transmis tel quel (l'agent refusera, reçu signé à l'appui).
    s = _signer(http, auth, pk, o.json())
    assert s["statut"] == "sent", s
    assert (await _ordre_recu(ws))["envelope"]["order"] == o.json()["octets"]
    # Secours : permis pendant un gel.
    r = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    assert r.json()["politique"]["etat"] == "permis"
    # Gel et politique ne se préparent que par l'écran Politiques.
    r = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "core.freeze.set",
            "params": {"until": t + H, "reason": "x"}}, headers=auth
    )
    assert r.status_code == 422 and "écran Politiques" in r.text
    await ws.close()


@pytest.mark.asyncio
async def test_gel_en_un_geste_agent_ancien_signale(serveur, http):
    """Gel en un geste : un core.freeze.set par agent qui applique les politiques ; un agent ancien est dit
    « à mettre à jour », jamais présenté comme protégé ; la levée se signe à deux appareils."""
    pk, auth = inscrire(http, "pol-gel")
    entreprise("pol-gel", "equipe")  # deux agents (Solo : deux au plus)
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _politique(t))
    vieux, ws2 = await _agent(serveur, http, auth, "ancien", None, DECLARATIONS)
    v = http.get("/v1/politiques", headers=auth).json()
    ancien = next(x for x in v["agents"] if x["projet"] == "ancien")
    assert ancien["applique"] is False and ancien["maintenant"]["production"]["etat"] == "non_protege"
    o = http.post(
        "/v1/ordres/preparation", json={"projet": "ancien", "env": "production", "action": "payments.reconcile", "params": {"reference": "PAY-123456"}}, headers=auth
    )
    assert o.json()["politique"]["etat"] == "non_protege" and "à mettre à jour" in o.json()["politique"]["raison"]

    assert http.post("/v1/politiques/gel", json={"env": "production", "jusqua": t + 31 * 86400, "raison": "trop long"}, headers=auth).status_code == 422
    assert http.post("/v1/politiques/gel", json={"env": "production", "jusqua": t - 10, "raison": "passé"}, headers=auth).status_code == 422
    r = http.post("/v1/politiques/gel", json={"env": "production", "jusqua": t + 6 * H, "raison": "Inventaire de fin d'année"}, headers=auth)
    assert r.status_code == 201, r.text
    assert [x["projet"] for x in r.json()["ignores"]] == ["ancien"]
    (g,) = r.json()["ordres"]
    c = json.loads(de64(g["octets"]))
    assert c["action"] == "core.freeze.set" and c["env"] == "production" and c["params"] == {"until": t + 6 * H, "reason": "Inventaire de fin d'année"}
    assert g["niveau"] == "single" and g["requises"] == 1
    s = _signer(http, auth, pk, g)
    assert s["statut"] == "sent"
    assert (await _ordre_recu(ws))["envelope"]["order"] == g["octets"]
    # L'agent annonce son gel ; la levée : deux appareils, toujours préparable.
    await _inventaire(ws, http, auth, "kaloum-shop", {**_politique(t, gels=[("production", t + 6 * H, "Inventaire")]), "sha256": "ef" * 32})
    r = http.post("/v1/politiques/degel", json={"env": "production"}, headers=auth)
    assert r.status_code == 201, r.text
    assert r.json()["ordres"][0]["niveau"] == "double" and r.json()["ordres"][0]["requises"] == 2
    assert http.post("/v1/politiques/degel", json={"env": "staging"}, headers=auth).status_code == 409
    # Les ordres de politique sont de la gouvernance : jamais en différé.
    entreprise("pol-gel")
    await ws.close()
    await ws2.close()


@pytest.mark.asyncio
async def test_politique_jointe_niveaux_et_formule(serveur, http):
    """core.policy.set : pièce jointe dont l'ordre signe l'empreinte, transmise à côté de l'enveloppe ; une passkey
    pour serrer, deux pour desserrer ; formule : plages en Équipe, règles en Entreprise ; après un retour de formule,
    la politique se desserre ou s'efface, jamais ne s'étend."""
    pk, auth = inscrire(http, "pol-doc")
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _politique(t))
    plages = [{"env": "production", "days": ["mon", "tue", "wed", "thu", "fri"], "from": "09:00", "to": "17:00"}]
    regles = [{"env": "production", "action": "escrow.release", "min_signers": 2}]
    doc = {"version": 1, "timezone": "Africa/Conakry", "windows": plages, "rules": []}
    url = f"/v1/politiques/agents/{a.id}"
    # Solo : gel seulement.
    r = http.post(f"{url}/politique", json={"document": doc}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "politiques" and r.json()["detail"]["requis"] == "plages", r.text
    entreprise("pol-doc", "equipe")
    # Mal formés : refusés avant toute signature (l'agent refuserait).
    for mauvais in (
        {**doc, "timezone": "heure de Conakry"},
        {**doc, "windows": [{**plages[0], "from": "18:00"}]},
        {**doc, "windows": [{**plages[0], "env": "recette"}]},
        {**doc, "rules": [{"env": "production", "action": "core.rollback", "deny": True}]},
        {**doc, "rules": [{"env": "production", "action": "inconnue.x", "deny": True}]},
        {**doc, "emergency": {}},
    ):
        assert http.post(f"{url}/politique", json={"document": mauvais}, headers=auth).status_code == 422, mauvais
    # Équipe : plages, serrer (rien avant) → une passkey ; pièce jointe et empreinte signée.
    r = http.post(f"{url}/politique", json={"document": doc}, headers=auth)
    assert r.status_code == 201, r.text
    assert r.json()["comparaison"]["niveau"] == "single" and r.json()["comparaison"]["desserre"] == []
    o = r.json()["ordres"][0]
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    piece = de64(d["politique_jointe"]["octets"])
    assert json.loads(piece) == doc
    assert json.loads(de64(o["octets"]))["params"] == {"policy_sha256": hashlib.sha256(piece).hexdigest()}
    _signer(http, auth, pk, o)
    m = await _ordre_recu(ws)
    assert de64(m["attachment"]) == piece
    # Règles : Entreprise.
    assert http.post(f"{url}/politique", json={"document": {**doc, "rules": regles}}, headers=auth).json()["detail"]["requis"] == "completes"
    entreprise("pol-doc")
    await _inventaire(ws, http, auth, "kaloum-shop", {**_politique(t, plages=plages, regles=regles, ouvert={"production": [[t - 60, t + H]]}), "sha256": "aa" * 32})
    # Desserrer (plage élargie, règle retirée) : deux appareils ; comparer le dit avant de préparer.
    large = {**doc, "windows": [{**plages[0], "from": "07:00"}], "rules": []}
    c = http.post(f"{url}/comparer", json={"document": large}, headers=auth).json()
    assert c["niveau"] == "double" and "plages élargies en production" in c["desserre"] and any("règle retirée" in x for x in c["desserre"])
    r = http.post(f"{url}/politique", json={"document": large}, headers=auth)
    assert r.json()["ordres"][0]["niveau"] == "double" and r.json()["ordres"][0]["requises"] == 2
    # La règle min_signers : deux membres distincts pour escrow.release en production (l'agent tranche).
    e = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "escrow.release", "params": {"delivery_id": 4, "motif": "livré"}},
        headers=auth,
    )
    assert e.json()["membres_requis"] == 2 and e.json()["politique"]["min_signers"] == 2
    # Retour à Solo : la politique reste chez l'agent ; se desserrer ou s'effacer, oui ; s'étendre, non.
    entreprise("pol-doc", "solo")
    assert (
        http.post(
            f"{url}/politique", json={"document": {**doc, "rules": [*regles, {"env": "production", "action": "payments.reconcile", "deny": True}]}}, headers=auth
        ).status_code
        == 402
    )
    assert http.post(f"{url}/politique", json={"document": {**doc, "rules": []}}, headers=auth).status_code == 201
    assert http.post(f"{url}/effacer", headers=auth).json()["ordres"][0]["niveau"] == "double"
    assert "ordre.prepare" in _types(http, auth)
    await ws.close()


@pytest.mark.asyncio
async def test_fin_du_gel_alerte(serveur, http):
    """Un gel annoncé qui arrive à échéance ouvre une alerte « fin du gel », une seule fois."""
    pk, auth = inscrire(http, "pol-fin")
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _politique(t, gels=[("production", t - 5, "Tabaski")]))

    def ouvertes():
        return [x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == "gel"]

    assert await _attendre(lambda: len(ouvertes()) == 1, 60)
    al = ouvertes()[0]
    assert al["titre"].startswith("Fin du gel de production") and al["donnees"]["until"] == t - 5
    await asyncio.sleep(2.5)  # deux passes de plus : pas de doublon
    assert len(ouvertes()) == 1
    assert sql("SELECT count(*) FROM alertes WHERE regle = 'gel' AND espace_id = (SELECT id FROM espaces WHERE slug = 'pol-fin')")[0][0] == 1
    await ws.close()


def test_desserre_et_controle_comme_l_agent():
    """Mêmes règles que politique.Desserre et politique.Controler de l'agent (qui tranche)."""
    base = {"version": 1, "timezone": "Africa/Conakry", "windows": [{"env": "production", "days": ["mon"], "from": "09:00", "to": "17:00"}], "rules": []}
    assert politiques.desserre(base, {**base, "windows": [{"env": "production", "days": ["mon"], "from": "10:00", "to": "12:00"}]}) == []
    assert politiques.desserre(base, {**base, "windows": []}) == ["plages élargies en production"]
    assert politiques.desserre(base, {**base, "timezone": "Europe/Paris"})
    assert politiques.desserre({**base, "windows": []}, {**base, "timezone": "Europe/Paris"}) == []
    envs, acts = ["production"], {"payments.reconcile", "core.rollback"}
    assert politiques.controler(base, envs, acts) is None
    assert politiques.controler({**base, "rules": [{"env": "production", "action": "payments.reconcile", "min_signers": 1}]}, envs, acts)
    assert politiques.controler({**base, "rules": [{"env": "production", "action": "payments.reconcile", "deny": True, "min_signers": 2}]}, envs, acts)
    # Verdict : plages annoncées en intervalles UTC par l'agent, horizon, illisible.
    t = 1_800_000_000
    p = _politique(t, ouvert={"production": [[t + 60, t + H]]})
    assert politiques.juger(p, "production", "payments.reconcile", t)["etat"] == "refuse"
    assert politiques.juger(p, "production", "payments.reconcile", t)["jusqua"] == t + 60
    assert politiques.juger(p, "production", "payments.reconcile", t + 120)["etat"] == "permis"
    assert politiques.juger(p, "production", "payments.reconcile", t + 30 * 86400)["etat"] == "inconnu"
    assert politiques.juger({**p, "unreadable": True}, "production", "payments.reconcile", t)["etat"] == "refuse"
    assert politiques.juger({**p, "unreadable": True}, "production", "core.rollback", t)["etat"] == "permis"
    assert politiques.juger(None, "production", "payments.reconcile", t)["etat"] == "non_protege"
