"""Back-office opérateur : accès (404 pour tout autre), lectures, gestes confirmés par passkey et leurs effets réels."""

from __future__ import annotations

import os

import pytest
from conftest import inscrire

from outils import de64

OPERATEUR = "operateur-plateforme@exemple.com"
os.environ["KANTAMA_OPERATEURS"] = f'["{OPERATEUR.upper()}"]'  # comparaison sans casse


@pytest.fixture
def operateurs():
    """Change la liste des opérateurs pendant un test (le serveur d'essai tourne dans ce processus)."""
    from kantama_central.config import reglages

    avant = os.environ["KANTAMA_OPERATEURS"]

    def poser(valeur: str):
        os.environ["KANTAMA_OPERATEURS"] = valeur
        reglages.cache_clear()

    yield poser
    poser(avant)


def _confirmer(http, auth, pk, geste: str, cible: str) -> dict:
    o = http.post("/v1/operateur/confirmations/options", json={"geste": geste, "cible": cible}, headers=auth)
    assert o.status_code == 200, o.text
    return {"defi_id": o.json()["defi_id"], "credential": pk.signer(de64(o.json()["options"]["challenge"]))}


def _ids(http, auth) -> tuple[str, str]:
    m = http.get("/v1/moi", headers=auth).json()
    return m["id"], m["espace"]["id"]


def test_acces_404_pour_qui_n_est_pas_operateur(serveur, http, operateurs):
    _, client = inscrire(http, "op-client-a")
    pk_op, op = inscrire(http, "op-plateforme-a", OPERATEUR.replace("@", "+a@"))
    assert http.get("/v1/operateur/vue").status_code == 404  # sans session
    assert http.get("/v1/operateur/vue", headers=client).status_code == 404  # autre compte
    assert http.get("/v1/operateur/vue", headers=op).status_code == 404  # e-mail absent de la liste
    operateurs("[]")
    assert http.get("/v1/operateur/moi", headers=op).status_code == 404  # réglage vide : back-office désactivé
    operateurs(f'["{OPERATEUR.replace("@", "+a@")}"]')
    r = http.get("/v1/operateur/moi", headers=op)
    assert r.status_code == 200 and r.json()["email"] == OPERATEUR.replace("@", "+a@")


def test_lectures_et_gestes(serveur, http):
    pk_c, client = inscrire(http, "op-client-b")
    pk_op, op = inscrire(http, "op-plateforme-b", OPERATEUR)
    uid_c, esp_c = _ids(http, client)
    uid_op, esp_op = _ids(http, op)

    # Lectures.
    v = http.get("/v1/operateur/vue", headers=op).json()
    assert v["espaces"]["total"] >= 2 and v["utilisateurs"] >= 2 and "alembic" in v["central"] and v["central"]["base_octets"] > 0
    lst = http.get("/v1/operateur/espaces", params={"q": "op-client-b"}, headers=op).json()["espaces"]
    assert [e["slug"] for e in lst] == ["op-client-b"] and lst[0]["etat"] == "actif" and lst[0]["membres"] == 1
    d = http.get(f"/v1/operateur/espaces/{esp_c}", headers=op).json()
    assert d["formule"]["nom"] == "solo" and d["usage"]["membres"]["utilise"] == 1 and d["membres"][0]["passkeys"] == 1
    assert "cle_cose" not in str(d) and "cle_spki" not in str(d) and "jeton" not in str(d)
    u = http.get(f"/v1/operateur/utilisateurs/{uid_c}", headers=op).json()
    assert u["email"] == "op-client-b@exemple.com" and len(u["passkeys"]) == 1 and len(u["sessions"]) == 1
    assert set(u["passkeys"][0]) == {"libelle", "cree_le", "utilise_le", "suspendue"}  # jamais la clé
    assert http.get("/v1/operateur/utilisateurs", params={"q": "op-client-b"}, headers=op).json()["utilisateurs"][0]["id"] == uid_c
    assert "agents" in http.get("/v1/operateur/agents", params={"hors_ligne": True}, headers=op).json()
    f = http.get("/v1/operateur/facturation", headers=op).json()
    assert {"mois", "factures", "paiements"} <= set(f)

    # Geste sans confirmation : refusé (428), rien ne change.
    r = http.post(f"/v1/operateur/espaces/{esp_c}/suspension", json={"motif": "impayé"}, headers=op)
    assert r.status_code == 428
    assert http.get("/v1/projets", headers=client).status_code == 200
    # Confirmation d'un autre geste ou d'une autre cible : refusée.
    mauvaise = _confirmer(http, op, pk_op, "reactiver", esp_c)
    assert http.post(f"/v1/operateur/espaces/{esp_c}/suspension", json={"motif": "impayé", "confirmation": mauvaise}, headers=op).status_code == 403
    # Son propre espace : jamais.
    assert (
        http.post(
            f"/v1/operateur/espaces/{esp_op}/suspension", json={"motif": "essai", "confirmation": _confirmer(http, op, pk_op, "suspendre", esp_op)}, headers=op
        ).status_code
        == 409
    )

    # Suspendre : effet réel — la session du client ne vaut plus, aucune session ne s'ouvre, /v1/moi dit pourquoi.
    r = http.post(
        f"/v1/operateur/espaces/{esp_c}/suspension", json={"motif": "impayé grave", "confirmation": _confirmer(http, op, pk_op, "suspendre", esp_c)}, headers=op
    )
    assert r.status_code == 200 and r.json()["sessions_fermees"] == 1
    assert http.get("/v1/projets", headers=client).status_code == 401  # session fermée
    o = http.post("/v1/session/options", json={})
    assert o.status_code == 200, o.text
    rep = http.post("/v1/session/verifier", json={"defi_id": o.json()["defi_id"], "credential": pk_c.signer(de64(o.json()["options"]["challenge"]))})
    assert rep.status_code == 403 and rep.json()["detail"]["code"] == "espace_suspendu", rep.text
    assert http.get(f"/v1/operateur/espaces/{esp_c}", headers=op).json()["etat"] == "suspendu"

    # Réactiver.
    r = http.post(f"/v1/operateur/espaces/{esp_c}/reactivation", json={"confirmation": _confirmer(http, op, pk_op, "reactiver", esp_c)}, headers=op)
    assert r.status_code == 200 and r.json()["etat"] == "actif"

    # Formule : changée par le même chemin que la commande d'administration.
    r = http.post(
        f"/v1/operateur/espaces/{esp_c}/formule",
        json={"formule": "equipe", "raison": "geste commercial", "confirmation": _confirmer(http, op, pk_op, "formule", esp_c)},
        headers=op,
    )
    assert r.status_code == 200 and r.json()["vers"] == "equipe"
    d = http.get(f"/v1/operateur/espaces/{esp_c}", headers=op).json()
    assert d["formule"]["nom"] == "equipe" and d["formule"]["origine"] == "administration"
    # Pas en essai : rien à prolonger.
    assert (
        http.post(f"/v1/operateur/espaces/{esp_c}/essai", json={"jours": 7, "confirmation": _confirmer(http, op, pk_op, "essai", esp_c)}, headers=op).status_code == 409
    )

    # Verrouiller un compte : plus aucune session, plus de connexion ; déverrouiller.
    _, client2 = inscrire(http, "op-client-c")
    uid_c2, _ = _ids(http, client2)
    assert http.post(f"/v1/operateur/utilisateurs/{uid_c2}/verrou", json={"verrouille": True}, headers=op).status_code == 428
    r = http.post(f"/v1/operateur/utilisateurs/{uid_c2}/verrou", json={"verrouille": True, "confirmation": _confirmer(http, op, pk_op, "verrou", uid_c2)}, headers=op)
    assert r.status_code == 200 and r.json()["etat"] == "verrouille"
    assert http.get("/v1/moi", headers=client2).status_code == 401
    r = http.post(f"/v1/operateur/utilisateurs/{uid_c2}/verrou", json={"verrouille": False, "confirmation": _confirmer(http, op, pk_op, "verrou", uid_c2)}, headers=op)
    assert r.status_code == 200 and r.json()["etat"] == "actif"
    assert (
        http.post(
            f"/v1/operateur/utilisateurs/{uid_op}/verrou", json={"verrouille": True, "confirmation": _confirmer(http, op, pk_op, "verrou", uid_op)}, headers=op
        ).status_code
        == 409
    )

    # Révoquer les sessions.
    _, client3 = inscrire(http, "op-client-d")
    uid_c3, _ = _ids(http, client3)
    r = http.post(f"/v1/operateur/utilisateurs/{uid_c3}/revocation-sessions", json={"confirmation": _confirmer(http, op, pk_op, "sessions", uid_c3)}, headers=op)
    assert r.status_code == 200 and r.json()["sessions_fermees"] == 1
    assert http.get("/v1/moi", headers=client3).status_code == 401

    # Journal : chaque geste est inscrit avec son auteur.
    j = http.get("/v1/operateur/journal", headers=op).json()["evenements"]
    types = {e["type"] for e in j}
    assert {
        "operateur.espace_suspendu",
        "operateur.espace_reactive",
        "operateur.formule",
        "operateur.compte_verrouille",
        "operateur.compte_deverrouille",
        "operateur.sessions_revoquees",
    } <= types
    assert all(e["par"] == uid_op and e["operateur"] == OPERATEUR for e in j if e["type"].startswith("operateur.") and e["espace"].startswith("op-client-"))
    filtre = http.get("/v1/operateur/journal", params={"espace": "op-client-b", "type": "operateur.espace"}, headers=op).json()["evenements"]
    assert {e["type"] for e in filtre} == {"operateur.espace_suspendu", "operateur.espace_reactive"}


def test_reglages_plateforme_effets_reels(serveur, http):
    pk_op, op = inscrire(http, "op-plateforme-c", OPERATEUR.replace("@", "+c@"))
    import json

    avant = os.environ["KANTAMA_OPERATEURS"]
    os.environ["KANTAMA_OPERATEURS"] = json.dumps([*json.loads(avant), OPERATEUR.replace("@", "+c@")])  # ajoute, sans retirer les autres
    from kantama_central.config import reglages

    reglages.cache_clear()

    def generaux(v: dict) -> dict:
        return {k: v[k] for k in ("inscriptions_ouvertes", "annonce")}

    try:
        assert generaux(http.get("/v1/operateur/reglages", headers=op).json()["reglages"]) == {"inscriptions_ouvertes": True, "annonce": ""}
        assert http.put("/v1/operateur/reglages", json={"inscriptions_ouvertes": False}, headers=op).status_code == 428
        r = http.put(
            "/v1/operateur/reglages",
            json={"inscriptions_ouvertes": False, "annonce": "  Maintenance   ce soir à 22 h  ", "confirmation": _confirmer(http, op, pk_op, "reglages", "plateforme")},
            headers=op,
        )
        assert r.status_code == 200 and generaux(r.json()["reglages"]) == {"inscriptions_ouvertes": False, "annonce": "Maintenance ce soir à 22 h"}
        # Effets réels : inscription refusée, annonce lisible sans session.
        o = http.post("/v1/comptes/inscription/options", json={"espace": "op-ferme", "nom": "X", "email": "op-ferme@exemple.com", "libelle": "PC"})
        assert o.status_code == 403 and o.json()["detail"]["code"] == "inscriptions_fermees"
        assert http.get("/v1/plateforme/annonce").json() == {"annonce": "Maintenance ce soir à 22 h"}
        j = http.get("/v1/operateur/journal", params={"type": "operateur.reglages"}, headers=op).json()["evenements"]
        assert j and j[0]["operateur"] == OPERATEUR.replace("@", "+c@")
    finally:
        r = http.put(
            "/v1/operateur/reglages",
            json={"inscriptions_ouvertes": True, "annonce": "", "confirmation": _confirmer(http, op, pk_op, "reglages", "plateforme")},
            headers=op,
        )
        assert r.status_code == 200 and generaux(r.json()["reglages"]) == {"inscriptions_ouvertes": True, "annonce": ""}
        assert http.get("/v1/plateforme/annonce").json() == {"annonce": None}
        os.environ["KANTAMA_OPERATEURS"] = avant
        reglages.cache_clear()
