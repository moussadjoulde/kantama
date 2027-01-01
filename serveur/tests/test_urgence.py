"""Accès d'urgence (lot L, docs/protocole-central-agent.md §50) : ce que fait le CENTRAL — brouillon bloqué par la politique
transformé en ordre d'urgence (justification dans les octets signés), alerte immédiate à tous les gestionnaires (push et
SMS, faux Expo et faux Nimba), signatures de gestionnaires distincts seulement, ordre retenu jusqu'à la fin de la carence,
opposition préparée, revue obligatoire après coup (l'alerte ne se ferme que par elle), formule et agent ancien.

Vrai central, vraie base ; agents factices Ed25519. Ce que l'AGENT garantit (règles franchies, signatures, carence,
opposition, gouvernance jamais) est essayé sur le vrai code de l'agent (Go : internal/central/urgence_test.go,
internal/ordre/urgence_test.go) et par les vecteurs partagés ci-dessous."""

import asyncio
import hashlib
import json
import pathlib
import time

import pytest
from conftest import inscrire
from test_cycle import _signer, sql
from test_domaine import entreprise
from test_equipe import _membre
from test_mobile import _lier, expo  # noqa: F401  (fixture)
from test_ordres import DECLARATIONS
from test_politiques import POLITIQUE, _agent, _politique
from test_sms import _verifier_numero, nimba  # noqa: F401  (fixture)

from kantama_central import urgence
from kantama_central.modeles import Ordre
from outils import b64, de64

VECTEURS = pathlib.Path(__file__).resolve().parents[2] / "spec" / "vecteurs" / "ordre-urgence-v1.json"
H = 3600
VETO = {
    "id": "core.emergency.veto",
    "label": "S'opposer à un ordre d'urgence",
    "level": "single",
    "environments": [],
    "params": [{"name": "order_id", "type": "string", "required": True, "pattern": "[A-Za-z0-9_-]{16,64}", "max_length": 64}],
}
DECLS = [*DECLARATIONS, *POLITIQUE, VETO]
RAISON = "Paiements en panne depuis 14 h : on déploie le correctif 1.4.2"


def _pol(t: int, delai: int = 0, **section) -> dict:
    p = _politique(t, gels=[("production", t + 2 * H, "Campagne Tabaski")])
    p["emergency_v"] = 1
    p["emergency"] = {"envs": ["production"], "signers": 2, "delay": delai, "duration": 900, "bypass": ["freeze"], **section}
    return p


def _preparer(http, auth) -> dict:
    o = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "payments.reconcile", "params": {"reference": "PAY-123456"}}, headers=auth
    )
    assert o.status_code == 201, o.text
    return o.json()


async def _ordre(ws) -> dict:
    for _ in range(20):
        m = json.loads(await asyncio.wait_for(ws.recv(), 10))
        if m.get("type") == "order":
            return m
    raise AssertionError("aucun ordre transmis")


def _recu(agent, octets: bytes, statut: str, raison: str | None = None, franchi=None) -> dict:
    o = json.loads(octets)
    r = {"v": 1, "order_id": o["id"], "order_sha256": hashlib.sha256(octets).hexdigest(), "agent": agent.empreinte, "status": statut, "at": int(time.time())}
    if raison:
        r["reason"] = raison
    if franchi is not None:
        r["emergency"] = {"bypassed": franchi}
    brut = json.dumps(r).encode()
    return {"type": "receipt", "receipt": b64(brut), "signature": agent.signer(b"kantama/recu/v1", brut)}


def _resultat(agent, octets: bytes) -> dict:
    o = json.loads(octets)
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": "succeeded",
            "emergency": {"bypassed": ["freeze"]},
            "started_at": int(time.time()) - 1,
            "finished_at": int(time.time()),
        }
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


def _alertes(http, auth, etat: str = "actives") -> list[dict]:
    return [a for a in http.get(f"/v1/alertes?etat={etat}", headers=auth).json()["alertes"] if a["regle"] == "urgence"]


async def _attendre(predicat, delai: float = 15.0) -> bool:
    fin = time.time() + delai
    while time.time() < fin:
        if predicat():
            return True
        await asyncio.sleep(0.1)
    return False


def test_vecteurs_lus_par_le_central():
    """Les octets des vecteurs (signés par de vraies passkeys) : défi recalculé, urgence relue comme la console l'affiche."""
    v = json.loads(VECTEURS.read_text(encoding="utf-8"))
    assert len(v["cas"]) >= 8
    for c in v["cas"]:
        octets = de64(c["octets"])
        assert b64(hashlib.sha256(b"kantama/ordre/v1\x00" + octets).digest()) == c["defi"], c["nom"]
        u = urgence.urgence_de(Ordre(octets=c["octets"]))
        if c["urgence"] is None:
            assert u is None, c["nom"]
            continue
        assert u["justification"] == c["urgence"]["reason"] and u["a"] == c["urgence"]["not_before"], c["nom"]
        assert u["carence_s"] == c["urgence"]["not_before"] - json.loads(octets)["issued_at"]
    ok = next(c for c in v["cas"] if c["nom"] == "urgence")
    assert urgence.urgence_de(Ordre(octets=ok["octets"]))["fenetre_s"] == v["fenetre_s"]
    # La section de la politique des vecteurs est celle que le central contrôle comme l'agent.
    assert urgence.controler_section(v["politique"]["emergency"], ["production", "preproduction"], {"cache.clear"}) is None
    assert urgence.controler_section({**v["politique"]["emergency"], "signers": 1}, ["production"], set())
    assert urgence.controler_section({**v["politique"]["emergency"], "bypass": ["trust"]}, ["production"], set())
    assert urgence.controler_section({**v["politique"]["emergency"], "actions": ["core.trust.add"]}, ["production"], {"core.trust.add"})
    # Ouvrir l'urgence, l'élargir : desserrer (deux appareils) ; la retirer, la restreindre : serrer.
    s = v["politique"]["emergency"]
    assert urgence.desserre(None, s) and not urgence.desserre(s, None) and not urgence.desserre(s, {**s, "signers": 3, "delay": 1200})
    assert urgence.desserre(s, {**s, "bypass": ["freeze", "deny"]}) and urgence.desserre(s, {**s, "duration": 1800})


@pytest.mark.asyncio
async def test_bris_de_glace_alerte_signatures_revue(serveur, http, nimba, expo):  # noqa: F811
    pk, auth = inscrire(http, "urg-bris")
    entreprise("urg-bris")
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _pol(t), DECLS)
    pk_awa, auth_awa, awa, _ = _membre(http, auth, {"staging": "signataire", "production": "signataire"}, "Awa", "awa@exemple.com", pk, auth)
    pk_bob, auth_bob, bob, _ = _membre(http, auth, {"production": "signataire"}, "Bob", "bob@exemple.com", pk, auth)
    # Le propriétaire reçoit les SMS ; son téléphone, les notifications (il a coupé les alertes : l'urgence passe quand même).
    _verifier_numero(http, auth, nimba)
    assert http.put("/v1/moi/alertes", json={"sms": True, "push": False}, headers=auth).status_code == 200
    _tel, auth_tel, _ = _lier(http, auth, pk)
    assert http.put("/v1/notifications/appareil", json={"jeton": "ExponentPushToken[urgence-0001]", "plateforme": "android"}, headers=auth_tel).status_code == 200
    expo.recus.clear()

    o = _preparer(http, auth)
    assert o["politique"]["etat"] == "refuse" and o["politique"]["regle"] == "gel"
    offre = o["urgence_offre"]
    assert offre["possible"] is True and offre["signataires"] == 2 and offre["franchit"] == ["gel"] and offre["carence_s"] == 0
    # Justification obligatoire, sur une ligne.
    assert http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": "vite"}, headers=auth).status_code == 422
    r = http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": RAISON}, headers=auth)
    assert r.status_code == 200, r.text
    u = r.json()
    contenu = json.loads(de64(u["octets"]))
    assert contenu["emergency"] == {"reason": RAISON, "not_before": contenu["issued_at"]} and contenu["expires_at"] == contenu["issued_at"] + 900
    assert u["urgence"]["justification"] == RAISON and u["membres_requis"] == 2 and u["defi"] != o["defi"]
    assert sorted(x["nom"] for x in u["en_attente_de"]) == ["Awa", "Ibrahima D."]  # gestionnaires seulement (pas Bob)
    # Alerte immédiate : panne, règle « urgence » ; SMS au gestionnaire (texte fixe) ; push sur son téléphone.
    (al,) = _alertes(http, auth)
    assert al["gravite"] == "panne" and RAISON in al["detail"] and al["donnees"]["ordre"] == o["id"]
    assert await _attendre(lambda: any("accès d'urgence" in x.get("message", x.get("texte", "")) for x in nimba.envois if x.get("genre") != "verification"))
    m = [x for x in expo.attendre(2) if x["data"]["genre"] == "urgence"]
    assert m and "PAY-123456" not in json.dumps(m[0]) and "kaloum-shop" not in json.dumps(m[0], ensure_ascii=False)
    # L'alerte ne s'endort pas et ne se résout pas à la main.
    assert http.post(f"/v1/alertes/{al['id']}/sommeil", json={"duree_s": 3600}, headers=auth).status_code == 409
    assert http.post(f"/v1/alertes/{al['id']}/resolution", headers=auth).status_code == 409

    # Signatures : Bob (signataire en production, pas gestionnaire) refusé ; deux appareils du propriétaire ne font qu'un membre.
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk_bob.signer(de64(u["defi"]))}, headers=auth_bob).status_code == 403
    s1 = _signer(http, auth, pk, u)
    assert s1["statut"] == "draft" and s1["membres_signes"] == 1
    s2 = _signer(http, auth_awa, pk_awa, u)
    assert s2["statut"] == "sent", s2
    m = await _ordre(ws)
    brut = de64(m["envelope"]["order"])
    assert json.loads(brut)["emergency"]["reason"] == RAISON and len(m["envelope"]["approvals"]) == 2

    # L'agent accepte (reçu signé : gel franchi), puis exécute : l'alerte le dit et reste ouverte.
    await ws.send(json.dumps(_recu(a, brut, "accepted", franchi=["freeze"])))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "accepted")
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["urgence"]["franchi"] == ["freeze"] and d["recu"]["urgence"] == {"bypassed": ["freeze"]}
    await ws.send(json.dumps(_resultat(a, brut)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    (al,) = _alertes(http, auth)
    assert al["titre"].startswith("Accès d'urgence utilisé") and al["etat"] == "ouverte"
    liste = http.get("/v1/urgences", headers=auth).json()
    assert liste["droit"] is True and [x["id"] for x in liste["a_revoir"]] == [o["id"]] and liste["a_revoir"][0]["signataires"] == ["Ibrahima D.", "Awa"]

    # Revue obligatoire après coup : par un gestionnaire, avec un commentaire ; l'alerte se ferme alors seulement.
    assert http.post(f"/v1/urgences/{o['id']}/revue", json={"commentaire": "Relu, correctif vérifié en production."}, headers=auth_bob).status_code == 403
    assert http.post(f"/v1/urgences/{o['id']}/revue", json={"commentaire": "ok"}, headers=auth).status_code == 422
    rv = http.post(f"/v1/urgences/{o['id']}/revue", json={"commentaire": "Relu avec Awa : correctif 1.4.2 vérifié, gel maintenu."}, headers=auth)
    assert rv.status_code == 200 and rv.json()["revue"]["nom"] == "Ibrahima D." and rv.json()["revue"]["signataire"] is True
    assert http.post(f"/v1/urgences/{o['id']}/revue", json={"commentaire": "Une seconde revue."}, headers=auth).status_code == 409
    assert _alertes(http, auth) == [] and _alertes(http, auth, "resolues")[0]["cause"] == "revue"
    assert http.get("/v1/urgences", headers=auth).json()["a_revoir"] == []
    types = [e["type"] for e in http.get("/v1/journal?derniers=200", headers=auth).json()]
    assert "urgence.demandee" in types and "urgence.revue" in types
    await ws.close()


@pytest.mark.asyncio
async def test_carence_retenue_puis_opposition(serveur, http):
    pk, auth = inscrire(http, "urg-carence")
    entreprise("urg-carence")
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _pol(t, delai=3), DECLS)
    pk_awa, auth_awa, _awa, _ = _membre(http, auth, {"staging": "signataire", "production": "signataire"}, "Awa", "awa@exemple.com", pk, auth)
    pk_bob, auth_bob, _bob, _ = _membre(http, auth, {"production": "signataire"}, "Bob", "bob@exemple.com", pk, auth)
    o = _preparer(http, auth)
    u = http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": RAISON}, headers=auth).json()
    assert u["urgence"]["carence_s"] == 3
    _signer(http, auth, pk, u)
    s2 = _signer(http, auth_awa, pk_awa, u)
    # Signé avant la fin de la carence : RETENU par le central (l'agent le refuserait), rien n'est transmis.
    assert s2["statut"] == "retenu", s2
    # Opposition (une passkey, Bob qui signe en production) : préparée pour le même agent, le même environnement.
    op = http.post(f"/v1/ordres/{o['id']}/opposition", headers=auth_bob)
    assert op.status_code == 201, op.text
    op = op.json()
    assert op["action"] == "core.emergency.veto" and json.loads(de64(op["octets"]))["params"] == {"order_id": o["id"]} and op["requises"] == 1
    # Révision de D265 (2026-11-17) : l'opposition n'est jamais jugée par la politique, comme chez l'agent. Avant, le
    # central la disait « refusée par le gel » et proposait d'en faire un ordre d'urgence (qui ne bloquait alors plus rien).
    vue = http.get(f"/v1/ordres/{op['id']}", headers=auth_bob).json()
    assert vue["politique"]["etat"] == "permis" and vue["urgence_offre"] is None, vue["politique"]
    assert http.post(f"/v1/ordres/{op['id']}/urgence", json={"justification": RAISON}, headers=auth_bob).json()["detail"]["code"] == "non_urgence"
    assert _signer(http, auth_bob, pk_bob, op)["statut"] == "sent"
    m = await _ordre(ws)
    assert json.loads(de64(m["envelope"]["order"]))["action"] == "core.emergency.veto"
    # La carence passée, la boucle du central transmet l'ordre d'urgence ; l'agent le refuse (opposition signée).
    m = await _ordre(ws)
    brut = de64(m["envelope"]["order"])
    assert json.loads(brut)["id"] == o["id"]
    await ws.send(json.dumps(_recu(a, brut, "refused", "ordre d'urgence refusé : opposition signée")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "refused")
    (al,) = _alertes(http, auth)
    assert al["titre"].startswith("Accès d'urgence refusé par l'agent") and "opposition" in al["detail"]
    # Une opposition ne se prépare plus après coup ; la revue reste obligatoire.
    assert http.post(f"/v1/ordres/{o['id']}/opposition", headers=auth_bob).status_code == 409
    assert http.post(f"/v1/urgences/{o['id']}/revue", json={"commentaire": "Opposition de Bob : fausse alerte, rien à faire."}, headers=auth_awa).status_code == 200
    # L'opposition ne se prépare pas par la préparation ordinaire.
    r = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "core.emergency.veto", "params": {"order_id": o["id"]}}, headers=auth
    )
    assert r.status_code == 422
    await ws.close()


@pytest.mark.asyncio
async def test_recu_tardif_rattache_a_la_revue(serveur, http):
    """D269 (révisée le 2026-11-17) : un reçu arrivé APRÈS la revue (agent coupé, file d'envoi rejouée) est rattaché à
    la revue. Un refus n'ouvre rien ; une acceptation ouvre une alerte que seul un complément de revue ferme. Avant,
    l'alerte rouverte ne se fermait plus : revue déjà faite (409), résolution à la main refusée (409)."""
    pk, auth = inscrire(http, "urg-tardif")
    entreprise("urg-tardif")
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _pol(t), DECLS)
    pk_awa, auth_awa, _awa, _ = _membre(http, auth, {"staging": "signataire", "production": "signataire"}, "Awa", "awa@exemple.com", pk, auth)
    o = _preparer(http, auth)
    u = http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": RAISON}, headers=auth).json()
    _signer(http, auth, pk, u)
    # Carence nulle : l'heure ESTIMÉE de l'agent peut avoir une seconde de retard (D207, carence_finie) ; l'ordre est
    # alors « retenu » et la boucle du central le remet aussitôt. Dans les deux cas, il arrive à l'agent.
    assert _signer(http, auth_awa, pk_awa, u)["statut"] in ("sent", "retenu")
    brut = de64((await _ordre(ws))["envelope"]["order"])
    # Aucun reçu ne revient avant l'échéance : l'ordre échoit, la revue le dit et ferme l'alerte.
    sql("UPDATE ordres SET expire_le = $1 WHERE id = $2", int(time.time()) - 1, o["id"])
    assert http.post(f"/v1/urgences/{o['id']}/revue", json={"commentaire": "Échu sans reçu : agent injoignable, rien n'a tourné."}, headers=auth).status_code == 200
    assert _alertes(http, auth) == [] and http.get("/v1/urgences", headers=auth).json()["a_revoir"] == []

    # Reçu tardif « refusé » : rattaché à la revue, aucune alerte, rien à compléter.
    await ws.send(json.dumps(_recu(a, brut, "refused", "ordre expiré")))
    assert await _attendre(lambda: (http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["urgence"]["revue"] or {}).get("recus_tardifs"))
    vue = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["urgence"]
    assert vue["a_revoir"] is False and vue["revue"]["recus_tardifs"][0]["statut"] == "refused" and _alertes(http, auth) == []

    # Reçu tardif « accepté » (l'agent l'avait exécuté avant l'échéance ; son reçu arrive après la revue) : alerte ouverte,
    # revue à compléter.
    await ws.send(json.dumps(_recu(a, brut, "accepted", franchi=["freeze"])))
    assert await _attendre(lambda: len(_alertes(http, auth)) == 1)
    (al,) = _alertes(http, auth)
    assert al["titre"].startswith("Accès d'urgence accepté après la revue") and "Complétez la revue" in al["detail"]
    assert http.post(f"/v1/alertes/{al['id']}/resolution", headers=auth).status_code == 409
    liste = http.get("/v1/urgences", headers=auth).json()
    assert [x["id"] for x in liste["a_revoir"]] == [o["id"]]
    # Le complément ferme l'alerte ; la première revue reste telle quelle.
    r = http.post(f"/v1/urgences/{o['id']}/revue", json={"commentaire": "Reçu tardif : correctif bien passé, vérifié avec Awa."}, headers=auth_awa)
    assert r.status_code == 200, r.text
    revue = r.json()["revue"]
    assert revue["commentaire"].startswith("Échu sans reçu") and revue["a_completer"] is False and revue["complements"][0]["nom"] == "Awa"
    assert _alertes(http, auth) == [] and _alertes(http, auth, "resolues")[0]["cause"] == "revue"
    assert http.get("/v1/urgences", headers=auth).json()["a_revoir"] == []
    assert http.post(f"/v1/urgences/{o['id']}/revue", json={"commentaire": "Une revue de trop, refusée."}, headers=auth).status_code == 409
    types = [e["type"] for e in http.get("/v1/journal?derniers=100", headers=auth).json()]
    assert types.count("urgence.recu_apres_revue") == 2
    await ws.close()


@pytest.mark.asyncio
async def test_formule_agent_ancien_et_politique_sans_urgence(serveur, http):
    pk, auth = inscrire(http, "urg-limites")
    entreprise("urg-limites", "equipe")
    t = int(time.time())
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", _pol(t), DECLS)
    o = _preparer(http, auth)
    assert o["urgence_offre"]["possible"] is False and o["urgence_offre"]["droit"] is False
    r = http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": RAISON}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "acces_urgence"
    # Entreprise, mais agent d'avant le lot L (pas d'emergency_v) : il refuserait l'ordre en entier.
    entreprise("urg-limites")
    ancienne = _pol(t)
    del ancienne["emergency_v"], ancienne["emergency"]
    ancienne["sha256"] = "ef" * 32
    from test_politiques import _inventaire

    await _inventaire(ws, http, auth, "kaloum-shop", ancienne, DECLS)
    o = _preparer(http, auth)
    assert o["urgence_offre"]["agent_a_jour"] is False and o["urgence_offre"]["possible"] is False
    assert http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": RAISON}, headers=auth).status_code == 409
    # Agent à jour, politique sans urgence : 422 ; urgence prévue mais pas pour cette action : 422.
    sans = {**ancienne, "emergency_v": 1, "sha256": "aa" * 32}
    await _inventaire(ws, http, auth, "kaloum-shop", sans, DECLS)
    o = _preparer(http, auth)
    assert http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": RAISON}, headers=auth).json()["detail"]["code"] == "urgence_non_prevue"
    autre = {**_pol(t, actions=["escrow.release"]), "sha256": "bb" * 32}
    await _inventaire(ws, http, auth, "kaloum-shop", autre, DECLS)
    o = _preparer(http, auth)
    assert o["urgence_offre"]["possible"] is False
    assert http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": RAISON}, headers=auth).status_code == 422
    # Une politique avec urgence se prépare (deux appareils : elle desserre) ; mal formée : 422.
    doc = {
        "version": 1,
        "timezone": "UTC",
        "windows": [],
        "rules": [],
        "emergency": {"envs": ["production"], "signers": 2, "delay": 0, "duration": 900, "bypass": ["freeze"]},
    }
    c = http.post(f"/v1/politiques/agents/{a.id}/comparer", json={"document": doc}, headers=auth).json()
    assert c["niveau"] == "double" and any("urgence" in x for x in c["desserre"]) and c["urgence_au_dela"] is False
    mauvais = {**doc, "emergency": {**doc["emergency"], "bypass": ["trust"]}}
    assert http.post(f"/v1/politiques/agents/{a.id}/politique", json={"document": mauvais}, headers=auth).status_code == 422
    assert http.post(f"/v1/politiques/agents/{a.id}/politique", json={"document": doc}, headers=auth).status_code == 201
    entreprise("urg-limites", "equipe")
    assert (
        http.post(f"/v1/politiques/agents/{a.id}/politique", json={"document": {**doc, "emergency": {**doc["emergency"], "duration": 1800}}}, headers=auth).status_code
        == 402
    )
    await ws.close()


@pytest.mark.asyncio
async def test_carence_finie_a_l_heure_de_l_agent(serveur, http):
    """Révision de D267 (2026-11-17) : l'ordre retenu part quand la carence est finie à l'heure de l'AGENT (estimée par son
    inventaire), qui la vérifie sans tolérance ; un agent en retard l'aurait refusé (« carence en cours »)."""
    from test_politiques import _inventaire

    pk, auth = inscrire(http, "urg-horloge")
    entreprise("urg-horloge")
    t = int(time.time())
    pol = _pol(t, delai=3)
    pol["clock"] = t - 120  # l'agent retarde de 2 min sur le central
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", pol, DECLS)
    pk_awa, auth_awa, _awa, _ = _membre(http, auth, {"staging": "signataire", "production": "signataire"}, "Awa", "awa@exemple.com", pk, auth)
    o = _preparer(http, auth)
    u = http.post(f"/v1/ordres/{o['id']}/urgence", json={"justification": RAISON}, headers=auth).json()
    _signer(http, auth, pk, u)
    assert _signer(http, auth_awa, pk_awa, u)["statut"] == "retenu"
    # La carence (3 s) est finie pour le central, pas pour l'agent : l'ordre reste retenu (avant : transmis, puis refusé).
    await asyncio.sleep(6)
    assert http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "retenu"
    # L'agent annonce une horloge à l'heure : la boucle du central le transmet.
    await _inventaire(ws, http, auth, "kaloum-shop", {**pol, "clock": int(time.time()), "sha256": "fe" * 32}, DECLS)
    m = await _ordre(ws)
    assert json.loads(de64(m["envelope"]["order"]))["id"] == o["id"]
    assert urgence.carence_finie(None, t, t) and not urgence.carence_finie(None, t, t - 1)
    await ws.close()


@pytest.mark.asyncio
async def test_section_figee_retiree_apres_retour_de_formule(serveur, http):
    """Révision de D271 (2026-11-17) : après un retour d'Entreprise à Équipe, une politique « complète » (règles) avec une
    section d'urgence est figée ; la retirer ou la restreindre se prépare toujours. Avant : 402, car retirer la section
    comptait comme « serrer » la politique entière."""
    pk, auth = inscrire(http, "urg-figee")
    entreprise("urg-figee")
    t = int(time.time())
    regle = {"env": "production", "action": "payments.reconcile", "deny": True}
    pol = {**_pol(t), "rules": [regle], "sha256": "ab" * 32}
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", pol, DECLS)
    entreprise("urg-figee", "equipe")
    doc = {"version": 1, "timezone": pol["timezone"], "windows": [], "rules": [regle]}
    c = http.post(f"/v1/politiques/agents/{a.id}/comparer", json={"document": doc}, headers=auth).json()
    assert c["fige"] is True and c["au_dela"] is False, c
    assert http.post(f"/v1/politiques/agents/{a.id}/politique", json={"document": doc}, headers=auth).status_code == 201
    # Restreindre la section (plus de signataires) : permis aussi ; l'élargir (fenêtre plus longue) : 402.
    sec = pol["emergency"]
    assert http.post(f"/v1/politiques/agents/{a.id}/politique", json={"document": {**doc, "emergency": {**sec, "signers": 3}}}, headers=auth).status_code == 201
    assert http.post(f"/v1/politiques/agents/{a.id}/politique", json={"document": {**doc, "emergency": {**sec, "duration": 1800}}}, headers=auth).status_code == 402
    # Serrer le reste (une règle de plus) reste au-delà de la formule : 402.
    plus = {**doc, "rules": [regle, {"env": "production", "action": "escrow.release", "deny": True}]}
    assert http.post(f"/v1/politiques/agents/{a.id}/politique", json={"document": plus}, headers=auth).status_code == 402
    await ws.close()
