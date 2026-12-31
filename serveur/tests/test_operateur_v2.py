"""Back-office opérateur : création d'espace pour quelqu'un, version minimale et révocation d'agent, maintenance, rôles.
(Forfaits, contrats, dérogations, prix, factures et codes promo sont retirés : Kantama est gratuit, D411.)"""

from __future__ import annotations

import json
import os

import pytest
from conftest import inscrire
from test_connexion import _agent_approuve, _ouvrir
from test_operateur import OPERATEUR, _confirmer, _ids
from websockets.exceptions import ConnectionClosed

from outils import Passkey

# Un opérateur racine propre à ces essais (une adresse n'a qu'un compte ; celle de test_operateur sert déjà).
OP_V2 = "operateur-v2@exemple.com"
os.environ["KANTAMA_OPERATEURS"] = json.dumps([OPERATEUR.upper(), OP_V2])


@pytest.fixture(scope="module")
def operateur_v2(serveur):
    import httpx

    with httpx.Client(base_url=f"http://{serveur}", timeout=10) as h:
        return inscrire(h, "v2-op", OP_V2)


def _op(http, operateur_v2):
    return operateur_v2


def _geste(http, auth, pk, methode: str, chemin: str, geste: str, cible: str, corps: dict | None = None):
    corps = {**(corps or {}), "confirmation": _confirmer(http, auth, pk, geste, cible)}
    return getattr(http, methode)(chemin, json=corps, headers=auth)


def test_creation_espace_proprietaire_invite(serveur, http, operateur_v2):
    pk, op = _op(http, operateur_v2)
    corps = {"slug": "v2-acme", "nom": "ACME Guinée", "email_proprietaire": "dg@acme-v2.example", "nom_proprietaire": "Mme la DG"}
    r = _geste(http, op, pk, "post", "/v1/operateur/espaces", "creation", "v2-acme", corps)
    assert r.status_code == 201, r.text
    code = r.json()["code"]
    assert "/invitation?code=" in r.json()["lien"]
    assert _geste(http, op, pk, "post", "/v1/operateur/espaces", "creation", "v2-acme", corps).status_code == 409
    # Invitation nominative : une autre adresse est refusée.
    assert http.post("/v1/invitations/options", json={"code": code, "nom": "Intrus", "email": "intrus@example.com"}).status_code == 403
    proprio = Passkey()
    o = http.post("/v1/invitations/options", json={"code": code, "nom": "Mme la DG", "email": "dg@acme-v2.example"})
    assert o.status_code == 200, o.text
    v = http.post("/v1/invitations/verifier", json={"defi_id": o.json()["defi_id"], "credential": proprio.creer(o.json()["options"])})
    assert v.status_code == 201, v.text
    auth = {"Authorization": f"Bearer {v.json()['jeton']}"}
    moi = http.get("/v1/moi", headers=auth).json()
    assert moi["role_espace"] == "proprietaire" and moi["espace"]["slug"] == "v2-acme"
    assert http.get("/v1/formule", headers=auth).json()["formule"] == "libre"
    assert http.get("/v1/projets", headers=auth).status_code == 200  # actif tout de suite (pas d'approbation)


# ── Agents : version minimale, révocation ───────────────────────────────────
@pytest.mark.asyncio
async def test_agent_version_minimale_et_revocation(serveur, http, operateur_v2):
    pk, op = _op(http, operateur_v2)
    _, _, a = _agent_approuve(http, "v2-agent")  # l'agent d'essai annonce la version 0.4.2
    try:
        assert _geste(http, op, pk, "put", "/v1/operateur/reglages", "reglages", "plateforme", {"agent_version_min": "v1.0"}).status_code == 200
        ws = await _ouvrir(serveur, a)
        with pytest.raises(ConnectionClosed) as e:
            await ws.recv()
        assert e.value.rcvd.code == 4426 and "1.0" in e.value.rcvd.reason
        assert _geste(http, op, pk, "put", "/v1/operateur/reglages", "reglages", "plateforme", {"agent_version_min": "1.x"}).status_code == 422
        assert _geste(http, op, pk, "put", "/v1/operateur/reglages", "reglages", "plateforme", {"agent_version_min": "0.4"}).status_code == 200
        ws = await _ouvrir(serveur, a)
        await ws.recv()  # connecté : le central parle (pas de fermeture)
        # Révocation par l'exploitant : la connexion se ferme, une nouvelle est refusée.
        r = _geste(http, op, pk, "post", f"/v1/operateur/agents/{a.id}/revocation", "agent", a.id, {"motif": "serveur compromis"})
        assert r.status_code == 200 and r.json()["statut"] == "revoked"
        with pytest.raises(ConnectionClosed):
            for _ in range(20):
                await ws.recv()
        ws = await _ouvrir(serveur, a)
        with pytest.raises(ConnectionClosed) as e:
            await ws.recv()
        assert e.value.rcvd.code == 4403
    finally:
        _geste(http, op, pk, "put", "/v1/operateur/reglages", "reglages", "plateforme", {"agent_version_min": ""})


# ── Maintenance, rôles ────────────────────────────────────────────────
def test_maintenance_et_roles(serveur, http, operateur_v2):
    pk, op = _op(http, operateur_v2)
    _, client = inscrire(http, "v2-client-roles")
    pk_sup, sup = inscrire(http, "v2-support")
    pk_fin, fin = inscrire(http, "v2-finance")
    uid_sup, _ = _ids(http, sup)
    try:
        # Maintenance : écritures refusées (503) pour tous sauf les opérateurs ; lectures permises.
        assert (
            _geste(
                http, op, pk, "put", "/v1/operateur/reglages", "reglages", "plateforme", {"maintenance": True, "maintenance_message": "Mise à jour du central."}
            ).status_code
            == 200
        )
        r = http.post("/v1/agents/codes", headers=client)
        assert r.status_code == 503 and r.json()["detail"]["code"] == "maintenance" and "Mise à jour" in r.json()["detail"]["message"]
        assert http.get("/v1/projets", headers=client).status_code == 200
        assert http.get("/v1/plateforme/annonce").json() == {"annonce": "Mise à jour du central."}
        assert http.post("/v1/agents/codes", headers=op).status_code in (200, 201)
    finally:
        _geste(http, op, pk, "put", "/v1/operateur/reglages", "reglages", "plateforme", {"maintenance": False})
    assert http.post("/v1/agents/codes", headers=client).status_code in (200, 201)

    # Équipe : un « support » lit tout et n'agit sur rien ; une « finance » n'agit pas sur les espaces.
    assert http.get("/v1/operateur/vue", headers=sup).status_code == 404
    assert (
        _geste(
            http, op, pk, "post", "/v1/operateur/operateurs", "operateurs", "v2-support@exemple.com", {"email": "v2-support@exemple.com", "role": "support"}
        ).status_code
        == 201
    )
    assert (
        _geste(
            http, op, pk, "post", "/v1/operateur/operateurs", "operateurs", "v2-finance@exemple.com", {"email": "v2-finance@exemple.com", "role": "finance"}
        ).status_code
        == 201
    )
    assert http.get("/v1/operateur/moi", headers=sup).json()["role"] == "support"
    assert http.get("/v1/operateur/vue", headers=sup).status_code == 200
    assert http.get("/v1/operateur/exports/factures.csv", headers=sup).status_code == 404  # plus de factures
    _, esp_c = _ids(http, client)
    assert _geste(http, fin, pk_fin, "post", f"/v1/operateur/espaces/{esp_c}/suspension", "suspendre", esp_c, {"motif": "essai"}).status_code == 403
    assert _geste(http, op, pk, "post", f"/v1/operateur/operateurs/{uid_sup}/retrait", "operateurs", uid_sup).status_code == 200
    assert http.get("/v1/operateur/vue", headers=sup).status_code == 404
