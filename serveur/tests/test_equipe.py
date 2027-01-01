"""Équipe (lot B, docs/protocole-central-agent.md §37 à §40) : invitation à usage unique et à échéance, limite de
formule, approbation par passkey, rôles par environnement (refus d'un préparateur), signataires distincts, retrait
d'un membre (ordres core.member.remove), retour à Solo sans rien supprimer ni bloquer. La garantie elle-même est
chez l'agent (agent/internal/ordre/equipe_test.go) ; ici, le central applique la même règle et prépare les ordres."""

import json
import secrets

import asyncpg
import httpx
import pytest
from conftest import BASE_TEST, inscrire
from test_connexion import _attendre, _ouvrir

from outils import AgentFactice, Passkey, b64, de64

ENVS = ["staging", "production"]
DECLARATIONS = [
    {
        "id": "core.service.restart",
        "label": "Redémarrer un service",
        "level": "single",
        "environments": ENVS,
        "params": [{"name": "service", "type": "choice", "required": True, "choices": ["api"]}],
    },
    {
        "id": "payments.reconcile",
        "label": "Rapprocher un paiement",
        "level": "single",
        "environments": ENVS,
        "signers": {"production": 2},
        "params": [{"name": "reference", "type": "string", "required": True, "pattern": "PAY-[0-9]{6}"}],
    },
    {
        "id": "core.trust.add",
        "label": "Ajouter une passkey de confiance",
        "level": "double",
        "environments": [],
        "params": [
            {"name": "credential_id", "type": "string", "required": True, "pattern": "[A-Za-z0-9_-]+", "max_length": 1024},
            {"name": "alg", "type": "choice", "required": True, "choices": ["ES256", "RS256"]},
            {"name": "public_key", "type": "string", "required": True, "pattern": "[A-Za-z0-9_-]+", "max_length": 2048},
            {"name": "label", "type": "string", "required": True, "max_length": 64},
            {"name": "member", "type": "string", "required": False, "pattern": "[A-Za-z0-9_-]{1,32}", "max_length": 32},
        ],
    },
    {
        "id": "core.trust.remove",
        "label": "Retirer une passkey de confiance",
        "level": "single",
        "environments": [],
        "params": [{"name": "credential_id", "type": "string", "required": True, "pattern": "[A-Za-z0-9_-]+", "max_length": 1024}],
    },
    {
        "id": "core.member.set",
        "label": "Définir les droits de signature d'un membre",
        "level": "double",
        "environments": [],
        "params": [
            {"name": "member", "type": "string", "required": True, "pattern": "[A-Za-z0-9_-]{1,32}", "max_length": 32},
            {"name": "name", "type": "string", "required": True, "max_length": 64},
            {"name": "sign", "type": "string", "required": False, "pattern": "[a-z][a-z0-9-]{0,31}(?:,[a-z][a-z0-9-]{0,31})*", "max_length": 1024},
        ],
    },
    {
        "id": "core.member.remove",
        "label": "Retirer un membre et ses passkeys",
        "level": "single",
        "environments": [],
        "params": [{"name": "member", "type": "string", "required": True, "pattern": "[A-Za-z0-9_-]{1,32}", "max_length": 32}],
    },
]


async def _sql(requete: str, *args):
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    try:
        return await c.fetch(requete, *args)
    finally:
        await c.close()


def _id(pk: Passkey) -> str:
    return b64(pk.id)


def _confirmer(http, auth, pk: Passkey, but: str, cible: str) -> dict:
    o = http.post("/v1/confirmations/options", json={"but": but, "cible": cible}, headers=auth)
    assert o.status_code == 200, o.text
    return {"defi_id": o.json()["defi_id"], "credential": pk.signer(de64(o.json()["options"]["challenge"]))}


def _inviter(http, auth, roles: dict | None = None, nom: str = "Awa") -> dict:
    r = http.post("/v1/membres/invitations", json={"nom": nom, "roles": roles or {}}, headers=auth)
    assert r.status_code == 201, r.text
    return r.json()


def _rejoindre(http, code: str, nom: str, email: str, libelle: str = "PC") -> tuple[Passkey, dict, dict]:
    pk = Passkey()
    email = email.replace("@", f"+{secrets.token_hex(4)}@")  # une adresse = un compte, sur toute la base d'essai
    o = http.post("/v1/invitations/options", json={"code": code, "nom": nom, "email": email, "libelle": libelle})
    assert o.status_code == 200, o.text
    v = http.post("/v1/invitations/verifier", json={"defi_id": o.json()["defi_id"], "credential": pk.creer(o.json()["options"])})
    assert v.status_code == 201, v.text
    return pk, {"Authorization": f"Bearer {v.json()['jeton']}"}, v.json()


def _membre(http, auth, roles: dict, nom: str, email: str, pk_proprio: Passkey, auth_proprio: dict) -> tuple[Passkey, dict, str, dict]:
    """Invite, rejoint, approuve : renvoie (passkey, session, identifiant, réponse de l'approbation)."""
    inv = _inviter(http, auth_proprio, roles, nom)
    pk, a, v = _rejoindre(http, inv["code"], nom, email)
    uid = v["utilisateur"]["id"]
    r = http.post(f"/v1/membres/{uid}/approbation", json={"confirmation": _confirmer(http, auth_proprio, pk_proprio, "membre.approbation", uid)}, headers=auth_proprio)
    assert r.status_code == 200, r.text
    return pk, a, uid, r.json()


def _second_appareil(http, auth, libelle="iPhone"):
    second = Passkey()
    o = http.post("/v1/passkeys/options", json={"libelle": libelle}, headers=auth).json()
    assert http.post("/v1/passkeys/verifier", json={"defi_id": o["defi_id"], "credential": second.creer(o["options"])}, headers=auth).status_code == 201
    return second


async def _agent(serveur, http, auth, trust: dict | None = None):
    a = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    a.id = http.post("/v1/agents/enrolement", json=a.enrolement(code)).json()["agent_id"]
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte}, headers=auth).status_code == 200
    ws = await _ouvrir(serveur, a)
    await ws.recv()  # ready
    await _inventaire(ws, trust)
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return a, ws


async def _inventaire(ws, trust: dict | None):
    m = {"project": "boutique", "sha256": "ab" * 32, "environments": ENVS, "actions": [d["id"] for d in DECLARATIONS], "declarations": DECLARATIONS}
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": m, **({"trust": trust} if trust is not None else {})}))


def _preparer(http, auth, action="core.service.restart", env="production", params=None):
    return http.post("/v1/ordres/preparation", json={"projet": "boutique", "env": env, "action": action, "params": params or {"service": "api"}}, headers=auth)


def _signer(http, auth, pk: Passkey, o: dict):
    return http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth)


def _rendre(http, auth):
    """Termine l'essai Équipe pris par l'essai : `outils/formule.py echeances` (test_formules) parcourt toute la base."""
    if http.get("/v1/formule", headers=auth).json()["formule"] != "solo":
        assert http.post("/v1/formule/retour-solo", headers=auth).status_code == 200


def _ordre(http, auth, oid: str) -> dict:
    return next(x for x in http.get("/v1/ordres", headers=auth).json() if x["id"] == oid)


# ── Invitation : usage unique, échéance, limite de formule, approbation ──────
@pytest.mark.asyncio
async def test_invitation_usage_unique_echeance_et_limite(http):
    pk, auth = inscrire(http, "equipe-invitation")
    # Solo : 1 membre, déjà là → l'invitation est refusée (402, lien vers la formule).
    r = http.post("/v1/membres/invitations", json={}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "membres"
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    inv = _inviter(http, auth)
    assert len(inv["code"]) == 14 and inv["lien"].endswith(f"/invitation?code={inv['code']}") and inv["etat"] == "attente"
    c = http.post("/v1/invitations/consulter", json={"code": inv["code"].lower()})
    assert c.status_code == 200 and c.json()["espace"]["slug"] == "equipe-invitation" and c.json()["par"] == "Ibrahima D."

    awa, auth_awa, v = _rejoindre(http, inv["code"], "Awa", "awa@exemple.com", "PC d'Awa")
    assert v["etat"] == "en_attente" and len(v["code"]) == 6
    # Usage unique : le même code ne sert plus, ni pour consulter ni pour créer un compte.
    assert http.post("/v1/invitations/consulter", json={"code": inv["code"]}).status_code == 409
    assert http.post("/v1/invitations/options", json={"code": inv["code"], "nom": "X", "email": "x@exemple.com"}).status_code == 409
    # En attente : rien n'est lisible, sauf soi-même (et le code à comparer).
    r = http.get("/v1/projets", headers=auth_awa)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "membre_en_attente"
    moi = http.get("/v1/moi", headers=auth_awa).json()
    assert moi["etat"] == "en_attente" and moi["code"] == v["code"] and moi["role_espace"] == "membre"
    membres = http.get("/v1/membres", headers=auth).json()
    awa_vue = next(m for m in membres["membres"] if m["nom"] == "Awa")
    assert awa_vue["etat"] == "en_attente" and awa_vue["code"] == v["code"] and membres["formule"]["usage"] == 2
    # Approbation : passkey du gestionnaire (fraîche, liée à CE membre) ; jamais celle d'un autre membre.
    uid = v["utilisateur"]["id"]
    o = http.post("/v1/confirmations/options", json={"but": "membre.approbation", "cible": uid}, headers=auth).json()
    r = http.post(
        f"/v1/membres/{uid}/approbation", json={"confirmation": {"defi_id": o["defi_id"], "credential": awa.signer(de64(o["options"]["challenge"]))}}, headers=auth
    )
    assert r.status_code == 403
    r = http.post(f"/v1/membres/{uid}/approbation", json={"confirmation": _confirmer(http, auth, pk, "membre.approbation", uid)}, headers=auth)
    assert r.status_code == 200 and r.json()["etat"] == "actif"
    assert http.get("/v1/projets", headers=auth_awa).status_code == 200
    # Un membre (lecteur) n'invite pas.
    assert http.post("/v1/membres/invitations", json={}, headers=auth_awa).status_code == 403

    # Échéance : un code échu ne sert plus ; un code révoqué non plus.
    echu = _inviter(http, auth, nom="Bob")
    await _sql("UPDATE invitations SET expire_le = 1 WHERE id = $1", echu["id"])
    assert http.post("/v1/invitations/consulter", json={"code": echu["code"]}).status_code == 404
    revoque = _inviter(http, auth, nom="Chérif")
    assert http.delete(f"/v1/membres/invitations/{revoque['id']}", headers=auth).status_code == 200
    assert http.post("/v1/invitations/options", json={"code": revoque["code"], "nom": "C", "email": "c@exemple.com"}).status_code == 404
    types = [e["type"] for e in http.get("/v1/journal?derniers=200", headers=auth).json()]
    for t in ("membre.invite", "membre.rejoint", "membre.approuve", "membre.invitation_revoquee"):
        assert t in types, t
    _rendre(http, auth)


# ── Rôles par environnement : le préparateur ne signe pas ───────────────────
@pytest.mark.asyncio
async def test_role_refuse_et_synchronisation_des_agents(serveur, http):
    pk, auth = inscrire(http, "equipe-roles")
    mac = _second_appareil(http, auth, "Mac")
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    proprio = [{"id": _id(pk)[:16], "member": "", "label": "PC HP"}, {"id": _id(mac)[:16], "member": "", "label": "Mac"}]
    _, ws = await _agent(serveur, http, auth, {"keys": proprio, "members": []})
    roles = {"staging": "signataire", "production": "preparateur"}
    bob, auth_bob, bob_id, appro = _membre(http, auth, roles, "Bob", "bob@exemple.com", pk, auth)
    # À l'approbation : core.trust.add (sa passkey, rattachée à lui) et core.member.set (staging seulement), à signer.
    actions = sorted(o["action"] for o in appro["ordres"])
    assert actions == ["core.member.set", "core.trust.add"], appro
    poses = {o["action"]: o for o in http.get("/v1/ordres?statut=draft", headers=auth).json()}
    regle = json.loads(de64(poses["core.member.set"]["octets"]))["params"]
    assert regle == {"member": bob_id, "name": "Bob", "sign": "staging"}
    ajout = json.loads(de64(poses["core.trust.add"]["octets"]))["params"]
    assert ajout["member"] == bob_id and ajout["credential_id"] == _id(bob)
    # Ce sont des ordres de confiance : Bob (qui ne signe pas partout) ne peut pas les signer ; le propriétaire, si.
    assert _signer(http, auth_bob, bob, poses["core.member.set"]).status_code == 403
    assert poses["core.member.set"]["attend_ma_signature"] is True

    # Préparateur en production : il prépare, il ne signe pas (403 au central ; l'agent le refuserait aussi).
    r = _preparer(http, auth_bob)
    assert r.status_code == 201, r.text
    o = r.json()
    assert o["attend_ma_signature"] is False and [x["nom"] for x in o["en_attente_de"]] == ["Ibrahima D."]
    r = _signer(http, auth_bob, bob, o)
    assert r.status_code == 403 and "préparateur" in r.json()["detail"]
    assert _ordre(http, auth, o["id"])["attend_ma_signature"] is True
    # En staging, il signe.
    r = _preparer(http, auth_bob, env="staging")
    assert _signer(http, auth_bob, bob, r.json()).json()["statut"] in ("waiting", "sent")
    # Un lecteur ne prépare rien.
    _, auth_lea, _, _ = _membre(http, auth, {}, "Léa", "lea@exemple.com", pk, auth)
    r = _preparer(http, auth_lea, env="staging")
    assert r.status_code == 403 and "lecteur" in r.json()["detail"]
    # Changer un rôle prépare de nouveau core.member.set (l'agent annonce Bob en staging seulement).
    await _inventaire(ws, {"keys": [*proprio, {"id": _id(bob)[:16], "member": bob_id, "label": "PC"}], "members": [{"id": bob_id, "name": "Bob", "sign": ["staging"]}]})
    assert await _attendre(lambda: next(m for m in http.get("/v1/membres", headers=auth).json()["membres"] if m["nom"] == "Bob")["agents"][0]["a_jour"])
    r = http.put(f"/v1/membres/{bob_id}/roles", json={"roles": {"production": "signataire"}}, headers=auth)
    assert r.status_code == 200 and r.json()["changes"] == {"production": ["preparateur", "signataire"]}
    assert [x["action"] for x in r.json()["ordres"]] == ["core.member.set"]
    assert next(m for m in http.get("/v1/membres", headers=auth).json()["membres"] if m["nom"] == "Bob")["agents"][0]["a_jour"] is False
    await ws.close()
    _rendre(http, auth)


@pytest.mark.asyncio
async def test_agent_ancien_ne_recoit_jamais_un_membre(serveur, http):
    """Un agent qui ne déclare pas core.member.set croirait la passkey d'un membre au propriétaire : rien ne lui est
    préparé, la console dit de le mettre à jour ; la remise initiale ne donne que les passkeys du propriétaire."""
    pk, auth = inscrire(http, "equipe-ancien")
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    a = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    a.id = http.post("/v1/agents/enrolement", json=a.enrolement(code)).json()["agent_id"]
    _, _, awa_id, _ = _membre(http, auth, {}, "Awa", "awa@exemple.com", pk, auth)
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte}, headers=auth).status_code == 200
    etat = http.get(f"/v1/agents/enrolement/{a.id}", headers=a.entetes_etat()).json()
    assert [k["id"] for k in etat["trust"]["keys"]] == [_id(pk)] and "member" not in etat["trust"]["keys"][0]
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    anciennes = [d for d in DECLARATIONS if not d["id"].startswith("core.member.")]
    m = {"project": "boutique", "sha256": "ab" * 32, "environments": ENVS, "actions": [d["id"] for d in anciennes], "declarations": anciennes}
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": m}))
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    r = http.put(f"/v1/membres/{awa_id}/roles", json={"roles": {"production": "signataire"}}, headers=auth)
    assert r.status_code == 200 and r.json()["ordres"] == [] and "mettre à jour" in r.json()["sans_ordre"][0]["raison"]
    awa = next(m for m in http.get("/v1/membres", headers=auth).json()["membres"] if m["nom"] == "Awa")
    assert awa["agents"][0]["gere"] is False and awa["agents"][0]["a_jour"] is False
    await ws.close()
    _rendre(http, auth)


# ── Signataires multiples : N membres DISTINCTS ──────────────────────────────
@pytest.mark.asyncio
async def test_signataires_distincts(serveur, http):
    pk, auth = inscrire(http, "equipe-signataires")
    mac = _second_appareil(http, auth, "Mac")
    # Solo jamais passé à Équipe : une action à 2 membres distincts ne peut pas être réunie → 402, dit pourquoi.
    _, ws = await _agent(serveur, http, auth)
    r = _preparer(http, auth, "payments.reconcile", params={"reference": "PAY-000001"})
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "signataires"
    # En préproduction (staging), signers vaut 1.
    assert _preparer(http, auth, "payments.reconcile", env="staging", params={"reference": "PAY-000001"}).status_code == 201
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    r = _preparer(http, auth, "payments.reconcile", params={"reference": "PAY-000002"})
    assert r.status_code == 422 and "2 membres distincts" in r.json()["detail"]
    awa, auth_awa, awa_id, _ = _membre(http, auth, {"production": "signataire", "staging": "signataire"}, "Awa", "awa@exemple.com", pk, auth)

    r = _preparer(http, auth, "payments.reconcile", params={"reference": "PAY-000003"})
    assert r.status_code == 201, r.text
    o = r.json()
    assert o["membres_requis"] == 2 and o["requises"] == 2
    r = _signer(http, auth, pk, o)
    assert r.status_code == 200 and r.json()["statut"] == "draft" and r.json()["membres_signes"] == 1
    # Le second appareil du MÊME membre ne compte pas : il faut un autre membre.
    r = _signer(http, auth, mac, o)
    assert r.status_code == 409 and "autre membre" in r.json()["detail"]
    vue = _ordre(http, auth_awa, o["id"])
    assert vue["attend_ma_signature"] is True and [x["nom"] for x in vue["en_attente_de"]] == ["Awa"]
    assert _ordre(http, auth, o["id"])["attend_ma_signature"] is False
    r = _signer(http, auth_awa, awa, o)
    assert r.status_code == 200 and r.json()["statut"] in ("waiting", "sent") and r.json()["membres_signes"] == 2
    assert [x["nom"] for x in r.json()["signataires"]] == ["Ibrahima D.", "Awa"]
    # L'enveloppe relayée porte les deux signatures, telles quelles.
    recu = json.loads(await ws.recv())
    assert recu["type"] == "order" and len(recu["envelope"]["approvals"]) == 2
    evts = [e for e in http.get("/v1/journal?derniers=200", headers=auth).json() if e["type"] == "ordre.signe" and e["data"]["ordre"] == o["id"]]
    assert [e["data"]["nom"] for e in evts] == ["Ibrahima D.", "Awa"] and evts[-1]["data"]["membres_requis"] == 2
    await ws.close()
    _rendre(http, auth)


# ── Retrait d'un membre ──────────────────────────────────────────────────────
@pytest.mark.asyncio
async def test_retrait_d_un_membre(serveur, http):
    pk, auth = inscrire(http, "equipe-retrait")
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    _, ws = await _agent(serveur, http, auth, {"keys": [{"id": _id(pk)[:16], "member": "", "label": "PC HP"}], "members": []})
    awa, auth_awa, awa_id, _ = _membre(http, auth, {"production": "signataire", "staging": "signataire"}, "Awa", "awa@exemple.com", pk, auth)
    # L'agent annonce Awa (ordres signés exécutés) ; Awa signe à moitié un ordre double.
    await _inventaire(
        ws,
        {
            "keys": [{"id": _id(pk)[:16], "member": "", "label": "PC HP"}, {"id": _id(awa)[:16], "member": awa_id, "label": "PC"}],
            "members": [{"id": awa_id, "name": "Awa", "sign": ENVS}],
        },
    )
    o = _preparer(http, auth_awa, "payments.reconcile", params={"reference": "PAY-000009"}).json()
    assert _signer(http, auth_awa, awa, o).json()["signees"] == 1
    # Awa a branché un assistant (jeton MCP en lecture).
    from test_assistants import ENTETES_MCP, INITIALISER, creer_jeton

    jeton = creer_jeton(http, auth_awa, portee="lecture", nom="Assistant d'Awa")["jeton"]
    mcp = {**ENTETES_MCP, "Authorization": f"Bearer {jeton}"}
    assert httpx.post(f"http://{serveur}/mcp", json=INITIALISER, headers=mcp).status_code == 200
    # Ni le propriétaire ni soi-même : refusé. Confirmation forte requise.
    proprio_id = http.get("/v1/moi", headers=auth).json()["id"]
    assert (
        http.post(f"/v1/membres/{proprio_id}/retrait", json={"confirmation": _confirmer(http, auth, pk, "membre.retrait", proprio_id)}, headers=auth).status_code == 409
    )
    r = http.post(f"/v1/membres/{awa_id}/retrait", json={"confirmation": _confirmer(http, auth, pk, "membre.retrait", awa_id)}, headers=auth)
    assert r.status_code == 200, r.text
    assert [x["action"] for x in r.json()["ordres"]] == ["core.member.remove"]
    retrait = _ordre(http, auth, r.json()["ordres"][0]["id"])
    assert json.loads(de64(retrait["octets"]))["params"] == {"member": awa_id}
    # Au central, tout de suite : plus de session, plus de passkey, sa signature en attente est retirée.
    assert http.get("/v1/projets", headers=auth_awa).status_code == 401
    assert _ordre(http, auth, o["id"])["signees"] == 0
    # Révision de D62/D123 (2026-11-17) : son jeton d'assistant est révoqué avec elle (avant : il lisait encore l'espace).
    assert httpx.post(f"http://{serveur}/mcp", json=INITIALISER, headers=mcp).status_code == 401
    assert all(m["nom"] != "Awa" for m in http.get("/v1/membres", headers=auth).json()["membres"])
    assert http.get("/v1/formule", headers=auth).json()["usage"]["membres"] == 1
    # Le propriétaire signe le retrait (une passkey) : relayé à l'agent.
    assert _signer(http, auth, pk, retrait).json()["statut"] in ("waiting", "sent")
    assert "membre.retire" in [e["type"] for e in http.get("/v1/journal?derniers=100", headers=auth).json()]
    await ws.close()
    _rendre(http, auth)


@pytest.mark.asyncio
async def test_retrait_signe_par_deux_passkeys_restantes(serveur, http):
    """D75 (révisée le 2026-11-17) : un retrait de la liste de confiance d'un agent se signe par min(2, passkeys de
    gouvernance restantes sur CET agent) ; l'agent l'impose, le central le suit (sinon il transmettait après une
    seule signature, et l'agent refusait)."""
    pk, auth = inscrire(http, "equipe-retrait-deux")
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    mac = _second_appareil(http, auth, "Mac")
    proprio = [{"id": _id(pk)[:16], "member": "", "label": "PC HP"}, {"id": _id(mac)[:16], "member": "", "label": "Mac"}]
    _, ws = await _agent(serveur, http, auth, {"keys": proprio, "members": []})
    awa, _, awa_id, _ = _membre(http, auth, {"production": "signataire", "staging": "signataire"}, "Awa", "awa@exemple.com", pk, auth)
    await _inventaire(ws, {"keys": [*proprio, {"id": _id(awa)[:16], "member": awa_id, "label": "PC"}], "members": [{"id": awa_id, "name": "Awa", "sign": ENVS}]})
    awa_vue = lambda: next(m for m in http.get("/v1/membres", headers=auth).json()["membres"] if m["id"] == awa_id)  # noqa: E731
    assert await _attendre(lambda: any(x["passkeys"] == 1 for x in awa_vue()["agents"]))
    r = http.post(f"/v1/membres/{awa_id}/retrait", json={"confirmation": _confirmer(http, auth, pk, "membre.retrait", awa_id)}, headers=auth)
    assert r.status_code == 200, r.text
    retrait = _ordre(http, auth, r.json()["ordres"][0]["id"])
    # Restent le PC et le Mac du propriétaire : deux signatures.
    assert retrait["niveau"] == "double" and retrait["requises"] == 2
    assert _signer(http, auth, pk, retrait).json()["statut"] == "draft"
    assert _signer(http, auth, mac, _ordre(http, auth, retrait["id"])).json()["statut"] in ("waiting", "sent")
    # Tant que l'agent annonce Awa (gestionnaire), retirer le Mac se signe à deux (PC + Awa restent).
    m = _preparer(http, auth, "core.trust.remove", params={"credential_id": _id(mac)})
    assert m.status_code == 201, m.text
    assert m.json()["niveau"] == "double" and m.json()["requises"] == 2
    # Awa retirée par l'agent ; le Mac perdu : il ne reste que le PC capable de gouverner, une signature suffit.
    await _inventaire(ws, {"keys": proprio, "members": []})
    assert await _attendre(lambda: _preparer(http, auth, "core.trust.remove", params={"credential_id": _id(mac)}).json()["niveau"] == "single")
    m = _preparer(http, auth, "core.trust.remove", params={"credential_id": _id(mac)})
    assert m.status_code == 201, m.text
    assert m.json()["niveau"] == "single" and m.json()["requises"] == 1
    await ws.close()
    _rendre(http, auth)


# ── Retour à Solo d'un espace Équipe de 3 membres ────────────────────────────
@pytest.mark.asyncio
async def test_retour_a_solo_ne_supprime_ni_ne_bloque(serveur, http):
    pk, auth = inscrire(http, "equipe-solo")
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    _, ws = await _agent(serveur, http, auth)
    awa, auth_awa, awa_id, _ = _membre(http, auth, {"production": "signataire", "staging": "signataire"}, "Awa", "awa@exemple.com", pk, auth)
    _, _, bob_id, _ = _membre(http, auth, {"staging": "preparateur"}, "Bob", "bob@exemple.com", pk, auth)
    attente = _inviter(http, auth, nom="Chérif")
    # Un ordre à 2 membres distincts, signé à moitié avant le retour.
    o = _preparer(http, auth, "payments.reconcile", params={"reference": "PAY-000010"}).json()
    assert _signer(http, auth, pk, o).json()["statut"] == "draft"

    assert http.post("/v1/formule/retour-solo", headers=auth).status_code == 200
    f = http.get("/v1/formule", headers=auth).json()
    assert f["formule"] == "solo" and f["usage"]["membres"] == 3 and f["depassements"] == ["membres"]
    m = http.get("/v1/membres", headers=auth).json()
    assert sorted(x["nom"] for x in m["membres"]) == ["Awa", "Bob", "Ibrahima D."]  # personne n'est supprimé
    assert m["formule"]["depasse"] is True and m["formule"]["invitation_possible"] is False
    # Plus d'invitation, et l'invitation en cours ne fait entrer personne.
    assert http.post("/v1/membres/invitations", json={}, headers=auth).status_code == 402
    pkc = Passkey()
    opt = http.post("/v1/invitations/options", json={"code": attente["code"], "nom": "Chérif", "email": "cherif@exemple.com"})
    assert opt.status_code == 200
    v = http.post("/v1/invitations/verifier", json={"defi_id": opt.json()["defi_id"], "credential": pkc.creer(opt.json()["options"])})
    assert v.status_code == 402 and v.json()["detail"]["ressource"] == "membres"
    # Rôles figés : ils continuent de s'appliquer, mais ne changent plus.
    r = http.put(f"/v1/membres/{bob_id}/roles", json={"roles": {"production": "signataire"}}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "roles"
    # Aucun ordre bloqué : l'ordre à 2 membres se termine, et un nouveau se prépare et se signe.
    assert _signer(http, auth_awa, awa, o).json()["statut"] in ("waiting", "sent")
    o2 = _preparer(http, auth, "payments.reconcile", params={"reference": "PAY-000011"})
    assert o2.status_code == 201, o2.text
    assert _signer(http, auth, pk, o2.json()).status_code == 200
    assert _signer(http, auth_awa, awa, o2.json()).json()["statut"] in ("waiting", "sent")
    # Retirer reste possible (cela ne fait que réduire).
    r = http.post(f"/v1/membres/{bob_id}/retrait", json={"confirmation": _confirmer(http, auth, pk, "membre.retrait", bob_id)}, headers=auth)
    assert r.status_code == 200
    assert http.get("/v1/formule", headers=auth).json()["usage"]["membres"] == 2
    await ws.close()
    _rendre(http, auth)
