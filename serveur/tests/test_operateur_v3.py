"""Back-office opérateur V3 : fiche complète d'un compte et ses gestes, espaces (résiliation, réouverture, adresse),
ordres bloqués avant l'agent, sessions, intégrations, blocages d'adresses IP, alertes, recherche dans le journal.
Chaque geste : refusé sans confirmation (428), refusé au rôle « support » (403), effet réel vérifié."""

from __future__ import annotations

import asyncio
import json
import os
import time

import asyncpg
from conftest import BASE_TEST, inscrire
from test_connexion import _agent_approuve, _ouvrir
from test_ecrans_a import _confirmer as _confirmer_client
from test_operateur import OPERATEUR, _confirmer, _ids
from test_operateur_v2 import OP_V2

from outils import Passkey, de64

OP_V3 = "operateur-v3@exemple.com"
os.environ["KANTAMA_OPERATEURS"] = json.dumps([OPERATEUR.upper(), OP_V2, OP_V3])


async def _sql(q, *a):
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    try:
        return await c.fetch(q, *a)
    finally:
        await c.close()


def _geste(http, auth, pk, chemin: str, geste: str, cible: str, corps: dict | None = None, methode: str = "post"):
    corps = {**(corps or {}), "confirmation": _confirmer(http, auth, pk, geste, cible)}
    return getattr(http, methode)(chemin, json=corps, headers=auth)


def _connecter(http, pk: Passkey, ip: str | None = None):
    h = {"X-Forwarded-For": ip} if ip else {}
    o = http.post("/v1/session/options", headers=h).json()
    return http.post("/v1/session/verifier", json={"defi_id": o["defi_id"], "credential": pk.signer(de64(o["options"]["challenge"]))}, headers=h)


def _ajouter_passkey(http, auth, libelle="Téléphone") -> Passkey:
    pk = Passkey()
    o = http.post("/v1/passkeys/options", json={"libelle": libelle}, headers=auth)
    assert o.status_code == 200, o.text
    v = http.post("/v1/passkeys/verifier", json={"defi_id": o.json()["defi_id"], "credential": pk.creer(o.json()["options"])}, headers=auth)
    assert v.status_code == 201, v.text
    return pk


def _operateur(http, nom="v3-op"):
    return inscrire(http, nom, OP_V3)


def _support(http, pk_op, op, nom):
    pk_sup, sup = inscrire(http, nom)
    email = f"{nom}@exemple.com"
    r = _geste(http, op, pk_op, "/v1/operateur/operateurs", "operateurs", email, {"email": email, "role": "support"})
    assert r.status_code in (200, 201), r.text
    return pk_sup, sup


# ── 1. Comptes ──────────────────────────────────────────────────────────────
def test_fiche_et_gestes_compte(serveur, http):
    pk_op, op = _reprendre_operateur(http)
    pk_sup, sup = _support(http, pk_op, op, "v3-support")
    pk_c, client = inscrire(http, "v3-client-a")
    uid, esp = _ids(http, client)
    pk_2 = _ajouter_passkey(http, client)

    # Connexion depuis une adresse connue (X-Forwarded-For relayé par la console) : inscrite, session située.
    v = _connecter(http, pk_c, "198.51.100.9")
    assert v.status_code == 200, v.text
    s2 = {"Authorization": f"Bearer {v.json()['jeton']}"}
    # Échec : passkey inconnue, inscrit aussi.
    assert _connecter(http, Passkey(), "198.51.100.66").status_code == 401

    f = http.get(f"/v1/operateur/utilisateurs/{uid}/fiche", headers=op)
    assert f.status_code == 200, f.text
    f = f.json()
    assert f["email"] == "v3-client-a@exemple.com" and len(f["passkeys"]) == 2 and f["codes_secours"]["restants"] == 0
    assert any(x["ip"] == "198.51.100.9" and x["succes"] and x["methode"] == "passkey" for x in f["connexions"])
    assert any(x["ip"] == "198.51.100.9" for x in f["sessions"]) and f["espaces"][0]["role"] == "proprietaire"
    brut = json.dumps(f)
    for interdit in ("cle_cose", "cle_spki", "jeton_sha256", "code_sha256", "handle"):
        assert interdit not in brut
    # Le support lit tout, n'agit sur rien.
    assert http.get(f"/v1/operateur/utilisateurs/{uid}/fiche", headers=sup).status_code == 200
    sec = http.get("/v1/operateur/securite", headers=sup).json()
    assert any(x["ip"] == "198.51.100.66" and x["raison"] == "passkey inconnue" for x in sec["echecs"])

    # Fermer UNE session : 428 sans confirmation, 403 au support, puis la session ne vaut plus.
    sid = next(x["id"] for x in f["sessions"] if x["ip"] == "198.51.100.9")
    chemin = f"/v1/operateur/utilisateurs/{uid}/sessions/{sid}/fermeture"
    assert http.post(chemin, json={}, headers=op).status_code == 428
    assert _geste(http, sup, pk_sup, chemin, "session", sid).status_code == 403
    assert _geste(http, op, pk_op, chemin, "session", sid).status_code == 200
    assert http.get("/v1/moi", headers=s2).status_code == 401
    assert http.get("/v1/moi", headers=client).status_code == 200  # l'autre session reste

    # Désactiver une passkey pour le central : la connexion est refusée ; la dernière active ne se désactive pas.
    rang_2 = f["passkeys"][1]["rang"]
    d = _geste(
        http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/passkeys/{rang_2}/desactivation", "passkey", f"{uid}:{rang_2}", {"desactivee": True, "motif": "appareil volé"}
    )
    assert d.status_code == 200, d.text
    r = _connecter(http, pk_2)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "passkey_desactivee"
    rang_1 = f["passkeys"][0]["rang"]
    d = _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/passkeys/{rang_1}/desactivation", "passkey", f"{uid}:{rang_1}", {"desactivee": True, "motif": "essai"})
    assert d.status_code == 409
    # Réactivation : elle se connecte de nouveau.
    d = _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/passkeys/{rang_2}/desactivation", "passkey", f"{uid}:{rang_2}", {"desactivee": False})
    assert d.status_code == 200 and _connecter(http, pk_2).status_code == 200

    # Codes de secours invalidés : un code non utilisé n'ouvre plus rien.
    codes = http.post("/v1/codes-secours", json={"confirmation": _confirmer_client(http, client, pk_c, "codes.regeneration", uid)}, headers=client).json()["codes"]
    assert http.post("/v1/session/secours", json={"espace": "v3-client-a", "code": codes[0]}).status_code == 200
    i = _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/codes-secours/invalidation", "secours", uid)
    assert i.status_code == 200 and i.json()["codes_invalides"] == 9 and i.json()["sessions_fermees"] == 1
    assert http.post("/v1/session/secours", json={"espace": "v3-client-a", "code": codes[1]}).status_code == 401

    # Nouvel enrôlement exigé : sessions fermées ; reconnecté, il ne peut qu'ajouter une passkey ; ensuite tout revient.
    e = _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/reenrolement", "reenrolement", uid, {"exige": True})
    assert e.status_code == 200 and e.json()["sessions_fermees"] >= 1
    assert http.get("/v1/moi", headers=client).status_code == 401
    s3 = {"Authorization": f"Bearer {_connecter(http, pk_c).json()['jeton']}"}
    r = http.get("/v1/projets", headers=s3)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "reenrolement_requis"
    assert http.get("/v1/moi", headers=s3).status_code == 200
    _ajouter_passkey(http, s3, "Nouveau PC")
    assert http.get("/v1/projets", headers=s3).status_code == 200
    client = s3

    # Changer l'e-mail : conflit refusé, puis changé (journal : ancien et nouveau).
    assert _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/email", "email", uid, {"email": OP_V3}).status_code == 409
    m = _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/email", "email", uid, {"email": "Nouvelle.Adresse-v3@exemple.com"})
    assert m.status_code == 200 and http.get("/v1/moi", headers=client).json()["email"] == "nouvelle.adresse-v3@exemple.com"

    # Export RGPD : ses données, jamais un secret.
    x = _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/export-rgpd", "rgpd", uid)
    assert x.status_code == 200 and x.json()["compte"]["email"] == "nouvelle.adresse-v3@exemple.com" and len(x.json()["passkeys"]) == 3
    brut = x.text
    for interdit in ("cle_cose", "cle_spki", "jeton_sha256", "code_sha256", "handle", "secret"):
        assert interdit not in brut

    # Notes et étiquettes : tout opérateur, support compris (confirmé, journalisé).
    n = _geste(http, sup, pk_sup, "/v1/operateur/notes", "note", uid, {"cible_type": "utilisateur", "cible_id": uid, "texte": "Appel du client le 19/11."})
    assert n.status_code == 201 and n.json()["notes"][0]["texte"] == "Appel du client le 19/11."
    t = _geste(
        http, sup, pk_sup, "/v1/operateur/etiquettes", "etiquette", uid, {"cible_type": "utilisateur", "cible_id": uid, "etiquettes": ["VIP", "à rappeler"]}, "put"
    )
    assert t.status_code == 422  # « à » hors alphabet
    t = _geste(http, sup, pk_sup, "/v1/operateur/etiquettes", "etiquette", uid, {"cible_type": "utilisateur", "cible_id": uid, "etiquettes": ["VIP", "rappeler"]}, "put")
    assert t.status_code == 200 and t.json()["etiquettes"] == ["rappeler", "vip"]
    assert http.get(f"/v1/operateur/utilisateurs/{uid}/fiche", headers=op).json()["etiquettes"] == ["rappeler", "vip"]

    # Retirer le dernier propriétaire d'un espace actif : jamais ; anonymiser non plus.
    assert _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/retrait", "retrait", uid).status_code == 409
    j = http.get("/v1/operateur/journal/recherche", params={"utilisateur": uid, "type": "operateur."}, headers=op).json()["evenements"]
    assert {"operateur.email_change", "operateur.passkey_desactivee", "operateur.reenrolement_exige"} <= {x["type"] for x in j}
    assert esp


def test_retrait_et_anonymisation(serveur, http):
    pk_op, op = _reprendre_operateur(http)
    pk_c, client = inscrire(http, "v3-client-b")
    uid, esp = _ids(http, client)
    # Espace résilié : son propriétaire n'est plus le dernier d'un espace ACTIF.
    r = _geste(http, op, pk_op, f"/v1/operateur/espaces/{esp}/resiliation", "resilier", esp, {"adresse": "v3-client-b", "motif": "fraude"})
    assert r.status_code == 200, r.text
    a = _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/anonymisation", "anonymiser", uid, {"email_saisi": "pas-la-bonne@exemple.com"})
    assert a.status_code == 422
    a = _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/anonymisation", "anonymiser", uid, {"email_saisi": "V3-client-b@exemple.com"})
    assert a.status_code == 200 and a.json()["nom"] == "Compte anonymisé"
    f = http.get(f"/v1/operateur/utilisateurs/{uid}/fiche", headers=op).json()
    assert f["email"].startswith("anonyme+") and f["etat"] == "retire" and all(p["desactivee_le"] for p in f["passkeys"]) and f["connexions"] == []
    assert http.get("/v1/moi", headers=client).status_code == 401 and _connecter(http, pk_c).status_code in (401, 403)
    assert _geste(http, op, pk_op, f"/v1/operateur/utilisateurs/{uid}/anonymisation", "anonymiser", uid, {"email_saisi": f["email"]}).status_code == 409


def _reprendre_operateur(http):
    """L'opérateur V3 existe déjà (premier test) : nouvelle session par sa passkey."""
    if "pk" not in _OP:
        _OP["pk"], _OP["auth"] = _operateur(http, "v3-op")
    else:
        v = _connecter(http, _OP["pk"])
        _OP["auth"] = {"Authorization": f"Bearer {v.json()['jeton']}"}
    return _OP["pk"], _OP["auth"]


_OP: dict = {}


# ── 2 et 3. Espaces et ordres ───────────────────────────────────────────────
async def test_espaces_et_ordres_bloques(serveur, http):
    pk_op, op = _reprendre_operateur(http)
    pk_c, auth, a = _agent_approuve(http, "v3-ordres")
    _, esp = _ids(http, auth)
    agent = a.id

    # Adresse : invalide, prise, puis changée — la connexion par code de secours passe par la nouvelle.
    assert _geste(http, op, pk_op, f"/v1/operateur/espaces/{esp}/adresse", "adresse", esp, {"adresse": "X"}).status_code == 422
    assert _geste(http, op, pk_op, f"/v1/operateur/espaces/{esp}/adresse", "adresse", esp, {"adresse": "v3-client-a"}).status_code == 409
    uid = http.get("/v1/moi", headers=auth).json()["id"]
    codes = http.post("/v1/codes-secours", json={"confirmation": _confirmer_client(http, auth, pk_c, "codes.regeneration", uid)}, headers=auth).json()["codes"]
    assert _geste(http, op, pk_op, f"/v1/operateur/espaces/{esp}/adresse", "adresse", esp, {"adresse": "v3-ordres-bis"}).status_code == 200
    assert http.post("/v1/session/secours", json={"espace": "v3-ordres", "code": codes[0]}).status_code == 401
    assert http.post("/v1/session/secours", json={"espace": "v3-ordres-bis", "code": codes[0]}).status_code == 200

    # Deux ordres « waiting » insérés pour l'agent hors ligne : l'un bloqué par l'exploitant, l'autre témoin.
    t = int(time.time())
    for oid in ("ord_v3_bloque", "ord_v3_temoin"):
        await _sql(
            "insert into ordres (id, espace_id, agent_id, octets_sha256, enveloppe, action, projet, env, expire_le, statut, cree_le, approbations, octets)"
            " values ($1, $2, $3, $4, $5::jsonb, 'core.service.restart', 'boutique', 'production', $6, 'waiting', $7, '[]'::jsonb, 'eA')",
            oid, esp, agent, "0" * 64, json.dumps({"order": "eA", "approvals": []}), t + 3600, t,
        )  # fmt: skip
    liste = http.get("/v1/operateur/ordres", params={"espace": "v3-ordres-bis"}, headers=op).json()["ordres"]
    assert {o["id"] for o in liste} >= {"ord_v3_bloque", "ord_v3_temoin"} and "enveloppe" not in json.dumps(liste) and "octets" not in json.dumps(liste)
    assert http.post("/v1/operateur/ordres/ord_v3_bloque/blocage", json={"motif": "suspect"}, headers=op).status_code == 428
    b = _geste(http, op, pk_op, "/v1/operateur/ordres/ord_v3_bloque/blocage", "ordre", "ord_v3_bloque", {"motif": "ordre suspect signalé"})
    assert b.status_code == 200 and b.json()["statut"] == "abandoned"
    # L'agent se connecte : le témoin part, l'ordre bloqué jamais.
    ws = await _ouvrir(serveur, a)
    try:

        async def statut(oid):
            return (await _sql("select statut from ordres where id = $1", oid))[0]["statut"]

        for _ in range(100):
            if await statut("ord_v3_temoin") == "sent":
                break
            await asyncio.sleep(0.05)
        assert await statut("ord_v3_temoin") == "sent"
        assert await statut("ord_v3_bloque") == "abandoned"
        assert (await _sql("select transmis_le from ordres where id = 'ord_v3_bloque'"))[0]["transmis_le"] is None
    finally:
        await ws.close()
    assert _geste(http, op, pk_op, "/v1/operateur/ordres/ord_v3_temoin/blocage", "ordre", "ord_v3_temoin", {"motif": "trop tard"}).status_code == 409

    # Compléments de la fiche : ordres (métadonnées), canaux sans cible, journal.
    cpl = http.get(f"/v1/operateur/espaces/{esp}/complements", headers=op).json()
    assert {"ordres", "alertes", "canaux", "domaine", "sso", "scim", "journal", "notes", "etiquettes"} <= set(cpl)

    # Résiliation par l'exploitant : lecture seule ; puis réouverture.
    assert _geste(http, op, pk_op, f"/v1/operateur/espaces/{esp}/resiliation", "resilier", esp, {"adresse": "mauvaise", "motif": "essai"}).status_code == 422
    r = _geste(http, op, pk_op, f"/v1/operateur/espaces/{esp}/resiliation", "resilier", esp, {"adresse": "v3-ordres-bis", "motif": "impayé grave"})
    assert r.status_code == 200 and r.json()["etat"] == "resilie"
    r = http.post("/v1/agents/codes", headers=auth)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "espace_resilie"  # lecture seule
    o = _geste(http, op, pk_op, f"/v1/operateur/espaces/{esp}/reouverture", "rouvrir", esp)
    assert o.status_code == 200 and o.json()["etat"] == "actif"
    r = http.post("/v1/agents/codes", headers=auth)
    assert r.status_code == 201 or r.json()["detail"].get("code") != "espace_resilie"


# ── 4. Sessions ─────────────────────────────────────────────────────────────
def test_sessions_plateforme(serveur, http):
    pk_op, op = _reprendre_operateur(http)
    _, c1 = inscrire(http, "v3-sessions")
    _, esp = _ids(http, c1)
    lst = http.get("/v1/operateur/sessions", params={"espace": "v3-sessions"}, headers=op).json()["sessions"]
    assert len(lst) == 1 and lst[0]["compte"]["email"] == "v3-sessions@exemple.com"
    mienne = next(x for x in http.get("/v1/operateur/sessions", headers=op).json()["sessions"] if x["courante"])
    assert _geste(http, op, pk_op, f"/v1/operateur/sessions/{mienne['id']}/fermeture", "session", mienne["id"]).status_code == 409
    m = _geste(http, op, pk_op, "/v1/operateur/sessions/fermeture-masse", "sessions_masse", esp, {"espace_id": esp})
    assert m.status_code == 200 and m.json()["sessions_fermees"] == 1
    assert http.get("/v1/moi", headers=c1).status_code == 401 and http.get("/v1/operateur/moi", headers=op).status_code == 200


# ── 5 à 8. Intégrations, sécurité, alertes, journal ────────────────────────
async def test_integrations_securite_journal(serveur, http):
    pk_op, op = _reprendre_operateur(http)
    _, auth = inscrire(http, "v3-integrations")
    uid, esp = _ids(http, auth)
    t = int(time.time())
    await _sql(
        "insert into jetons_mcp (id, espace_id, utilisateur_id, nom, portee, jeton_sha256, debut, cree_le, expire_le, appels) values ('mcp_v3', $1, $2, 'Claude', 'lecture', $3, 'kmcp_ab', $4, $5, 0)",  # noqa: E501
        esp, uid, os.urandom(32), t, t + 86400,
    )  # fmt: skip
    await _sql(
        "insert into canaux (id, espace_id, type, libelle, cible, cible_masquee, projets, gravite_min, resolues, actif, cree_le, cree_par, dernier_ok, derniere_erreur)"
        " values ('cnl_v3', $1, 'telegram', 'Astreinte', $2, 'bot …abcd', '[]'::jsonb, 'alerte', true, true, $3, $4, false, 'réponse 400 : Bad Request: chat not found')",
        esp, b"chiffre", t, uid,
    )  # fmt: skip
    await _sql("insert into webhooks (espace_id, url, secret, cree_le, cree_par) values ($1, 'https://exemple.com/w', 'whsec_secret_v3', $2, $3)", esp, t, uid)
    i = http.get("/v1/operateur/integrations", headers=op).json()
    canal = next(k for k in i["canaux"] if k["id"] == "cnl_v3")
    assert canal["en_erreur"] and "chat not found" in canal["derniere_erreur"] and "bot …abcd" not in json.dumps(i) and "whsec_secret_v3" not in json.dumps(i)
    assert "exemple.com/w" not in json.dumps(i)  # cibles jamais montrées
    assert _geste(http, op, pk_op, "/v1/operateur/jetons-mcp/mcp_v3/revocation", "jeton", "mcp_v3").status_code == 200
    assert (await _sql("select revoque_le from jetons_mcp where id = 'mcp_v3'"))[0]["revoque_le"] is not None
    assert _geste(http, op, pk_op, "/v1/operateur/canaux/cnl_v3/desactivation", "integration", esp).status_code == 200
    assert (await _sql("select actif from canaux where id = 'cnl_v3'"))[0]["actif"] is False
    assert _geste(http, op, pk_op, f"/v1/operateur/webhooks/{esp}/desactivation", "integration", esp).status_code == 200
    e = http.post("/v1/webhook/essai", headers=auth)  # rien ne part : désactivé par l'exploitant
    assert e.status_code == 200 and e.json()["ok"] is False and e.json()["erreur"] == "webhook désactivé par le support de Kantama"
    assert http.get("/v1/webhook", headers=auth).json()["webhook"]["desactive_le"] is not None

    # Blocage d'adresse : la connexion depuis la plage est refusée, ailleurs non ; sa propre adresse ne se bloque pas.
    assert _geste(http, op, pk_op, "/v1/operateur/blocages", "blocage", "127.0.0.1/16", {"plage": "127.0.0.1/16", "motif": "essai"}).status_code == 409
    b = _geste(http, op, pk_op, "/v1/operateur/blocages", "blocage", "203.0.113.0/24", {"plage": "203.0.113.0/24", "motif": "attaque par force brute"})
    assert b.status_code == 201, b.text
    r = http.post("/v1/session/options", headers={"X-Forwarded-For": "203.0.113.50"})
    assert r.status_code == 403 and r.json()["detail"]["code"] == "ip_bloquee"
    assert http.post("/v1/session/options", headers={"X-Forwarded-For": "198.51.100.1"}).status_code == 200
    assert http.get("/v1/moi", headers={**auth, "X-Forwarded-For": "203.0.113.50"}).status_code == 200  # routes non sensibles : rien
    sec = http.get("/v1/operateur/securite", headers=op).json()
    bl = next(x for x in sec["blocages"] if x["id"] == b.json()["id"])
    assert bl["actif"] and bl["refus"] >= 1
    assert _geste(http, op, pk_op, f"/v1/operateur/blocages/{bl['id']}/retrait", "blocage", bl["id"]).status_code == 200
    assert http.post("/v1/session/options", headers={"X-Forwarded-For": "203.0.113.50"}).status_code == 200

    # Alertes de la plateforme et journal : recherche filtrée, export CSV.
    assert "alertes" in http.get("/v1/operateur/alertes", params={"etat": "toutes"}, headers=op).json()
    j = http.get("/v1/operateur/journal/recherche", params={"type": "operateur.ip", "texte": "force brute"}, headers=op).json()["evenements"]
    assert [x["type"] for x in j] == ["operateur.ip_bloquee"]
    csv = http.get("/v1/operateur/journal/export.csv", params={"espace": "v3-integrations"}, headers=op)
    assert csv.status_code == 200 and csv.headers["content-type"].startswith("text/csv") and "operateur.canal_desactive" in csv.text
    assert http.get("/v1/operateur/journal/export.csv", headers=auth).status_code == 404  # pas opérateur
