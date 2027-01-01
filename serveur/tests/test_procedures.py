"""Procédures et ordres planifiés (lot J, docs/protocole-central-agent.md §48) : ce que fait le CENTRAL —
préparation d'UN ordre qui porte toutes les étapes (paramètres fixés et choisis, niveau et membres de l'étape la plus
exigeante), ordre planifié (heure et fenêtre dans les octets signés), reçu « scheduled », annulation signée,
résultat qui détaille chaque étape, formule, agent ancien.

Vrai central, vraie base ; agents factices Ed25519. Ce que l'AGENT garantit (étapes exactes, arrêt au premier échec,
politique avant la première étape, heure attendue, une seule exécution, annulation, rejeu après redémarrage) est
essayé sur le vrai code de l'agent (Go : internal/ordre/procedure_test.go, internal/central/procedure_test.go)."""

import asyncio
import hashlib
import json
import pathlib
import sys
import time

import pytest
from conftest import inscrire
from test_connexion import _attendre, _ouvrir
from test_cycle import _enroler, _manifeste, _signer, _types
from test_domaine import entreprise
from test_ordres import DECLARATIONS
from test_surveillance import _alertes

from kantama_central import hors_ligne, planifies, procedures
from outils import b64, de64

ICI = pathlib.Path(__file__).resolve().parents[1]
VECTEURS = ICI.parent / "spec" / "vecteurs" / "ordre-procedure-v1.json"
H = 3600
SOCLE_J = [
    {
        "id": "core.procedure.run",
        "label": "Exécuter une procédure",
        "level": "single",
        "environments": [],
        "params": [
            {"name": "procedure", "type": "choice", "required": True, "choices": ["release", "rattrapage"]},
            {"name": "procedure_sha256", "type": "string", "required": True, "pattern": "[0-9a-f]{64}", "max_length": 64},
        ],
    },
    {
        "id": "core.schedule.cancel",
        "label": "Annuler un ordre planifié",
        "level": "single",
        "environments": [],
        "params": [{"name": "order_id", "type": "string", "required": True, "pattern": "[A-Za-z0-9_-]{16,64}", "max_length": 64}],
    },
]
PROCEDURES = [
    {
        "id": "release",
        "label": "Mise en production",
        "environments": ["production"],
        "sha256": "ef" * 32,
        "steps": [
            {"action": "core.service.restart", "params": {"service": "api_core"}},
            {"action": "payments.reconcile", "params": {}},
            {"action": "escrow.release", "params": {}},
        ],
    },
    {
        "id": "rattrapage",
        "label": "Rattrapage",
        "environments": [],
        "sha256": "ab" * 32,
        "steps": [{"action": "core.service.restart", "params": {"service": "api_payment"}}, {"action": "payments.reconcile", "params": {}}],
    },
]


def _defi(octets: bytes) -> bytes:
    return hashlib.sha256(b"kantama/ordre/v1\x00" + octets).digest()


def test_vecteurs_ordre_procedure():
    """Mêmes vecteurs que l'agent Go et la console : défi recalculé, étapes et heure lues par le central, empreinte
    de la procédure calculée comme l'agent."""
    sys.path.insert(0, str(ICI / "outils"))
    import vecteurs_ordre_procedure as gen

    v = json.loads(VECTEURS.read_text(encoding="utf-8"))
    assert v["fenetre_max_s"] == planifies.FENETRE_MAX_S
    assert gen.empreinte(v["procedure"]["canonique"]) == v["procedure"]["sha256"]
    noms = {c["nom"] for c in v["cas"]}
    assert {"procedure", "etape_ajoutee", "etape_retiree", "etapes_reordonnees", "planifie", "heure_modifiee", "sans_deferred"} <= noms
    for c in v["cas"]:
        octets = de64(c["octets"])
        assert b64(_defi(octets)) == c["defi"], c["nom"]

        class OrdreLu:  # ce que le central lit d'un ordre : ses octets
            pass

        o = OrdreLu()
        o.octets, o.action = c["octets"], json.loads(octets)["action"]
        assert len(procedures.etapes_signees(o)) == (c["etapes"] if o.action == procedures.ACTION else 0), c["nom"]
        pl = planifies.planification(o)
        assert (pl["a"] if pl else None) == c["not_before"], c["nom"]
        if pl:
            assert pl["fin"] == json.loads(octets)["expires_at"]


async def _agent(serveur, http, auth, projet: str, *, procs=PROCEDURES, planifie=True, decls=None):
    a = _enroler(http, auth)
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    inv = {"type": "inventory", "services": [], "manifest": _manifeste(projet, decls if decls is not None else [*DECLARATIONS, *SOCLE_J]), "deferred_max": 72 * H}
    if procs is not None:
        inv["procedures"] = procs
    if planifie:
        inv["schedule"] = {"window_max": H, "max": 200, "orders": []}
    await ws.send(json.dumps(inv))
    assert await _attendre(lambda: projet in [p["nom"] for p in http.get("/v1/projets", headers=auth).json()])
    return a, ws


async def _ordre_recu(ws) -> dict:
    for _ in range(20):
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if m.get("type") == "order":
            return m
    raise AssertionError("aucun ordre transmis")


def _resultat(agent, octets: bytes, statut: str = "succeeded", **plus) -> dict:
    o = json.loads(octets)
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": statut,
            "started_at": int(time.time()) - 1,
            "finished_at": int(time.time()),
            **plus,
        }
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


@pytest.mark.asyncio
async def test_procedure_preparee_en_un_seul_ordre(serveur, http):
    """Un seul ordre porte toutes les étapes (fixées et choisies), dans l'ordre de la procédure de l'agent ; niveau de
    l'étape la plus exigeante ; refus avant tout ordre ; résultat qui détaille chaque étape."""
    pk, auth = inscrire(http, "proc-prep")
    # Solo : pas de procédures.
    a, ws = await _agent(serveur, http, auth, "kaloum-shop")
    v = http.get("/v1/projets/kaloum-shop/procedures", headers=auth).json()
    assert v["droit"] is False and v["agent_a_jour"] is True and [p["id"] for p in v["procedures"]] == ["release", "rattrapage"]
    rel = v["procedures"][0]
    assert rel["environnements"] == ["production"] and rel["niveaux"] == {"production": "double"}
    assert [e["action"] for e in rel["etapes"]] == ["core.service.restart", "payments.reconcile", "escrow.release"]
    assert rel["etapes"][0]["fixes"] == {"service": "api_core"} and rel["etapes"][0]["a_choisir"] == []
    assert [x["name"] for x in rel["etapes"][2]["a_choisir"]] == ["delivery_id", "motif"]
    corps = {"env": "production", "etapes": [{}, {"reference": "PAY-123456"}, {"delivery_id": 7, "motif": "livré"}]}
    r = http.post("/v1/projets/kaloum-shop/procedures/release/preparation", json=corps, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "procedures", r.text

    entreprise("proc-prep", "equipe")
    r = http.post("/v1/projets/kaloum-shop/procedures/release/preparation", json=corps, headers=auth)
    assert r.status_code == 201, r.text
    o = r.json()
    c = json.loads(de64(o["octets"]))
    assert c["action"] == "core.procedure.run" and c["params"] == {"procedure": "release", "procedure_sha256": "ef" * 32}
    assert c["steps"] == [
        {"action": "core.service.restart", "params": {"service": "api_core"}},
        {"action": "payments.reconcile", "params": {"reference": "PAY-123456"}},
        {"action": "escrow.release", "params": {"delivery_id": 7, "motif": "livré"}},
    ]
    assert "not_before" not in c and "deferred" not in c and c["expires_at"] - c["issued_at"] == 300
    assert o["niveau"] == "double" and o["requises"] == 2 and o["procedure"]["etapes"] == c["steps"]
    assert b64(_defi(de64(o["octets"]))) == o["defi"]

    # Refus avant tout ordre : paramètre fixé surchargé, paramètre choisi invalide, environnement, procédure inconnue.
    mauvais = [
        ({"env": "production", "etapes": [{"service": "api_payment"}, {"reference": "PAY-123456"}, {"delivery_id": 7, "motif": "x"}]}, 422, "fixé par la procédure"),
        ({"env": "production", "etapes": [{}, {"reference": "nope"}, {"delivery_id": 7, "motif": "x"}]}, 422, "1.reference"),
        ({"env": "staging", "etapes": [{}, {"reference": "PAY-123456"}, {"delivery_id": 7, "motif": "x"}]}, 422, "ne vise pas staging"),
    ]
    for corps_m, code, texte in mauvais:
        x = http.post("/v1/projets/kaloum-shop/procedures/release/preparation", json=corps_m, headers=auth)
        assert x.status_code == code and texte in x.text, x.text
    assert http.post("/v1/projets/kaloum-shop/procedures/inconnue/preparation", json=corps, headers=auth).status_code == 404
    # La préparation générique ne fabrique pas de procédure.
    x = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "core.procedure.run", "params": {"procedure": "release", "procedure_sha256": "ef" * 32}},
        headers=auth,
    )
    assert x.status_code == 422 and "page Procédures" in x.text

    # Une procédure à une seule étape « single » : une passkey suffit ; transmise telle quelle ; résultat par étape.
    r = http.post("/v1/projets/kaloum-shop/procedures/rattrapage/preparation", json={"env": "production", "etapes": [{}, {"reference": "PAY-654321"}]}, headers=auth)
    assert r.status_code == 201, r.text
    o2 = r.json()
    assert o2["niveau"] == "single"
    s = _signer(http, auth, pk, o2)
    assert s["statut"] == "sent", s
    m = await _ordre_recu(ws)
    assert m["envelope"]["order"] == o2["octets"]
    octets = de64(o2["octets"])
    await ws.send(json.dumps(a.recu(octets)))
    etapes = [
        {"step": 1, "action": "core.service.restart", "status": "succeeded", "started_at": 1, "finished_at": 2},
        {"step": 2, "action": "payments.reconcile", "status": "failed", "reason": "code de sortie 3", "exit_code": 3},
    ]
    await ws.send(json.dumps(_resultat(a, octets, "failed", reason="étape 2/2 (payments.reconcile) en échec : code 3", procedure="rattrapage", steps=etapes)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o2['id']}", headers=auth).json()["statut"] == "failed")
    d = http.get(f"/v1/ordres/{o2['id']}", headers=auth).json()
    assert [x["status"] for x in d["resultat"]["steps"]] == ["succeeded", "failed"] and d["resultat"]["procedure"] == "rattrapage"
    ev = [e for e in http.get("/v1/journal?derniers=200", headers=auth).json() if e["type"] == "ordre.execute"][-1]
    assert ev["data"]["etapes"] == [{"step": 1, "action": "core.service.restart", "status": "succeeded"}, {"step": 2, "action": "payments.reconcile", "status": "failed"}]
    assert "procedure.preparee" in _types(http, auth)
    v = http.get("/v1/projets/kaloum-shop/procedures", headers=auth).json()
    recent = next(x for x in v["recents"] if x["id"] == o2["id"])
    assert v["droit"] is True and recent["resultat"]["status"] == "failed" and recent["procedure"] == "rattrapage"
    await ws.close()


@pytest.mark.asyncio
async def test_procedure_agent_ancien_et_politique(serveur, http):
    """Un agent qui n'annonce pas de procédures n'en reçoit pas (409) ; le verdict de la politique est donné étape par
    étape, avant la signature (jamais bloquant)."""
    pk, auth = inscrire(http, "proc-ancien")
    entreprise("proc-ancien", "equipe")
    a, ws = await _agent(serveur, http, auth, "ancien", procs=None, planifie=False, decls=DECLARATIONS)
    v = http.get("/v1/projets/ancien/procedures", headers=auth).json()
    assert v["agent_a_jour"] is False and v["procedures"] == []
    r = http.post("/v1/projets/ancien/procedures/release/preparation", json={"env": "production"}, headers=auth)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "agent_a_mettre_a_jour"
    await ws.close()

    pk, auth = inscrire(http, "proc-pol")
    entreprise("proc-pol", "equipe")
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop")
    pol = {
        "version": 1,
        "sha256": "cd" * 32,
        "clock": t,
        "timezone": "UTC",
        "freezes": [],
        "windows": [],
        "rules": [{"env": "production", "action": "escrow.release", "deny": True}],
        "open": {},
        "open_horizon": [t - 86400, t + 14 * 86400],
        "summary": {},
    }
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "manifest": _manifeste("kaloum-shop", [*DECLARATIONS, *SOCLE_J]),
                "procedures": PROCEDURES,
                "policy": pol,
                "deferred_max": 72 * H,
            }
        )
    )
    assert await _attendre(lambda: [(x["politique"] or {}).get("sha256") for x in http.get("/v1/politiques", headers=auth).json()["agents"]] == ["cd" * 32])
    corps = {"env": "production", "etapes": [{}, {"reference": "PAY-123456"}, {"delivery_id": 7, "motif": "livré"}]}
    o = http.post("/v1/projets/kaloum-shop/procedures/release/preparation", json=corps, headers=auth).json()
    assert o["politique"]["etat"] == "refuse" and o["politique"]["etape"] == 3 and "étape 3/3 (escrow.release)" in o["politique"]["raison"]
    await ws.close()


@pytest.mark.asyncio
async def test_ordre_planifie_et_annulation(serveur, http):
    """Heure et fenêtre dans les octets signés ; transmis dès la signature ; reçu « scheduled » ; calendrier ;
    annulation signée ; « cancelled » ; formule, bornes, agent ancien ; jamais téléchargeable."""
    pk, auth = inscrire(http, "plan-ok")
    entreprise("plan-ok", "equipe")
    a, ws = await _agent(serveur, http, auth, "kaloum-shop")
    t = int(time.time())
    prep = {"projet": "kaloum-shop", "env": "production", "action": "payments.reconcile", "params": {"reference": "PAY-123456"}, "planifie_a": t + 2 * H}
    r = http.post("/v1/ordres/preparation", json=prep, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "ordres_planifies", r.text
    entreprise("plan-ok")
    for plus, texte in [
        ({"planifie_a": t + 30}, "plus de 2 minutes"),
        ({"planifie_a": t + 72 * H}, "72 heures"),
        ({"fenetre_s": 7200}, "fenetre_s"),
        ({"differe_s": 2 * H}, "pas les deux"),
    ]:
        x = http.post("/v1/ordres/preparation", json={**prep, **plus}, headers=auth)
        assert x.status_code == 422 and texte in x.text, x.text
    r = http.post("/v1/ordres/preparation", json={**prep, "fenetre_s": 900}, headers=auth)
    assert r.status_code == 201, r.text
    o = r.json()
    c = json.loads(de64(o["octets"]))
    assert c["not_before"] == t + 2 * H and c["deferred"] is True and c["expires_at"] == t + 2 * H + 900
    assert o["planifie"] == {"a": t + 2 * H, "fin": t + 2 * H + 900, "fenetre_s": 900} and o["telechargeable"] is False

    # Replanifier le brouillon (tiroir) : nouvelle heure dans les octets ; puis ordinaire ; puis de nouveau planifié.
    x = http.post(f"/v1/ordres/{o['id']}/planification", json={"planifie_a": t + 3 * H, "fenetre_s": 1800}, headers=auth)
    assert x.status_code == 200 and x.json()["planifie"]["a"] == t + 3 * H, x.text
    x = http.post(f"/v1/ordres/{o['id']}/planification", json={"planifie_a": None}, headers=auth)
    assert x.json()["planifie"] is None and "deferred" not in json.loads(de64(x.json()["octets"]))
    o = http.post(f"/v1/ordres/{o['id']}/planification", json={"planifie_a": t + 2 * H, "fenetre_s": 900}, headers=auth).json()
    assert http.post(f"/v1/ordres/{o['id']}/differe", json={"duree_s": 2 * H}, headers=auth).status_code == 409
    assert http.post(f"/v1/ordres/{o['id']}/annulation", headers=auth).status_code == 409  # pas encore signé

    s = _signer(http, auth, pk, o)
    assert s["statut"] == "sent", s
    m = await _ordre_recu(ws)
    octets = de64(m["envelope"]["order"])
    assert m["envelope"]["order"] == o["octets"]
    await ws.send(json.dumps(a.recu(octets, "scheduled")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "scheduled")
    assert http.get(f"/v1/ordres/{o['id']}/fichier", headers=auth).status_code == 409
    cal = http.get("/v1/planifies", headers=auth).json()
    assert cal["droit"] is True and [x["id"] for x in cal["ordres"]] == [o["id"]]
    assert cal["ordres"][0]["a_venir"] is True and cal["ordres"][0]["statut"] == "scheduled" and cal["ordres"][0]["annulation"] is None

    # Annulation : un ordre signé core.schedule.cancel, préparé même après un retour à Équipe.
    entreprise("plan-ok", "equipe")
    x = http.post(f"/v1/ordres/{o['id']}/annulation", headers=auth)
    assert x.status_code == 201, x.text
    an = x.json()
    ca = json.loads(de64(an["octets"]))
    assert ca["action"] == "core.schedule.cancel" and ca["params"] == {"order_id": o["id"]} and ca["env"] == "production" and an["niveau"] == "single"
    assert http.get("/v1/planifies", headers=auth).json()["ordres"][0]["annulation"]["id"] == an["id"]
    assert _signer(http, auth, pk, an)["statut"] == "sent"
    m2 = await _ordre_recu(ws)
    octets2 = de64(m2["envelope"]["order"])
    await ws.send(json.dumps(a.recu(octets2)))
    await ws.send(json.dumps(_resultat(a, octets, "cancelled", reason=f"annulé avant son heure par l'ordre signé {an['id']}", not_before=t + 2 * H)))
    await ws.send(json.dumps(_resultat(a, octets2)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "cancelled")
    assert await _attendre(lambda: http.get(f"/v1/ordres/{an['id']}", headers=auth).json()["statut"] == "succeeded")
    cal = http.get("/v1/planifies", headers=auth).json()["ordres"]
    assert cal[0]["statut"] == "cancelled" and cal[0]["a_venir"] is False
    # Aucune alerte « exécution en échec » pour un ordre annulé.
    assert not [x for x in _alertes(http, auth) if x.get("regle") == "execution"]
    # Non planifiable : gouvernance (l'agent refuserait) ; agent ancien.
    entreprise("plan-ok")
    x = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "core.schedule.cancel", "params": {"order_id": o["id"]}},
        headers=auth,
    )
    assert x.status_code == 422
    await ws.close()

    pk, auth = inscrire(http, "plan-ancien")
    entreprise("plan-ancien")
    a, ws = await _agent(serveur, http, auth, "ancien", procs=None, planifie=False, decls=DECLARATIONS)
    x = http.post(
        "/v1/ordres/preparation",
        json={"projet": "ancien", "env": "production", "action": "payments.reconcile", "params": {"reference": "PAY-123456"}, "planifie_a": t + H},
        headers=auth,
    )
    assert x.status_code == 409 and x.json()["detail"]["code"] == "agent_a_mettre_a_jour"
    await ws.close()


@pytest.mark.asyncio
async def test_procedure_planifiee(serveur, http):
    """Une procédure planifiée : étapes et heure dans les mêmes octets signés ; toutes les étapes doivent être
    planifiables ; le résultat signé porte l'heure, et l'Activité garde « planifie_a »."""
    pk, auth = inscrire(http, "proc-plan")
    entreprise("proc-plan")
    a, ws = await _agent(serveur, http, auth, "kaloum-shop")
    t = int(time.time())
    r = http.post(
        "/v1/projets/kaloum-shop/procedures/rattrapage/preparation",
        json={"env": "production", "etapes": [{}, {"reference": "PAY-654321"}], "planifie_a": t + H, "fenetre_s": 600},
        headers=auth,
    )
    assert r.status_code == 201, r.text
    o = r.json()
    c = json.loads(de64(o["octets"]))
    assert len(c["steps"]) == 2 and c["not_before"] == t + H and c["expires_at"] == t + H + 600 and c["deferred"] is True
    assert o["planifie"]["a"] == t + H and o["politique"]["a"] == t + H
    assert _signer(http, auth, pk, o)["statut"] == "sent"
    m = await _ordre_recu(ws)
    octets = de64(m["envelope"]["order"])
    await ws.send(json.dumps(a.recu(octets, "scheduled")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "scheduled")
    # Son heure venue, l'agent exécute et signe le résultat (la file d'envoi le remonte, même après une coupure).
    etapes = [{"step": 1, "action": "core.service.restart", "status": "succeeded"}, {"step": 2, "action": "payments.reconcile", "status": "succeeded"}]
    await ws.send(json.dumps(_resultat(a, octets, procedure="rattrapage", steps=etapes, not_before=t + H)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    ev = [e for e in http.get("/v1/journal?derniers=200", headers=auth).json() if e["type"] == "ordre.execute"][-1]
    assert ev["data"]["planifie_a"] == t + H and len(ev["data"]["etapes"]) == 2
    assert hors_ligne.telechargeable is not None
    await ws.close()
