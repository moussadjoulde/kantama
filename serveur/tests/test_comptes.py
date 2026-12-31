"""Comptes et passkeys : inscription, connexion, défis à usage unique, origine épinglée."""

from conftest import inscrire

from outils import Passkey, de64


def test_inscription_puis_connexion(http):
    pk, auth = inscrire(http, "ibrahima")
    moi = http.get("/v1/moi", headers=auth)
    assert moi.status_code == 200 and moi.json()["espace"]["slug"] == "ibrahima"
    assert http.get("/v1/moi").status_code == 200  # le cookie HttpOnly suffit aussi
    http.cookies.clear()
    assert http.get("/v1/moi").status_code == 401

    o = http.post("/v1/session/options").json()
    v = http.post("/v1/session/verifier", json={"defi_id": o["defi_id"], "credential": pk.signer(__import__("outils").de64(o["options"]["challenge"]))})
    assert v.status_code == 200, v.text
    assert http.get("/v1/moi", headers={"Authorization": f"Bearer {v.json()['jeton']}"}).status_code == 200


def test_defi_a_usage_unique(http):
    pk, _ = inscrire(http, "unique")
    from outils import de64

    o = http.post("/v1/session/options").json()
    cred = pk.signer(de64(o["options"]["challenge"]))
    assert http.post("/v1/session/verifier", json={"defi_id": o["defi_id"], "credential": cred}).status_code == 200
    assert http.post("/v1/session/verifier", json={"defi_id": o["defi_id"], "credential": cred}).status_code == 400


def test_defi_brule_meme_apres_un_echec(http):
    """Une vérification ratée consomme quand même le défi : pas de seconde chance avec le même."""
    pk, _ = inscrire(http, "echec-brule")
    from outils import de64

    o = http.post("/v1/session/options").json()
    assert http.post("/v1/session/verifier", json={"defi_id": o["defi_id"], "credential": Passkey().signer(de64(o["options"]["challenge"]))}).status_code == 401
    bon = pk.signer(de64(o["options"]["challenge"]))
    assert http.post("/v1/session/verifier", json={"defi_id": o["defi_id"], "credential": bon}).status_code == 400


def test_origine_etrangere_refusee(http):
    o = http.post("/v1/comptes/inscription/options", json={"espace": "piege", "nom": "X", "email": "piege@exemple.com"}).json()
    faux = Passkey(origine="https://kantama-phishing.example")
    r = http.post("/v1/comptes/inscription/verifier", json={"defi_id": o["defi_id"], "credential": faux.creer(o["options"])})
    assert r.status_code == 400


def test_passkey_inconnue_refusee(http):
    from outils import de64

    inscrire(http, "inconnue")
    o = http.post("/v1/session/options").json()
    r = http.post("/v1/session/verifier", json={"defi_id": o["defi_id"], "credential": Passkey().signer(de64(o["options"]["challenge"]))})
    assert r.status_code == 401


def test_espace_et_email_uniques(http):
    inscrire(http, "doublon", "doublon@exemple.com")
    assert http.post("/v1/comptes/inscription/options", json={"espace": "doublon", "nom": "X", "email": "autre@exemple.com"}).status_code == 409
    assert http.post("/v1/comptes/inscription/options", json={"espace": "autre-espace", "nom": "X", "email": "doublon@exemple.com"}).status_code == 409
    assert http.post("/v1/comptes/inscription/options", json={"espace": "A!", "nom": "X", "email": "x@exemple.com"}).status_code == 422


def test_ajout_d_une_seconde_passkey(http):
    _, auth = inscrire(http, "deux-appareils")
    second = Passkey()
    o = http.post("/v1/passkeys/options", json={"libelle": "iPhone"}, headers=auth).json()
    assert len(o["options"]["excludeCredentials"]) == 1
    assert http.post("/v1/passkeys/verifier", json={"defi_id": o["defi_id"], "credential": second.creer(o["options"])}, headers=auth).status_code == 201
    assert [p["libelle"] for p in http.get("/v1/passkeys", headers=auth).json()] == ["PC HP", "iPhone"]


def test_passkeys_dans_l_ordre_de_creation_meme_seconde(http):
    """Révision du 2026-11-17 : `cree_le` est à la seconde ; deux passkeys créées dans la même seconde sortaient dans
    l'ordre physique de la table, qui change (mise à jour, VACUUM FULL, restauration). Le rang de création, attribué par
    la base, les ordonne : ici les deux dates sont rendues égales et la ligne du PC change de place ; il reste le premier."""
    from test_cycle import sql

    pc, auth = inscrire(http, "meme-seconde")
    second = Passkey()
    o = http.post("/v1/passkeys/options", json={"libelle": "iPhone"}, headers=auth).json()
    assert http.post("/v1/passkeys/verifier", json={"defi_id": o["defi_id"], "credential": second.creer(o["options"])}, headers=auth).status_code == 201
    uid = http.get("/v1/moi", headers=auth).json()["id"]
    sql("UPDATE passkeys SET cree_le = 1800000000 WHERE utilisateur_id = $1", uid)
    # Le PC change de place dans la table (comme après une mise à jour non « HOT », un VACUUM FULL ou une restauration).
    pk_pc = sql("SELECT id FROM passkeys WHERE utilisateur_id = $1 AND libelle = 'PC HP'", uid)[0]["id"]
    sql("UPDATE passkeys SET id = id || '~' WHERE id = $1", pk_pc)
    sql("UPDATE passkeys SET id = $1 WHERE id = $2", pk_pc, pk_pc + "~")
    o = http.post("/v1/session/options")
    assert http.post("/v1/session/verifier", json={"defi_id": o.json()["defi_id"], "credential": pc.signer(de64(o.json()["options"]["challenge"]))}).status_code == 200
    rangs = sql("SELECT libelle, rang FROM passkeys WHERE utilisateur_id = $1 ORDER BY rang", uid)
    assert [r["libelle"] for r in rangs] == ["PC HP", "iPhone"] and rangs[0]["rang"] < rangs[1]["rang"]
    for _ in range(3):
        assert [p["libelle"] for p in http.get("/v1/passkeys", headers=auth).json()] == ["PC HP", "iPhone"]


def test_ecriture_validee_avant_la_reponse(http):
    """Régression : la session était validée APRÈS l'envoi de la réponse ; un client rapide
    enchaînait avant le commit (« Défi inconnu »). On enchaîne sans délai, plusieurs fois."""
    for i in range(25):
        inscrire(http, f"enchaine-{i}")
