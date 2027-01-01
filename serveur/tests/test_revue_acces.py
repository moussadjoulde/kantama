"""Revue des accès (lot L, docs/protocole-central-agent.md §50) : campagne ouverte (à la main ou par le planning de
l'espace), confirmation ou retrait ligne par ligne (jamais ses propres accès), élément non revu à l'échéance SIGNALÉ sans
rien retirer, passkeys et jetons inutilisés repérés, clôture par un rapport confirmé par passkey, versé au rapport de
conformité et vérifié par le vérificateur publié (processus à part, sans réseau).

Horloge injectée (`revue_acces.echeances(t)`), jamais d'attente réelle."""

import hashlib
import json
import time

import pytest
from conftest import inscrire
from test_connexion import _attendre
from test_cycle import _cli, sql
from test_derive import _verifier
from test_domaine import entreprise
from test_equipe import _membre, _second_appareil
from test_politiques import POLITIQUE, _agent, _politique
from test_urgence import DECLS

from kantama_central import revue_acces
from outils import b64, de64

J = 86400
RETRAIT = {
    "id": "core.trust.remove",
    "label": "Retirer une passkey de confiance",
    "level": "single",
    "environments": [],
    "params": [{"name": "credential_id", "type": "string", "required": True, "pattern": "[A-Za-z0-9_-]+", "max_length": 1024}],
}


def _vue(http, auth) -> dict:
    v = http.get("/v1/revue-acces", headers=auth)
    assert v.status_code == 200, v.text
    return v.json()


def _decider(http, auth, element: str, decision: str):
    return http.post(f"/v1/revue-acces/elements/{element}", json={"decision": decision}, headers=auth)


def _clore(http, auth, pk, campagne: str) -> dict:
    o = http.post(f"/v1/revue-acces/campagnes/{campagne}/cloture/options", headers=auth)
    assert o.status_code == 200, o.text
    o = o.json()
    octets = de64(o["rapport"])
    # La console relit le rapport et recalcule le défi avant de le signer.
    assert b64(hashlib.sha256(b"kantama/revue-acces/v1\x00" + octets).digest()) == o["options"]["challenge"]
    r = http.post(f"/v1/revue-acces/campagnes/{campagne}/cloture", json={"defi_id": o["defi_id"], "credential": pk.signer(de64(o["options"]["challenge"]))}, headers=auth)
    assert r.status_code == 200, r.text
    return json.loads(octets)


def test_formule_et_gestionnaire(http):
    pk, auth = inscrire(http, "rva-formule")
    v = _vue(http, auth)
    assert v["droit"] is False and v["en_cours"] is None and v["reglages"] == revue_acces.DEFAUTS
    assert http.post("/v1/revue-acces/campagnes", headers=auth).status_code == 402
    assert http.put("/v1/revue-acces/reglages", json={"periodicite_j": 30}, headers=auth).status_code == 402
    entreprise("rva-formule", "equipe")
    assert http.put("/v1/revue-acces/reglages", json={"periodicite_j": 7}, headers=auth).status_code == 422
    assert _vue(http, auth)["droit"] is True
    r = http.put("/v1/revue-acces/reglages", json={"periodicite_j": 30, "inutilise_j": 60}, headers=auth)
    assert r.status_code == 200 and r.json()["reglages"]["periodicite_j"] == 30 and r.json()["reglages"]["inutilise_j"] == 60


@pytest.mark.asyncio
async def test_campagne_complete_sans_retrait_automatique(serveur, http, tmp_path):
    pk, auth = inscrire(http, "rva-campagne")
    entreprise("rva-campagne")
    second = _second_appareil(http, auth)
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _politique(t), DECLS)
    pk_awa, auth_awa, awa, _ = _membre(http, auth, {"staging": "signataire", "production": "signataire"}, "Awa", "awa@exemple.com", pk, auth)
    pk_bob, auth_bob, bob, _ = _membre(http, auth, {"staging": "preparateur", "production": "signataire"}, "Bob", "bob@exemple.com", pk, auth)
    # Un jeton d'assistant créé il y a 120 jours, jamais utilisé ; une passkey de Bob inutilisée depuis 100 jours.
    j = http.post("/v1/assistants", json={"nom": "Claude du support", "portee": "lecture", "duree_j": 90}, headers=auth_bob)
    assert j.status_code == 201, j.text
    sql("UPDATE jetons_mcp SET cree_le = $1 WHERE id = $2", t - 120 * J, j.json()["id"])
    sql("UPDATE passkeys SET utilise_le = $1, cree_le = $1 WHERE utilisateur_id = $2", t - 100 * J, bob)
    # Agent qui annonce la passkey de Bob dans sa liste de confiance (ordre de retrait à préparer pour lui).
    pk_bob_id = sql("SELECT id FROM passkeys WHERE utilisateur_id = $1", bob)[0][0]
    inv = _politique(t)
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "manifest": {
                    "project": "kaloum-shop",
                    "sha256": "ab" * 32,
                    "environments": ["staging", "production"],
                    "actions": [d["id"] for d in [*DECLS, RETRAIT]],
                    "declarations": [*DECLS, RETRAIT],
                },
                "policy": inv,
                "trust": {"keys": [{"id": pk_bob_id[:16], "member": bob}], "members": [{"id": bob, "name": "Bob", "sign": ["production"]}]},
            }
        )
    )
    assert await _attendre(lambda: sql("SELECT inventaire->'trust' IS NOT NULL FROM agents WHERE id = $1", a.id)[0][0] is True)

    # Signalements repérés en dehors de toute campagne.
    v = _vue(http, auth)
    sig = {(x["genre"], x["nom"]): x["signalements"] for x in v["signalements"]}
    assert "inutilisee" in sig[("jeton_mcp", "Bob")] and "inutilisee" in sig[("passkey", "Bob")]
    assert v["en_cours"] is None
    # Seul un gestionnaire ouvre une campagne.
    assert http.post("/v1/revue-acces/campagnes", headers=auth_bob).status_code == 403
    v = http.post("/v1/revue-acces/campagnes", headers=auth).json()
    camp = v["en_cours"]
    assert http.post("/v1/revue-acces/campagnes", headers=auth).status_code == 409
    el = {(x["nom"], x["genre"], x["cible"]): x for x in camp["elements"]}
    assert ("Bob", "role", "production") in el and ("Bob", "role", "staging") in el and ("Awa", "role", "production") in el
    assert ("Ibrahima D.", "passkey", el[("Ibrahima D.", "passkey", b64(pk.id)[:16])]["cible"]) in el
    assert el[("Bob", "jeton_mcp", j.json()["id"])]["signalements"] == ["inutilisee"]
    assert el[("Bob", "role", "production")]["detail"]["role"] == "signataire"
    assert camp["resume"]["a_revoir"] == len(camp["elements"]) and camp["resume"]["signales"] >= 2

    # Ses propres accès : revus par un autre gestionnaire (Awa est gestionnaire : elle signe partout).
    moi = next(x for x in camp["elements"] if x["nom"] == "Ibrahima D." and x["genre"] == "passkey")
    r = _decider(http, auth, moi["id"], "confirme")
    assert r.status_code == 409 and r.json()["detail"]["code"] == "ses_propres_acces"
    assert _decider(http, auth_awa, moi["id"], "confirme").status_code == 200
    assert _decider(http, auth_bob, el[("Awa", "role", "production")]["id"], "confirme").status_code == 403  # Bob n'est pas gestionnaire

    # Retirer le rôle de Bob en staging : rôle « lecteur » au central, core.member.set préparé (jamais transmis seul).
    r = _decider(http, auth, el[("Bob", "role", "staging")]["id"], "retire")
    assert r.status_code == 200, r.text
    assert sql("SELECT role FROM roles WHERE utilisateur_id = $1 AND env = 'staging'", bob)[0][0] == "lecteur"
    # Retirer la passkey inutilisée de Bob : suspendue au central ; core.trust.remove préparé pour l'agent qui la connaît.
    r = _decider(http, auth, el[("Bob", "passkey", pk_bob_id[:16])]["id"], "retire").json()
    assert len(r["element"]["suite"]["ordres"]) == 1, r
    (o,) = r["element"]["suite"]["ordres"]
    ordre = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert ordre["action"] == "core.trust.remove" and ordre["statut"] == "draft" and json.loads(de64(ordre["octets"]))["params"]["credential_id"] == pk_bob_id
    assert sql("SELECT suspendue_le IS NOT NULL FROM passkeys WHERE id = $1", pk_bob_id)[0][0] is True
    # Révision de D275 (2026-11-17) : comme un signalement (D97), la session ouverte par cette passkey est fermée tout
    # de suite (avant : elle restait valable jusqu'à 12 h, lecture et préparation comprises).
    assert http.get("/v1/moi", headers=auth_bob).status_code == 401
    # Retirer le jeton d'assistant : révoqué (il ne sert qu'au central).
    _decider(http, auth, el[("Bob", "jeton_mcp", j.json()["id"])]["id"], "retire")
    assert sql("SELECT revoque_le IS NOT NULL FROM jetons_mcp WHERE id = $1", j.json()["id"])[0][0] is True
    assert _decider(http, auth, el[("Bob", "role", "staging")]["id"], "confirme").status_code == 409  # déjà décidé
    # Clore avant la fin : refusé (éléments à revoir).
    assert http.post(f"/v1/revue-acces/campagnes/{camp['id']}/cloture/options", headers=auth).status_code == 409

    # Échéance passée (horloge injectée) : les éléments non revus sont SIGNALÉS, rien n'est retiré.
    faits = _cli("espace.py", "revue", "--a", str(camp["echeance"] + 60), "--espace", "rva-campagne")["faits"]
    assert any(f.get("en_retard") == camp["id"] for f in faits)
    v = _vue(http, auth)["en_cours"]
    non_revus = [x for x in v["elements"] if x["decision"] is None]
    assert non_revus and all(x["non_revu_le"] == camp["echeance"] for x in non_revus) and v["en_retard"] is True
    assert sql("SELECT role FROM roles WHERE utilisateur_id = $1 AND env = 'production'", bob)[0][0] == "signataire"
    assert sql("SELECT count(*) FROM passkeys WHERE utilisateur_id = $1", awa)[0][0] == 1
    (al,) = [x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == "revue"]
    assert "Rien n'a été retiré" in al["detail"] and http.post(f"/v1/alertes/{al['id']}/resolution", headers=auth).status_code == 409

    # Tout est décidé : clôture par le rapport de revue, confirmé par une passkey du gestionnaire.
    for x in non_revus:
        auteur = auth_awa if x["nom"] == "Ibrahima D." else auth
        assert _decider(http, auteur, x["id"], "confirme").status_code == 200
    rapport = _clore(http, auth, second, camp["id"])
    assert rapport["format"] == "kantama/revue-acces/v1" and rapport["resume"]["retires"] == 3 and rapport["resume"]["non_revus_a_echeance"] == len(non_revus)
    assert "@" not in json.dumps(rapport)  # aucune adresse e-mail
    v = _vue(http, auth)
    assert v["en_cours"] is None and v["historique"][0]["id"] == camp["id"] and v["historique"][0]["close_par"] == "Ibrahima D."
    (ev,) = [e for e in http.get("/v1/journal?derniers=300", headers=auth).json() if e["type"] == "revue_acces.close"]
    assert ev["data"]["sha256"] == v["historique"][0]["rapport_sha256"]
    assert [x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == "revue"] == []
    assert http.get(f"/v1/revue-acces/campagnes/{camp['id']}", headers=auth).json()["confirmation"]["libelle"] == "iPhone"

    # Le planning ouvre la campagne suivante à sa périodicité (horloge injectée) ; pas avant.
    assert not any(f.get("ouverte") for f in _cli("espace.py", "revue", "--a", str(int(time.time()) + 10), "--espace", "rva-campagne")["faits"])
    faits = _cli("espace.py", "revue", "--a", str(int(time.time()) + 91 * J), "--espace", "rva-campagne")["faits"]
    assert any(f["espace"] == "rva-campagne" and f.get("ouverte") for f in faits)
    assert _vue(http, auth)["en_cours"]["ouverte_par"] == "planning de l'espace"

    # Rapport de conformité : la revue y est versée (constat recalculé et rapport de revue vérifiés hors ligne).
    r = http.post("/v1/conformite/rapports", json={"debut": t - 60, "fin": int(time.time()) + 5}, headers=auth)
    assert r.status_code == 201, r.text
    x = http.get(f"/v1/conformite/rapports/{r.json()['id']}?format=json", headers=auth).json()
    c = {k["id"]: k for k in x["constats"]}
    assert c["revue_acces"]["valeur"]["closes"] == 1 and c["revue_acces"]["valeur"]["retires"] == 3 and c["revue_acces"]["preuves"] == "revue_acces"
    assert c["acces_urgence"]["valeur"]["ordres_urgence"] == 0
    v = _verifier(x, tmp_path)
    assert v.returncode == 0, v.stdout.decode("utf-8") + v.stderr.decode("utf-8")
    # Un rapport de revue modifié après coup : le vérificateur le voit.
    falsifie = json.loads(json.dumps(x))
    camp_x = next(y for y in falsifie["revue_acces"]["campagnes"] if y["statut"] == "close")
    autre = json.loads(de64(camp_x["rapport"]))
    autre["resume"]["retires"] = 0
    camp_x["rapport"] = b64(json.dumps(autre).encode())
    camp_x["rapport_sha256"] = hashlib.sha256(json.dumps(autre).encode()).hexdigest()
    from test_derive import _sceller

    v = _verifier(_sceller(falsifie), tmp_path)
    assert v.returncode != 0 and "revue des accès" in v.stdout.decode("utf-8")
    await ws.close()


def test_politique_sans_droit_ne_bloque_rien():
    """Les constats se recalculent à l'identique (fonction pure)."""
    camp = [
        {"statut": "close", "resume": {"confirmes": 4, "retires": 1, "non_revus_a_echeance": 2}, "en_retard_le": 1},
        {"statut": "en_cours", "resume": {"confirmes": 1, "retires": 0, "non_revus_a_echeance": 3}, "en_retard_le": 5},
    ]
    assert revue_acces.constat(camp) == {"campagnes": 2, "closes": 1, "elements_revus": 5, "retires": 1, "non_revus_a_echeance": 5, "en_retard": 1}
    assert POLITIQUE  # importé : mêmes déclarations que l'écran Politiques
