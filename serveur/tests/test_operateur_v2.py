"""Back-office opérateur V2 : forfaits, contrats, dérogations (droits effectifs), prix, facturation manuelle, avoirs,
codes promo, création d'espace pour un client, version minimale et révocation d'agent, maintenance, rôles, exports."""

from __future__ import annotations

import json
import os
import time

import pytest
from conftest import inscrire
from test_connexion import _agent_approuve, _ouvrir
from test_facturation import faux  # noqa: F401  (fixture : faux prestataires)
from test_operateur import OPERATEUR, _confirmer, _ids
from websockets.exceptions import ConnectionClosed

from kantama_central import formules
from kantama_central.modeles import Espace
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


# ── Droits effectifs (sans base) ────────────────────────────────────────────
def test_droits_contrat_echeance_derogations():
    e = Espace(formule="solo")
    e.contrat, e.derogations = None, None
    assert formules.droits(e).membres == 1 and formules.droits(e).libelle == "Solo"
    e.contrat = {
        "base": "entreprise",
        "libelle": "Entreprise ACME",
        "droits": {"membres": 40, "sso": False},
        "debut": 0,
        "fin": 2000,
        "renouvellement": False,
        "retour": "equipe",
    }
    d = formules.droits(e, t=1000)
    assert (d.nom, d.libelle, d.membres, d.sso, d.scim) == ("entreprise", "Entreprise ACME", 40, False, True)
    # Échu sans renouvellement : la formule de retour, au calcul même.
    d = formules.droits(e, t=3000)
    assert (d.nom, d.membres) == ("equipe", None) and not formules.contrat_actif(e, 3000)
    # Renouvellement automatique : actif au-delà de la date de fin.
    e.contrat = {**e.contrat, "renouvellement": True}
    assert formules.droits(e, t=3000).libelle == "Entreprise ACME"
    # Dérogations : appliquées par-dessus, seulement tant qu'elles courent ; clé inconnue ignorée à la lecture.
    e.derogations = [{"droits": {"projets": 99}, "fin": 5000}, {"droits": {"tableaux": 7}, "fin": 100}, {"droits": {"inexistant": 1}}]
    d = formules.droits(e, t=1000)
    assert d.projets == 99 and d.tableaux is None and d.membres == 40
    assert formules.droits(e, t=6000).projets is None
    # Validation des saisies.
    with pytest.raises(ValueError):
        formules.valider_droits({"inexistant": True})
    with pytest.raises(ValueError):
        formules.valider_droits({"sso": "oui"})
    with pytest.raises(ValueError):
        formules.valider_droits({"politiques": "toutes"})
    assert formules.valider_droits({"membres": None, "restaurations": "quotidienne"}) == {"membres": None, "restaurations": "quotidienne"}


# ── Forfaits, contrats, dérogations ─────────────────────────────────────────
FORFAIT = {
    "nom": "entreprise-acme",
    "libelle": "Entreprise ACME",
    "base": "entreprise",
    "droits": {"membres": 40, "sso": False},
    "prix": 9900,
    "devise": "EUR",
    "periode": "mois",
    "mode": "par_membre",
}


def test_forfait_contrat_derogation(serveur, http, operateur_v2):
    pk, op = _op(http, operateur_v2)
    _, client = inscrire(http, "v2-client-a")
    _, esp = _ids(http, client)
    cat = http.get("/v1/operateur/catalogue", headers=op).json()
    assert {c["nom"] for c in cat["champs"]} == set(formules.champs_droits()) and len(cat["modeles"]) == 3

    # Sans confirmation : 428 ; droits invalides : 422.
    assert http.post("/v1/operateur/forfaits", json=FORFAIT, headers=op).status_code == 428
    assert _geste(http, op, pk, "post", "/v1/operateur/forfaits", "forfait", "x", {**FORFAIT, "nom": "x-bad", "droits": {"sso": "oui"}}).status_code == 422
    f = _geste(http, op, pk, "post", "/v1/operateur/forfaits", "forfait", FORFAIT["nom"], FORFAIT)
    assert f.status_code == 201, f.text
    fid = f.json()["id"]

    # Contrat : figé sur la version signée.
    k = _geste(http, op, pk, "post", f"/v1/operateur/espaces/{esp}/contrats", "contrat", esp, {"forfait_id": fid, "reference": "BC-2026-14"})
    assert k.status_code == 201 and k.json()["etat"] == "actif" and k.json()["version"] == 1
    cid = k.json()["id"]
    fo = http.get("/v1/formule", headers=client).json()
    assert fo["libelle"] == "Entreprise ACME" and fo["droits"]["membres"] == 40 and fo["droits"]["sso"] is False and fo["contrat"]["libelle"] == "Entreprise ACME"

    # Modifier le forfait crée une version ; le contrat ne bouge pas tant qu'on ne le passe pas à la nouvelle.
    m = _geste(http, op, pk, "put", f"/v1/operateur/forfaits/{fid}", "forfait", fid, {**FORFAIT, "droits": {"membres": 60}})
    assert m.status_code == 200 and m.json()["version"] == 2
    assert http.get("/v1/formule", headers=client).json()["droits"]["membres"] == 40
    v = _geste(http, op, pk, "post", f"/v1/operateur/contrats/{cid}/version", "contrat", esp)
    assert v.status_code == 200 and v.json()["version"] == 2
    assert http.get("/v1/formule", headers=client).json()["droits"]["membres"] == 60
    detail = http.get(f"/v1/operateur/forfaits/{fid}", headers=op).json()
    assert [x["version"] for x in detail["versions"]] == [2, 1] and detail["contrats_actifs"] == 1

    # Dérogation par-dessus le contrat, puis retrait.
    d = _geste(http, op, pk, "post", f"/v1/operateur/espaces/{esp}/derogations", "derogation", esp, {"droits": {"projets": 7}, "motif": "pilote"})
    assert d.status_code == 201
    assert http.get("/v1/formule", headers=client).json()["droits"]["projets"] == 7
    r = _geste(http, op, pk, "post", f"/v1/operateur/espaces/{esp}/derogations/{d.json()['id']}/retrait", "derogation", esp)
    assert r.status_code == 200 and http.get("/v1/formule", headers=client).json()["droits"]["projets"] is None

    # Fin du contrat : retour à la formule standard (celle de l'espace au moment du contrat : Solo).
    fin = _geste(http, op, pk, "post", f"/v1/operateur/contrats/{cid}/fin", "contrat", esp)
    assert fin.status_code == 200 and fin.json()["etat"] == "termine"
    fo = http.get("/v1/formule", headers=client).json()
    assert fo["formule"] == "solo" and fo["contrat"] is None

    # Contrat déjà échu (début et fin passés), sans renouvellement : retour immédiat, au calcul.
    t = int(time.time())
    k = _geste(http, op, pk, "post", f"/v1/operateur/espaces/{esp}/contrats", "contrat", esp, {"forfait_id": fid, "debut": t - 100, "fin": t - 10, "retour": "equipe"})
    assert k.status_code == 201 and k.json()["etat"] == "echu"
    assert http.get(f"/v1/operateur/espaces/{esp}/commerce", headers=op).json()["droits"]["nom"] == "equipe"

    # Archivé : plus proposé.
    assert _geste(http, op, pk, "post", f"/v1/operateur/forfaits/{fid}/archive", "forfait", fid).status_code == 200
    assert _geste(http, op, pk, "post", f"/v1/operateur/espaces/{esp}/contrats", "contrat", esp, {"forfait_id": fid}).status_code == 409
    types = {x["type"] for x in http.get("/v1/operateur/journal", headers=op).json()["evenements"]}
    assert {"operateur.forfait_cree", "operateur.contrat_attribue", "operateur.derogation", "operateur.contrat_termine"} <= types


# ── Facturation manuelle, virement, avoir, exports ──────────────────────────
def test_facturation_manuelle_virement_avoir(serveur, http, operateur_v2):
    pk, op = _op(http, operateur_v2)
    _, client = inscrire(http, "v2-client-fact")
    _, esp = _ids(http, client)
    lignes = [{"libelle": "Accompagnement de mise en production", "quantite": 2, "unitaire": 50000}]
    r = _geste(http, op, pk, "post", f"/v1/operateur/espaces/{esp}/factures", "facture", esp, {"devise": "EUR", "lignes": lignes, "remise_pourcentage": 10})
    assert r.status_code == 201, r.text
    f = r.json()
    assert f["numero"].startswith("F20") and f["etat"] == "a_regler" and f["total"] == 90000 and f["lignes"][-1]["montant"] == -10000
    # Le client la voit, mais ne la règle pas par carte : virement.
    assert any(x["numero"] == f["numero"] for x in http.get("/v1/facturation", headers=client).json()["factures"])
    assert http.post(f"/v1/facturation/factures/{f['id']}/reglement", json={"moyen": "carte"}, headers=client).status_code == 409
    v = _geste(http, op, pk, "post", f"/v1/operateur/factures/{f['id']}/virement", "facture", esp, {"reference": "VIR-0042"})
    assert v.status_code == 200 and v.json()["etat"] == "payee"
    pai = [p for p in http.get("/v1/operateur/facturation", headers=op).json()["paiements"] if p["espace"] == "v2-client-fact"]
    assert pai and pai[0]["prestataire"] == "virement" and pai[0]["etat"] == "valide" and pai[0]["montant"] == 90000

    # Avoir partiel, puis un avoir qui dépasserait le reste : refusé.
    a = _geste(http, op, pk, "post", f"/v1/operateur/factures/{f['id']}/avoir", "facture", esp, {"motif": "geste commercial", "montant": 30000})
    assert a.status_code == 201 and a.json()["total"] == -30000 and a.json()["numero"].startswith("F20") and a.json()["numero"] != f["numero"]
    assert _geste(http, op, pk, "post", f"/v1/operateur/factures/{f['id']}/avoir", "facture", esp, {"motif": "trop", "montant": 60001}).status_code == 409

    # Exports CSV : BOM UTF-8, séparateur « ; », numéros présents.
    csv = http.get("/v1/operateur/exports/factures.csv", headers=op)
    assert csv.status_code == 200 and csv.headers["content-type"].startswith("text/csv")
    assert csv.content.startswith(b"\xef\xbb\xbf") and f["numero"] in csv.text and "numero;espace;genre" in csv.text
    lignes = http.get("/v1/operateur/exports/espaces.csv", headers=op).text.splitlines()
    assert lignes[0].lstrip("﻿") == "id;adresse;nom;formule;contrat;etat;cree_le" and sum(";v2-client-fact;" in x for x in lignes) == 1
    assert http.get("/v1/operateur/exports/inconnu.csv", headers=op).status_code == 404


# ── Création d'espace pour un client ────────────────────────────────────────
def test_creation_espace_proprietaire_invite(serveur, http, operateur_v2):
    pk, op = _op(http, operateur_v2)
    corps = {"slug": "v2-acme", "nom": "ACME Guinée", "formule": "equipe", "email_proprietaire": "dg@acme-v2.example", "nom_proprietaire": "Mme la DG"}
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
    assert http.get("/v1/formule", headers=auth).json()["formule"] == "equipe"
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


# ── Maintenance, rôles, prix ────────────────────────────────────────────────
def test_maintenance_roles_prix(serveur, http, operateur_v2):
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

    # Équipe : un « support » lit tout et n'agit sur rien ; une « finance » agit sur l'argent, pas sur les espaces.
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
    assert _geste(http, sup, pk_sup, "post", "/v1/operateur/codes-promo", "promo", "SUP", {"code": "SUPPORT10", "genre": "pourcentage", "valeur": 10}).status_code == 403
    assert http.get("/v1/operateur/exports/factures.csv", headers=sup).status_code == 403
    assert _geste(http, fin, pk_fin, "post", "/v1/operateur/codes-promo", "promo", "FIN10", {"code": "FIN10", "genre": "pourcentage", "valeur": 10}).status_code == 201
    _, esp_c = _ids(http, client)
    assert _geste(http, fin, pk_fin, "post", f"/v1/operateur/espaces/{esp_c}/suspension", "suspendre", esp_c, {"motif": "essai"}).status_code == 403
    assert _geste(http, op, pk, "post", f"/v1/operateur/operateurs/{uid_sup}/retrait", "operateurs", uid_sup).status_code == 200
    assert http.get("/v1/operateur/vue", headers=sup).status_code == 404

    # Prix publics : posés par l'opérateur, ils remplacent ceux de la configuration ; « rétablir » rend la configuration.
    from kantama_central.config import reglages

    config = reglages().prix_eur_membre_mois
    assert _geste(http, fin, pk_fin, "put", "/v1/operateur/prix", "prix", "plateforme", {"prix_eur_membre_mois": 2500}).status_code == 200
    assert http.get("/v1/facturation", headers=client).json()["prix"]["EUR"]["mois"] == 2500
    p = _geste(http, fin, pk_fin, "put", "/v1/operateur/prix", "prix", "plateforme", {"retablir": ["prix_eur_membre_mois"]})
    assert p.status_code == 200 and p.json()["prix"]["prix_eur_membre_mois"]["effectif"] == config
    assert http.get("/v1/facturation", headers=client).json()["prix"]["EUR"]["mois"] == config


# ── Code promo au passage à Équipe (faux prestataires) ──────────────────────
def test_code_promo_au_passage(http, faux, operateur_v2):  # noqa: F811
    pk, op = _op(http, operateur_v2)
    _, client = inscrire(http, "v2-client-promo")
    corps = {"code": "moitie", "genre": "pourcentage", "valeur": 50, "usages_max": 1, "formules": ["equipe"]}
    assert _geste(http, op, pk, "post", "/v1/operateur/codes-promo", "promo", "MOITIE", corps).status_code == 201
    assert http.post("/v1/facturation/passage", json={"cycle": "mois", "moyen": "carte", "code_promo": "INCONNU"}, headers=client).status_code == 422
    o = http.post("/v1/facturation/passage", json={"cycle": "mois", "moyen": "carte", "code_promo": "moitie"}, headers=client)
    assert o.status_code == 201, o.text
    assert o.json()["paiement"]["montant"] == 950  # 19,00 € moins 50 %
    faux.stripe_payer(o.json()["url"].rsplit("/", 1)[-1], "ok")
    v = http.post(f"/v1/facturation/paiements/{o.json()['paiement']['id']}/verification", headers=client)
    assert v.status_code == 200 and v.json()["etat"] == "valide", v.text
    (fac,) = http.get("/v1/facturation", headers=client).json()["factures"]
    assert fac["total"] == 950 and [x["genre"] for x in fac["lignes"]] == ["base", "remise"]
    code = next(c for c in http.get("/v1/operateur/codes-promo", headers=op).json()["codes"] if c["code"] == "MOITIE")
    assert code["usages"] == 1  # compté au paiement validé
    # Plus d'usage disponible pour un autre client.
    _, autre = inscrire(http, "v2-client-promo-2")
    assert http.post("/v1/facturation/passage", json={"cycle": "mois", "moyen": "carte", "code_promo": "MOITIE"}, headers=autre).status_code == 409
