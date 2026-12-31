"""Écrans A de la planche v8 : vue d'ensemble, retours, confirmations fortes, vérifications d'enrôlement,
retrait d'une passkey (deux appareils, jamais la dernière), codes de secours, battements."""

from conftest import inscrire

from outils import AgentFactice, Passkey, de64


def _ajouter(http, auth, libelle: str) -> Passkey:
    pk = Passkey()
    o = http.post("/v1/passkeys/options", json={"libelle": libelle}, headers=auth).json()
    assert http.post("/v1/passkeys/verifier", json={"defi_id": o["defi_id"], "credential": pk.creer(o["options"])}, headers=auth).status_code == 201
    return pk


def _confirmer(http, auth, pk: Passkey, but: str, cible: str) -> dict:
    o = http.post("/v1/confirmations/options", json={"but": but, "cible": cible}, headers=auth)
    assert o.status_code == 200, o.text
    return {"defi_id": o.json()["defi_id"], "credential": pk.signer(de64(o.json()["options"]["challenge"]))}


def _id(pk: Passkey) -> str:
    from outils import b64

    return b64(pk.id)


def test_vue_ensemble_et_retours(http):
    _, auth = inscrire(http, "vue-a")
    v = http.get("/v1/vue-ensemble", headers=auth).json()
    assert v["projets"] == [] and v["ordres_signes_24h"] == 0 and v["sauvegardes"] == {"declarees": 0, "testees": 0}
    assert http.post("/v1/retours", json={"texte": "   "}, headers=auth).status_code == 422
    assert http.post("/v1/retours", json={"texte": "La palette est pratique."}, headers=auth).status_code == 201
    j = http.get("/v1/journal?derniers=5", headers=auth).json()
    assert j[-1]["type"] == "retour.envoye" and j[-1]["data"]["texte"] == "La palette est pratique."
    import httpx

    with httpx.Client(base_url=http.base_url) as anonyme:  # sans cookie de session
        assert anonyme.get("/v1/vue-ensemble").status_code == 401


def test_verifications_d_enrolement_et_approbation_par_passkey(http):
    pk, auth = inscrire(http, "enrol-a")
    a = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    corps = a.enrolement(code)
    corps["checks"] = {
        "at": 0,  # horloge très en retard : l'écart doit se voir
        "binary_sha256": "ab" * 32,
        "docker": {"version": "27.3.1"},
        "manifest": {"project": "kaloum-shop", "actions": 4, "environments": ["production", "preproduction"]},
        "containers": [{"name": "api_core", "image": "api-core:06d7f6b", "state": "running"}] * 60,
        "inattendu": "ignoré",
    }
    a.id = http.post("/v1/agents/enrolement", json=corps).json()["agent_id"]
    v = http.get("/v1/agents", headers=auth).json()[0]["verifications"]
    assert v["docker"] == {"version": "27.3.1"} and v["binaire_sha256"] == "ab" * 32 and v["ecart_horloge_s"] > 1_000_000
    assert v["manifeste"]["actions"] == 4 and len(v["conteneurs"]) == 50 and "inattendu" not in v
    # Une confirmation liée à un AUTRE agent est refusée ; puis la bonne passe.
    mauvaise = _confirmer(http, auth, pk, "agent.approbation", "agt_autre")
    r = http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte, "confirmation": mauvaise}, headers=auth)
    assert r.status_code == 403
    bonne = _confirmer(http, auth, pk, "agent.approbation", a.id)
    r = http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte, "confirmation": bonne}, headers=auth)
    assert r.status_code == 200 and r.json()["statut"] == "approved"
    # Le défi ne sert qu'une fois.
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte, "confirmation": bonne}, headers=auth).status_code in (400, 409)


def test_retrait_d_une_passkey(http):
    pc, auth = inscrire(http, "retrait-a")
    # Jamais la dernière.
    seule = http.get(f"/v1/passkeys/{_id(pc)}/retrait", headers=auth).json()
    assert seule["possible"] is False
    assert http.post(f"/v1/passkeys/{_id(pc)}/retrait", json={"confirmation": _confirmer(http, auth, pc, "passkey.retrait", _id(pc))}, headers=auth).status_code == 409

    tel = _ajouter(http, auth, "iPhone 15 · Face ID")
    mac = _ajouter(http, auth, "MacBook Pro · Touch ID")
    cible = _id(tel)
    etat = http.get(f"/v1/passkeys/{cible}/retrait", headers=auth).json()
    assert etat["requises"] == 2 and {x["libelle"] for x in etat["restantes"]} == {"PC HP", "MacBook Pro · Touch ID"}
    # La passkey retirée ne signe pas son propre retrait.
    r = http.post(f"/v1/passkeys/{cible}/retrait", json={"confirmation": _confirmer(http, auth, tel, "passkey.retrait", cible)}, headers=auth)
    assert r.status_code == 403
    # Première signature (PC) : en attente, visible depuis l'autre appareil.
    r = http.post(f"/v1/passkeys/{cible}/retrait", json={"confirmation": _confirmer(http, auth, pc, "passkey.retrait", cible)}, headers=auth)
    assert r.status_code == 200 and r.json()["retiree"] is False and r.json()["demande"]["signees"] == 1
    liste = {p["libelle"]: p for p in http.get("/v1/passkeys", headers=auth).json()}
    assert liste["iPhone 15 · Face ID"]["retrait"]["signees"] == 1 and liste["PC HP"]["retrait"] is None
    # Le même appareil ne compte qu'une fois.
    r = http.post(f"/v1/passkeys/{cible}/retrait", json={"confirmation": _confirmer(http, auth, pc, "passkey.retrait", cible)}, headers=auth)
    assert r.status_code == 409
    # Seconde signature (Mac) : retirée ; aucun agent dans cet espace, donc aucun ordre à préparer.
    r = http.post(f"/v1/passkeys/{cible}/retrait", json={"confirmation": _confirmer(http, auth, mac, "passkey.retrait", cible)}, headers=auth)
    assert r.status_code == 200 and r.json()["retiree"] is True and r.json()["ordres"] == []
    # Ordre de création strict, même pour deux passkeys créées dans la même seconde (rang des passkeys, 2026-11-17).
    assert [p["libelle"] for p in http.get("/v1/passkeys", headers=auth).json()] == ["PC HP", "MacBook Pro · Touch ID"]
    types = [e["type"] for e in http.get("/v1/journal?derniers=10", headers=auth).json()]
    assert types.count("passkey.retrait_signe") == 2 and "passkey.retiree" in types
    # Une passkey d'un autre espace ne peut pas confirmer ici.
    autre, auth2 = inscrire(http, "retrait-b")
    o = http.post("/v1/confirmations/options", json={"but": "passkey.retrait", "cible": _id(mac)}, headers=auth2).json()
    conf = {"defi_id": o["defi_id"], "credential": autre.signer(de64(o["options"]["challenge"]))}
    r = http.post(f"/v1/passkeys/{_id(mac)}/retrait", json={"confirmation": conf}, headers=auth)
    assert r.status_code == 403


def test_codes_de_secours(http):
    pc, auth = inscrire(http, "secours-a")
    assert http.get("/v1/codes-secours", headers=auth).json()["total"] == 0
    r = http.post("/v1/codes-secours", json={"confirmation": _confirmer(http, auth, pc, "codes.regeneration", "")}, headers=auth)
    assert r.status_code == 403  # cible = l'utilisateur, pas une chaîne vide
    moi = http.get("/v1/moi", headers=auth).json()["id"]
    r = http.post("/v1/codes-secours", json={"confirmation": _confirmer(http, auth, pc, "codes.regeneration", moi)}, headers=auth)
    assert r.status_code == 201
    codes = r.json()["codes"]
    assert len(codes) == 10 and len(set(codes)) == 10
    # Un code ouvre UNE session, dans SON espace seulement.
    assert http.post("/v1/session/secours", json={"espace": "autre-espace", "code": codes[0]}).status_code == 401
    s = http.post("/v1/session/secours", json={"espace": "secours-a", "code": codes[0].upper().replace("-", " ")})
    assert s.status_code == 200
    session = {"Authorization": f"Bearer {s.json()['jeton']}"}
    assert http.get("/v1/moi", headers=session).status_code == 200
    assert http.post("/v1/session/secours", json={"espace": "secours-a", "code": codes[0]}).status_code == 401
    etat = http.get("/v1/codes-secours", headers=auth).json()
    assert etat["restants"] == 9 and etat["utilises"][0]["rang"] == 1
    # La session de secours peut ajouter un appareil, pas confirmer un geste de confiance (aucune passkey).
    _ajouter(http, session, "Nouveau PC")


def test_battements_par_agent(http):
    _, auth = inscrire(http, "battements-a")
    r = http.get("/v1/agents-battements", headers=auth).json()
    assert r["attendu_ms"] == 15000 and r["agents"] == {}
