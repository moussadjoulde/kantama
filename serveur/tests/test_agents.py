"""Enrôlement : code à usage unique, preuve de possession, approbation par empreinte, liste initiale."""

from conftest import inscrire

from outils import AgentFactice


def _code(http, auth):
    r = http.post("/v1/agents/codes", headers=auth)
    assert r.status_code == 201
    code = r.json()["code"]
    assert len(code) == 11 and code[3] == code[7] == "-" and not set(code) & set("01OI")
    return code


def test_enrolement_complet(http):
    pk, auth = inscrire(http, "enrole")
    agent = AgentFactice()
    r = http.post("/v1/agents/enrolement", json=agent.enrolement(_code(http, auth)))
    assert r.status_code == 201, r.text
    agent.id = r.json()["agent_id"]
    assert http.get(f"/v1/agents/enrolement/{agent.id}", headers=agent.entetes_etat()).json() == {"status": "pending"}

    vue = http.get("/v1/agents", headers=auth).json()[0]
    assert vue["empreinte"] == agent.empreinte and vue["statut"] == "pending"
    assert vue["empreinte_groupee"] == " ".join(agent.empreinte[i : i + 4] for i in range(0, 16, 4))

    faux = "0000" + agent.empreinte[4:]
    assert http.post(f"/v1/agents/{agent.id}/approbation", json={"fingerprint": faux}, headers=auth).status_code == 409
    ok = http.post(f"/v1/agents/{agent.id}/approbation", json={"fingerprint": vue["empreinte_groupee"]}, headers=auth)
    assert ok.status_code == 200 and ok.json()["statut"] == "approved"

    etat = http.get(f"/v1/agents/enrolement/{agent.id}", headers=agent.entetes_etat()).json()
    assert etat["status"] == "approved" and etat["policy"]["rp_id"] == "localhost"
    cles = etat["trust"]["keys"]
    assert len(cles) == 1 and cles[0]["public_key"] == pk.spki() and cles[0]["alg"] == -7 and cles[0]["label"] == "PC HP"
    # La liste initiale n'est remise qu'une fois : ensuite, seulement core.trust.add / remove signés.
    assert "trust" not in http.get(f"/v1/agents/enrolement/{agent.id}", headers=agent.entetes_etat()).json()


def test_code_a_usage_unique_et_preuve_obligatoire(http):
    _, auth = inscrire(http, "codes")
    code = _code(http, auth)
    mauvais = AgentFactice()
    assert http.post("/v1/agents/enrolement", json=mauvais.enrolement(code, preuve_code="AAA-AAA-AAA")).status_code == 403
    a = AgentFactice()
    assert http.post("/v1/agents/enrolement", json=a.enrolement(code)).status_code == 201
    assert http.post("/v1/agents/enrolement", json=AgentFactice().enrolement(code)).status_code == 403


def test_empreinte_doit_correspondre_a_la_cle(http):
    _, auth = inscrire(http, "empreinte")
    a = AgentFactice()
    corps = a.enrolement(_code(http, auth))
    corps["fingerprint"] = "ffffffffffffffff"
    assert http.post("/v1/agents/enrolement", json=corps).status_code == 422


def test_code_brule_apres_cinq_tentatives(http):
    _, auth = inscrire(http, "tentatives")
    code = _code(http, auth)
    for _ in range(5):
        http.post("/v1/agents/enrolement", json=AgentFactice().enrolement(code, preuve_code="ZZZ-ZZZ-ZZZ"))
    assert http.post("/v1/agents/enrolement", json=AgentFactice().enrolement(code)).status_code == 403


def test_etat_exige_une_preuve_fraiche(http):
    _, auth = inscrire(http, "fraicheur")
    a = AgentFactice()
    a.id = http.post("/v1/agents/enrolement", json=a.enrolement(_code(http, auth))).json()["agent_id"]
    assert http.get(f"/v1/agents/enrolement/{a.id}", headers=a.entetes_etat(decalage=-300)).status_code == 401
    usurpateur = AgentFactice()
    usurpateur.id = a.id
    assert http.get(f"/v1/agents/enrolement/{a.id}", headers=usurpateur.entetes_etat()).status_code == 401


def test_refus_et_cloisonnement_des_espaces(http):
    _, auth = inscrire(http, "proprietaire")
    _, autre = inscrire(http, "voisin")
    a = AgentFactice()
    a.id = http.post("/v1/agents/enrolement", json=a.enrolement(_code(http, auth))).json()["agent_id"]
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte}, headers=autre).status_code == 404
    assert http.post(f"/v1/agents/{a.id}/refus", headers=auth).json()["statut"] == "refused"
    assert http.get(f"/v1/agents/enrolement/{a.id}", headers=a.entetes_etat()).json() == {"status": "refused"}
