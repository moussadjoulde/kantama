"""SCIM 2.0 (lot H, docs/protocole-central-agent.md §46) contre un FAUX client SCIM qui parle comme Okta et comme
Entra ID : jeton porteur (montré une fois, gardé haché), création (membre en attente), filtre `userName eq`,
pagination, erreurs au format SCIM, PATCH `active: false` → sessions, flux en direct et jetons coupés TOUT DE SUITE,
ordre `core.member.remove` PRÉPARÉ (jamais transmis sans signature) avec l'alerte « départ à signer », réactivation
en attente d'approbation, suppression, propriétaire protégé, formule."""

import asyncio
import hashlib
import json
import secrets
import threading

import httpx
import pytest
from conftest import inscrire
from test_connexion import _attendre
from test_cycle import sql
from test_domaine import entreprise
from test_equipe import _agent, _confirmer, _inventaire, _membre

TYPE = "application/scim+json"


@pytest.fixture(autouse=True)
def _sans_limite_des_invitations():
    """Les invitations de ces essais ne doivent pas épuiser la limite anti-force brute (20 codes par adresse et par
    quart d'heure, en mémoire du central d'essai) des essais suivants."""
    yield
    from kantama_central import routes_equipe

    routes_equipe._ESSAIS.clear()


ERREUR = "urn:ietf:params:scim:api:messages:2.0:Error"
PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp"


class ClientScim:
    """Faux client SCIM : ce qu'envoient Okta (`value: {active: false}`, booléens) et Entra ID (`op: "Replace"`,
    `path`, booléens en texte « False »)."""

    def __init__(self, http: httpx.Client, jeton: str, style: str = "okta"):
        self.http, self.style = http, style
        self.entetes = {"Authorization": f"Bearer {jeton}", "Content-Type": TYPE, "Accept": TYPE}

    def get(self, chemin: str, **params):
        return self.http.get(f"/v1/scim/v2{chemin}", params=params, headers=self.entetes)

    def creer(self, email: str, prenom: str, nom: str, actif: bool = True, externe: str | None = None):
        corps = {
            "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
            "userName": email,
            "name": {"givenName": prenom, "familyName": nom},
            "emails": [{"primary": True, "value": email, "type": "work"}],
            "displayName": f"{prenom} {nom}",
            "active": actif if self.style == "okta" else str(actif),
            "externalId": externe or secrets.token_hex(6),
        }
        return self.http.post("/v1/scim/v2/Users", content=json.dumps(corps), headers=self.entetes)

    def actif(self, uid: str, valeur: bool):
        okta = [{"op": "replace", "value": {"active": valeur}}]
        entra = [{"op": "Replace", "path": "active", "value": "True" if valeur else "False"}]
        ops = okta if self.style == "okta" else entra
        return self.http.patch(f"/v1/scim/v2/Users/{uid}", content=json.dumps({"schemas": [PATCH], "Operations": ops}), headers=self.entetes)

    def supprimer(self, uid: str):
        return self.http.delete(f"/v1/scim/v2/Users/{uid}", headers=self.entetes)


def _jeton(http, auth, pk, espace_id: str) -> str:
    r = http.post("/v1/scim/jeton", json={"confirmation": _confirmer(http, auth, pk, "scim.jeton", espace_id)}, headers=auth)
    assert r.status_code == 201, r.text
    return r.json()["jeton_clair"]


def _espace_id(http, auth) -> str:
    return http.get("/v1/moi", headers=auth).json()["espace"]["id"]


def _email(nom: str) -> str:
    return f"{nom}.{secrets.token_hex(3)}@acme-scim.com"


def test_jeton_formule_et_erreurs(serveur, http):
    pk, auth = inscrire(http, "scim-jeton")
    eid = _espace_id(http, auth)
    # Solo : pas de jeton (402), l'écran le dit.
    r = http.post("/v1/scim/jeton", json={"confirmation": _confirmer(http, auth, pk, "scim.jeton", eid)}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "scim"
    assert http.get("/v1/scim", headers=auth).json()["droit"] is False
    entreprise("scim-jeton")
    jeton = _jeton(http, auth, pk, eid)
    assert jeton.startswith("kscim_")
    vue = http.get("/v1/scim", headers=auth).json()
    assert vue["droit"] and vue["jeton"]["debut"] == jeton[:12] and jeton not in json.dumps(vue)
    assert vue["adresse"].endswith("/v1/scim/v2")
    # Gardé haché seulement.
    ligne = sql("SELECT jeton_sha256, debut FROM scim_jetons WHERE espace_id = $1", eid)[0]
    assert bytes(ligne[0]) == hashlib.sha256(jeton.encode()).digest() and ligne[1] == jeton[:12]

    # Jeton absent, inconnu : 401 au format SCIM.
    for entetes in ({}, {"Authorization": "Bearer kscim_inconnu"}):
        r = http.get("/v1/scim/v2/Users", headers=entetes)
        assert r.status_code == 401 and r.headers["content-type"].startswith(TYPE)
        assert r.json()["schemas"] == [ERREUR] and r.json()["status"] == "401"
    c = ClientScim(http, jeton)
    assert c.get("/ServiceProviderConfig").json()["patch"]["supported"] is True
    assert c.get("/ResourceTypes").json()["Resources"][0]["endpoint"] == "/Users"
    assert c.get("/Groups").json()["totalResults"] == 0
    r = c.get("/Users", filter='userName co "acme"')
    assert r.status_code == 400 and r.json()["scimType"] == "invalidFilter"
    assert c.get("/Users/usr_inconnu").status_code == 404

    # Remplacer le jeton : l'ancien ne vaut plus rien ; révoquer : plus rien ne passe.
    nouveau = _jeton(http, auth, pk, eid)
    assert ClientScim(http, jeton).get("/Users").status_code == 401
    assert ClientScim(http, nouveau).get("/Users").status_code == 200
    assert http.delete("/v1/scim/jeton", headers=auth).status_code == 200
    assert ClientScim(http, nouveau).get("/Users").status_code == 401
    types = [e["type"] for e in http.get("/v1/journal?derniers=200", headers=auth).json()]
    assert "scim.jeton_cree" in types and "scim.jeton_revoque" in types


def test_creation_filtre_pagination(serveur, http):
    pk, auth = inscrire(http, "scim-creation")
    entreprise("scim-creation")
    c = ClientScim(http, _jeton(http, auth, pk, _espace_id(http, auth)))
    emails = [_email(n) for n in ("awa", "binta", "kadi")]
    ids = []
    for e, (p, n) in zip(emails, (("Awa", "Camara"), ("Binta", "Diallo"), ("Kadi", "Sow")), strict=True):
        r = c.creer(e, p, n)
        assert r.status_code == 201 and r.headers["content-type"].startswith(TYPE), r.text
        u = r.json()
        assert u["userName"] == e and u["active"] is True and u["displayName"] == f"{p} {n}" and u["meta"]["location"].endswith(u["id"])
        ids.append(u["id"])
    # Membre en attente, lecteur partout, code d'approbation (comme le provisionnement juste à temps du SSO).
    membres = {m["id"]: m for m in http.get("/v1/membres", headers=auth).json()["membres"]}
    assert membres[ids[0]]["etat"] == "en_attente" and membres[ids[0]]["code"] and membres[ids[0]]["nom"] == "Awa Camara"
    # Doublon : 409 uniqueness.
    r = c.creer(emails[0], "Awa", "Camara")
    assert r.status_code == 409 and r.json()["scimType"] == "uniqueness"
    # Filtre userName eq (insensible à la casse), externalId, inconnu.
    r = c.get("/Users", filter=f'userName eq "{emails[1].upper()}"').json()
    assert r["totalResults"] == 1 and r["Resources"][0]["id"] == ids[1]
    assert c.get("/Users", filter='userName eq "personne@acme-scim.com"').json()["totalResults"] == 0
    # Pagination : 4 membres (le propriétaire compris), 2 par page.
    p1 = c.get("/Users", startIndex=1, count=2).json()
    p2 = c.get("/Users", startIndex=3, count=2).json()
    assert p1["totalResults"] == p2["totalResults"] == 4 and p1["itemsPerPage"] == p2["itemsPerPage"] == 2
    assert {x["id"] for x in p1["Resources"]} | {x["id"] for x in p2["Resources"]} == {*ids, http.get("/v1/moi", headers=auth).json()["id"]}
    # Créé désactivé (Entra « False » en texte) : suspendu d'emblée.
    r = ClientScim(http, c.entetes["Authorization"][7:], "entra").creer(_email("djenab"), "Djénab", "Bah", actif=False)
    assert r.status_code == 201 and r.json()["active"] is False
    # Journal des appels : méthode, chemin, statut ; jamais le jeton.
    appels = http.get("/v1/scim", headers=auth).json()["appels"]
    assert any(a["methode"] == "POST" and a["statut"] == 201 for a in appels) and any(a["statut"] == 409 for a in appels)
    assert "kscim_" not in json.dumps(appels)
    assert http.get("/v1/scim", headers=auth).json()["membres"]["tenus"] == 4


@pytest.mark.parametrize("style", ["okta", "entra"])
@pytest.mark.asyncio
async def test_desactivation_coupe_tout_et_prepare_le_retrait(serveur, http, style):
    espace = f"scim-depart-{style}"
    pk, auth = inscrire(http, espace)
    entreprise(espace)
    eid = _espace_id(http, auth)
    c = ClientScim(http, _jeton(http, auth, pk, eid), style)
    # Awa : membre approuvée (invitation), signataire en production, connue de l'agent (sa liste de confiance l'annonce).
    a, ws = await _agent(serveur, http, auth)
    _, auth_awa, uid, _ = _membre(http, auth, {"production": "signataire"}, "Awa", "awa@acme-scim.com", pk, auth)
    await _inventaire(ws, {"keys": [], "members": [{"id": uid, "name": "Awa", "sign": ["production"]}]})
    assert await _attendre(lambda: uid in json.dumps(sql("SELECT inventaire FROM agents WHERE id = $1", a.id)[0][0]))
    assert http.get("/v1/moi", headers=auth_awa).status_code == 200
    jeton_mcp = http.post("/v1/assistants", json={"nom": "Claude", "portee": "lecture", "duree_j": 7}, headers=auth_awa)
    assert jeton_mcp.status_code == 201, jeton_mcp.text
    # Le fournisseur retrouve Awa par son adresse (comme Okta au premier rattachement).
    trouve = c.get("/Users", filter=f'userName eq "{http.get("/v1/moi", headers=auth_awa).json()["email"]}"').json()
    assert trouve["totalResults"] == 1 and trouve["Resources"][0]["id"] == uid

    # Flux en direct ouvert par Awa (Server-Sent Events) : il doit s'arrêter avec sa session.
    fin = threading.Event()
    lu: list[str] = []

    def ecouter():
        with httpx.Client(base_url=f"http://{serveur}", timeout=30) as h, h.stream("GET", "/v1/flux", headers=auth_awa) as r:
            for ligne in r.iter_lines():
                lu.append(ligne)
                if ligne.startswith("event: fin"):
                    break
        fin.set()

    threading.Thread(target=ecouter, daemon=True).start()
    assert await _attendre(lambda: any(x.startswith("retry") for x in lu))

    r = c.actif(uid, False)
    assert r.status_code == 200 and r.json()["active"] is False, r.text
    # Coupure immédiate : session refusée, flux arrêté, jeton d'assistant révoqué.
    assert http.get("/v1/moi", headers=auth_awa).status_code == 401
    assert await asyncio.get_running_loop().run_in_executor(None, fin.wait, 6)
    assert sql("SELECT count(*) FROM jetons_mcp WHERE utilisateur_id = $1 AND revoque_le IS NULL", uid)[0][0] == 0
    assert sql("SELECT count(*) FROM sessions WHERE utilisateur_id = $1", uid)[0][0] == 0
    membre = next(m for m in http.get("/v1/membres", headers=auth).json()["membres"] if m["id"] == uid)
    assert membre["etat"] == "suspendu"
    # Ordre de retrait PRÉPARÉ pour l'agent (brouillon, à signer), jamais transmis : l'agent ne reçoit rien.
    ordres = [o for o in http.get("/v1/ordres", headers=auth).json() if o["action"] == "core.member.remove"]
    assert len(ordres) == 1 and ordres[0]["statut"] == "draft" and ordres[0]["prepare_par"] == "fournisseur d'identité (SCIM)"
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(ws.recv(), 1)
    # Alerte « départ à signer ».
    alertes = http.get("/v1/alertes?etat=actives", headers=auth).json()["alertes"]
    depart = next(x for x in alertes if x["regle"] == "depart")
    assert depart["titre"] == "Départ à signer : Awa" and depart["donnees"]["membre"] == uid and depart["donnees"]["ordres"] == [ordres[0]["id"]]
    # Une passkey ne rouvre rien : la connexion d'Awa est refusée (403 membre_suspendu ou passkey inconnue).
    types = [e["type"] for e in http.get("/v1/journal?derniers=200", headers=auth).json()]
    assert "membre.suspendu" in types

    # Réactivation par le fournisseur : en attente d'une nouvelle approbation (nouveau code), rien n'est rendu seul.
    r = c.actif(uid, True)
    assert r.status_code == 200 and r.json()["active"] is True
    membre = next(m for m in http.get("/v1/membres", headers=auth).json()["membres"] if m["id"] == uid)
    assert membre["etat"] == "en_attente" and membre["code"]

    # L'agent a exécuté le retrait (son inventaire n'annonce plus Awa) : l'alerte se résout d'elle-même.
    await _inventaire(ws, {"keys": [], "members": []})
    assert await _attendre(lambda: not [x for x in http.get("/v1/alertes?etat=actives", headers=auth).json()["alertes"] if x["regle"] == "depart"], 80)
    await ws.close()


@pytest.mark.asyncio
async def test_suppression_proprietaire_et_formule(serveur, http):
    pk, auth = inscrire(http, "scim-suppression")
    entreprise("scim-suppression")
    eid = _espace_id(http, auth)
    c = ClientScim(http, _jeton(http, auth, pk, eid))
    moi = http.get("/v1/moi", headers=auth).json()["id"]
    # Le propriétaire ne se gère pas par SCIM.
    r = c.actif(moi, False)
    assert r.status_code == 403 and r.json()["schemas"] == [ERREUR]
    assert c.supprimer(moi).status_code == 403
    assert http.get("/v1/moi", headers=auth).status_code == 200
    # Suppression d'un membre : 204, introuvable ensuite, retiré de l'espace (adresse libérée).
    u = c.creer(_email("fanta"), "Fanta", "Kaba").json()
    assert c.supprimer(u["id"]).status_code == 204
    assert c.get(f"/Users/{u['id']}").status_code == 404
    assert u["id"] not in [m["id"] for m in http.get("/v1/membres", headers=auth).json()["membres"]]
    assert c.creer(u["userName"], "Fanta", "Kaba").status_code == 201  # l'adresse resert
    # Tant que SCIM tient les membres, la console ne réactive pas : le fournisseur fait foi.
    tenu = c.creer(_email("tenu"), "Te", "Nu").json()["id"]
    assert c.actif(tenu, False).status_code == 200

    def vue(uid: str) -> dict:
        return next(x for x in http.get("/v1/membres", headers=auth).json()["membres"] if x["id"] == uid)

    def reactiver(uid: str):
        return http.post(f"/v1/membres/{uid}/reactivation", json={"confirmation": _confirmer(http, auth, pk, "membre.reactivation", uid)}, headers=auth)

    assert vue(tenu)["reactivable"] is False
    r = reactiver(tenu)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "scim_en_vigueur"
    # Retour à Équipe : plus de création ni de réactivation par SCIM ; une désactivation passe toujours (sécurité).
    entreprise("scim-suppression", "equipe")
    assert c.creer(_email("nouveau"), "Nou", "Veau").status_code == 403
    autre = c.get("/Users", filter=f'userName eq "{u["userName"]}"').json()["Resources"][0]["id"]
    assert c.actif(autre, False).status_code == 200
    assert c.actif(autre, True).status_code == 403
    assert http.get("/v1/scim", headers=auth).json()["fige"] is True
    # Révision de D197 (2026-11-17) : une désactivation s'annule toujours. SCIM ne tenant plus les membres, un gestionnaire
    # réactive dans la console (sa passkey) ; comme par le fournisseur, cela n'ouvre rien : en attente, nouveau code.
    # Avant : 403 par SCIM et aucun chemin dans la console, le membre restait désactivé pour toujours.
    assert vue(autre)["etat"] == "suspendu" and vue(autre)["reactivable"] is True
    r = reactiver(autre)
    assert r.status_code == 200 and r.json()["etat"] == "en_attente", r.text
    assert vue(autre)["etat"] == "en_attente" and vue(autre)["code"] and vue(autre)["reactivable"] is False
    assert reactiver(autre).status_code == 409  # plus désactivé
    assert reactiver(tenu).status_code == 200  # jeton figé : SCIM ne tient plus personne
    assert "membre.reactive" in [e["type"] for e in http.get("/v1/journal?derniers=50", headers=auth).json()]
