"""Authentification unique, OIDC (lot F, docs/protocole-central-agent.md §44).

Vrai central, vraie base, VRAIS échanges HTTP avec un FAUX fournisseur OIDC local (conftest.FAUX_OIDC : jamais un
vrai fournisseur), clés RS256 et ES256 générées à la volée. Le SSO fait entrer ; il ne signe rien : une session SSO
ne signe ni ne confirme, une passkey créée depuis elle reste en attente (ni signature, ni confirmation, ni remise à
un agent) jusqu'à son approbation."""

import html
import json
import logging
import secrets
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from conftest import FAUX_OIDC, inscrire
from test_cycle import sql
from test_domaine import H, _activer, _connexion, entreprise
from test_equipe import _agent, _confirmer, _membre, _preparer, _second_appareil, _signer

from outils import AgentFactice, Passkey, b64, de64

RETOUR = "http://localhost:3000/v1/sso/retour"  # redirect_uri de la console principale des essais


def _client(secret: str | None = None, uris: list[str] | None = None) -> tuple[str, str | None]:
    cid = f"kantama-{secrets.token_hex(4)}"
    FAUX_OIDC.client(cid, secret, uris or [RETOUR])
    return cid, secret


def _email(nom: str, domaine: str = "acme-sso.com") -> str:
    return f"{nom}.{secrets.token_hex(3)}@{domaine}"


def _configurer(http, auth, pk, cid: str, secret: str | None, **options) -> httpx.Response:
    corps = {
        "nom": "Acme ID",
        "emetteur": FAUX_OIDC.emetteur,
        "client_id": cid,
        "domaines": options.pop("domaines", ["acme-sso.com"]),
        "provisionnement": options.pop("provisionnement", False),
        "obligatoire": options.pop("obligatoire", False),
        "actif": options.pop("actif", False),
        "session_duree_s": options.pop("session_duree_s", 8 * 3600),
        **({"client_secret": secret} if secret is not None else {}),
        **options,
    }
    espace_id = http.get("/v1/moi", headers=auth).json()["espace"]["id"]
    corps["confirmation"] = _confirmer(http, auth, pk, "sso.configuration", espace_id)
    return http.put("/v1/sso", json=corps, headers=auth)


def _base(serveur) -> str:
    return f"http://{serveur}"


def _aller(serveur, espace: str, email: str | None, hote: str | None = None, nav: httpx.Client | None = None, modifier=None) -> tuple[httpx.Response, httpx.Client]:
    """Un navigateur (témoins à part) : début chez le central, passage chez le faux fournisseur, retour au central.
    `modifier(url_retour) -> url_retour` : altérer la réponse du fournisseur (attaques)."""
    nav = nav or httpx.Client(base_url=_base(serveur), timeout=15)
    h = H(hote) if hote else {}
    FAUX_OIDC.identite = email
    d = nav.get("/v1/sso/debut", params={"espace": espace}, headers=h)
    assert d.status_code == 302, d.text
    a = httpx.get(d.headers["location"], timeout=15)
    assert a.status_code == 302, a.text
    retour = a.headers["location"]
    if modifier:
        retour = modifier(retour)
    u = urlsplit(retour)
    r = nav.get(f"{u.path}?{u.query}", headers=h)
    return r, nav


def _activer_sso(serveur, http, auth, pk, espace: str, email: str, **options) -> str:
    """Configure, teste (aller-retour réel), active. Renvoie le client_id."""
    cid, secret = _client(secret=f"s3cr3t-{secrets.token_hex(12)}")
    FAUX_OIDC.utilisateur(email)
    r = _configurer(http, auth, pk, cid, secret, **{k: v for k, v in options.items() if k not in ("obligatoire",)})
    assert r.status_code == 200, r.text
    _tester(serveur, http, auth, email)
    r = _configurer(http, auth, pk, cid, None, actif=True, **options)
    assert r.status_code == 200, r.text
    return cid


def _tester(serveur, http, auth, email: str) -> dict:
    FAUX_OIDC.identite = email
    with httpx.Client(base_url=_base(serveur), timeout=15) as nav:
        t = nav.post("/v1/sso/test", headers=auth)
        assert t.status_code == 200, t.text
        a = httpx.get(t.json()["url"], timeout=15)
        u = urlsplit(a.headers["location"])
        r = nav.get(f"{u.path}?{u.query}")
        assert r.status_code == 200 and "/authentification-unique?test=" in r.text, r.text
    return http.get("/v1/sso", headers=auth).json()["fournisseur"]["test"]


def _session(nav: httpx.Client, hote: str | None = None) -> dict:
    return {"Authorization": f"Bearer {nav.cookies['kantama_session']}", **(H(hote) if hote else {})}


def _texte(r: httpx.Response) -> str:
    """Texte de la page de retour, entités HTML décodées, en minuscules."""
    return html.unescape(r.text).lower()


def _types(http, auth, n: int = 60) -> list[dict]:
    return http.get(f"/v1/journal?derniers={n}", headers=auth).json()


# ── Parcours réussi ─────────────────────────────────────────────────────────
def test_flux_oidc_reussi(serveur, http):
    pk, auth = inscrire(http, "sso-flux", "ibrahima@acme-sso.com")
    entreprise("sso-flux")
    v = http.get("/v1/sso", headers=auth).json()
    assert v["droit"] is True and v["fournisseur"] is None and v["redirect_uris"] == [RETOUR]
    _activer_sso(serveur, http, auth, pk, "sso-flux", "ibrahima@acme-sso.com")
    assert http.get("/v1/sso/espace/sso-flux").json() == {"sso": True, "nom": "Acme ID", "obligatoire": False, "desactive_formule": False}

    r, nav = _aller(serveur, "sso-flux", "ibrahima@acme-sso.com")
    assert r.status_code == 200 and 'data-sso-retour="ok"' in r.text, r.text
    # Le retour vient d'un autre site : la page navigue elle-même (même origine) pour que le témoin Strict suive.
    assert 'http-equiv="refresh"' in r.text and "kantama_session" in nav.cookies
    assert "samesite=strict" in r.headers["set-cookie"].lower()
    moi = nav.get("/v1/moi").json()
    assert moi["email"] == "ibrahima@acme-sso.com" and moi["connexion"] == "sso" and moi["passkeys"] == {"approuvees": 1, "en_attente": 0}
    # La requête d'autorisation : code + PKCE S256 + state + nonce ; jamais le vérificateur PKCE.
    autorisation = next(x for x in reversed(FAUX_OIDC.requetes) if x["chemin"] == "/authorize")["params"]
    assert autorisation["response_type"] == "code" and autorisation["code_challenge_method"] == "S256"
    assert len(autorisation["state"]) == 32 and autorisation["nonce"] and autorisation["code_challenge"]
    echange = next(x for x in reversed(FAUX_OIDC.requetes) if x["chemin"] == "/token")
    assert echange["methode"] == "client_secret_basic" and echange["verifier"] is True
    types = [e["type"] for e in _types(http, auth)]
    assert "sso.configure" in types and "sso.teste" in types and "sso.connexion" in types and "sso.rattache" in types
    # Deuxième connexion : l'identité (émetteur + sub) est rattachée, plus d'adresse à comparer.
    r, nav2 = _aller(serveur, "sso-flux", "ibrahima@acme-sso.com")
    assert r.status_code == 200 and nav2.get("/v1/moi").json()["id"] == moi["id"]
    # Déconnexion : la session SSO se ferme comme une autre.
    assert nav2.delete("/v1/session").status_code == 204 and nav2.get("/v1/moi", headers=_session(nav)).status_code == 200
    nav.close()
    nav2.close()


def test_es256_et_client_secret_post(serveur, http):
    pk, auth = inscrire(http, "sso-es256", "awa@acme-sso.com")
    entreprise("sso-es256")
    _activer_sso(serveur, http, auth, pk, "sso-es256", "awa@acme-sso.com")
    FAUX_OIDC.signature = next(c for c in FAUX_OIDC.cles if c.alg == "ES256")
    try:
        r, nav = _aller(serveur, "sso-es256", "awa@acme-sso.com")
        assert r.status_code == 200, r.text
        nav.close()
    finally:
        FAUX_OIDC.signature = next(c for c in FAUX_OIDC.cles if c.alg == "RS256")


# ── Attaques sur le jeton d'identité ────────────────────────────────────────
ATTAQUES = {
    "signature": "signature du jeton d'identité invalide",
    "aud": "autre application",
    "aud_multiple": "plusieurs destinataires",
    "iss": "autre émetteur",
    "nonce_rejoue": "rejeu",
    "sans_nonce": "nonce absent",
    "expire": "expiré",
    "futur": "futur",
    "alg_none": "algorithme de signature refusé (none)",
    "hs256": "algorithme de signature refusé (HS256)",
    "cle_inconnue": "clé de signature inconnue",
    "email_non_verifie": "non vérifiée",
}


@pytest.fixture(scope="module")
def espace_attaques(serveur):
    with httpx.Client(base_url=_base(serveur), timeout=15) as http:
        pk, auth = inscrire(http, "sso-attaques", "cible@acme-sso.com")
        entreprise("sso-attaques")
        _activer_sso(serveur, http, auth, pk, "sso-attaques", "cible@acme-sso.com")
        # Une connexion réussie d'abord : son nonce servira au rejeu.
        r, nav = _aller(serveur, "sso-attaques", "cible@acme-sso.com")
        assert r.status_code == 200
        nav.close()
        yield auth


@pytest.mark.parametrize("attaque", list(ATTAQUES))
def test_attaque_refusee(serveur, http, espace_attaques, attaque):
    FAUX_OIDC.attaque = attaque
    try:
        r, nav = _aller(serveur, "sso-attaques", "cible@acme-sso.com")
    finally:
        FAUX_OIDC.attaque = None
    assert r.status_code == 403 and 'data-sso-retour="refus"' in r.text, (attaque, r.status_code, r.text[:300])
    assert "kantama_session" not in nav.cookies, attaque
    nav.close()
    refus = next(e for e in reversed(_types(http, espace_attaques, 10)) if e["type"] == "sso.refuse")
    assert ATTAQUES[attaque] in refus["data"]["raison"], (attaque, refus["data"])


def test_iss_de_la_reponse_et_rotation_des_cles(serveur, http, espace_attaques):
    # RFC 9207 : un `iss` d'un autre fournisseur dans la réponse d'autorisation est refusé (confusion de fournisseurs).
    r, nav = _aller(serveur, "sso-attaques", "cible@acme-sso.com", modifier=lambda u: u.replace("iss=http", "iss=https%3A%2F%2Fevil.test%2F%3Fx%3Dhttp"))
    assert r.status_code == 403 and "kantama_session" not in nav.cookies
    nav.close()
    # Rotation chez le fournisseur : le JWKS gardé ne connaît pas la nouvelle clé ; il est relu, la connexion passe.
    avant = sum(1 for x in FAUX_OIDC.requetes if x["chemin"] == "/jwks")
    FAUX_OIDC.rotation()
    r, nav = _aller(serveur, "sso-attaques", "cible@acme-sso.com")
    assert r.status_code == 200, r.text
    assert sum(1 for x in FAUX_OIDC.requetes if x["chemin"] == "/jwks") == avant + 1
    nav.close()
    # Un jeton signé par la clé RETIRÉE du JWKS est refusé, même après relecture.
    FAUX_OIDC.attaque = "ancienne_cle"
    try:
        r, nav = _aller(serveur, "sso-attaques", "cible@acme-sso.com")
    finally:
        FAUX_OIDC.attaque = None
    assert r.status_code == 403 and "clé de signature inconnue" in _texte(r)
    nav.close()


# ── state, PKCE, navigateur, échéance ───────────────────────────────────────
def test_state_pkce_et_navigateur(serveur, http, espace_attaques):
    FAUX_OIDC.identite = "cible@acme-sso.com"
    nav = httpx.Client(base_url=_base(serveur), timeout=15)
    d = nav.get("/v1/sso/debut", params={"espace": "sso-attaques"})
    assert d.status_code == 302 and d.headers["cache-control"] == "no-store"
    temoin = d.headers["set-cookie"].lower()
    assert "kantama_sso=" in temoin and "samesite=lax" in temoin and "path=/v1/sso" in temoin and "httponly" in temoin
    q = parse_qs(urlsplit(d.headers["location"]).query)
    assert q["code_challenge_method"] == ["S256"] and "code_verifier" not in q
    a = httpx.get(d.headers["location"])
    retour = urlsplit(a.headers["location"])
    code = parse_qs(retour.query)["code"][0]
    # Un code volé ne sert à rien sans le vérificateur PKCE (gardé au central, jamais sorti) : le fournisseur refuse.
    cid = q["client_id"][0]
    volee = {"grant_type": "authorization_code", "code": code, "redirect_uri": RETOUR, "client_id": cid, "code_verifier": "x" * 43}
    vol = httpx.post(f"{FAUX_OIDC.emetteur}/token", data=volee)
    assert vol.status_code in (400, 401)
    # Même réponse rejouée dans un AUTRE navigateur (sans le témoin) : refusée, et l'état est brûlé.
    autre = httpx.Client(base_url=_base(serveur), timeout=15)
    r = autre.get(f"{retour.path}?{retour.query}")
    assert r.status_code == 403 and "autre navigateur" in r.text and "kantama_session" not in autre.cookies
    # … si bien que le vrai navigateur ne peut plus s'en servir non plus (usage unique).
    r = nav.get(f"{retour.path}?{retour.query}")
    assert r.status_code == 400 and "déjà servi" in r.text
    # State inconnu, ou mal formé.
    assert nav.get("/v1/sso/retour", params={"state": "0" * 32, "code": "x"}).status_code == 400
    assert nav.get("/v1/sso/retour", params={"state": "<script>", "code": "x"}).status_code == 400
    # Tentative échue (10 minutes) : refusée.
    d = nav.get("/v1/sso/debut", params={"espace": "sso-attaques"})
    state = parse_qs(urlsplit(d.headers["location"]).query)["state"][0]
    sql("UPDATE defis SET expire_le = expire_le - 3600 WHERE id = $1", state)
    a = httpx.get(d.headers["location"])
    u = urlsplit(a.headers["location"])
    r = nav.get(f"{u.path}?{u.query}")
    assert r.status_code == 403 and "trop de temps" in r.text
    # Le fournisseur refuse (annulation, compte suspendu) : rien n'est ouvert.
    r, nav3 = _aller(serveur, "sso-attaques", "personne@acme-sso.com")
    assert r.status_code == 403 and "kantama_session" not in nav3.cookies
    for c in (nav, autre, nav3):
        c.close()
    # Espace inconnu, ou sans SSO.
    assert http.get("/v1/sso/debut", params={"espace": "inexistant-sso"}).status_code == 404
    assert http.get("/v1/sso/espace/inexistant-sso").json() == {"sso": False}


# ── Domaines e-mail, provisionnement, suspension, durée ─────────────────────
def test_domaines_refuses_et_provisionnement(serveur, http):
    pk, auth = inscrire(http, "sso-jit", "chef@acme-sso.com")
    entreprise("sso-jit")
    _activer_sso(serveur, http, auth, pk, "sso-jit", "chef@acme-sso.com")
    # Domaine e-mail non autorisé (même chez le bon fournisseur).
    etranger = _email("eve", "ailleurs.com")
    FAUX_OIDC.utilisateur(etranger)
    r, nav = _aller(serveur, "sso-jit", etranger)
    assert r.status_code == 403 and "ailleurs.com n'est pas autorisé" in _texte(r)
    nav.close()
    # Sans provisionnement : une adresse inconnue n'entre pas.
    awa = _email("awa")
    FAUX_OIDC.utilisateur(awa, nom="Awa K.")
    r, nav = _aller(serveur, "sso-jit", awa)
    assert r.status_code == 403 and "demandez une invitation" in r.text
    nav.close()
    # Avec provisionnement : membre créé EN ATTENTE, lecteur partout, rien de lisible avant l'approbation.
    assert _configurer(http, auth, pk, http.get("/v1/sso", headers=auth).json()["fournisseur"]["client_id"], None, actif=True, provisionnement=True).status_code == 200
    r, nav = _aller(serveur, "sso-jit", awa)
    assert r.status_code == 200, r.text
    moi = nav.get("/v1/moi").json()
    assert moi["etat"] == "en_attente" and moi["role_espace"] == "membre" and moi["nom"] == "Awa K." and len(moi["code"]) == 6
    assert nav.get("/v1/projets").status_code == 403 and nav.get("/v1/membres").status_code == 403
    # Elle crée sa passkey (en attente elle aussi : elle n'ouvre rien, ne signe rien).
    pka = Passkey()
    o = nav.post("/v1/passkeys/options", json={"libelle": "PC d'Awa"}).json()
    v = nav.post("/v1/passkeys/verifier", json={"defi_id": o["defi_id"], "credential": pka.creer(o["options"])})
    assert v.status_code == 201 and v.json()["en_attente"] is True
    assert _connexion(http, pka).status_code == 403
    membre = next(m for m in http.get("/v1/membres", headers=auth).json()["membres"] if m["nom"] == "Awa K.")
    assert membre["etat"] == "en_attente" and membre["code"] == moi["code"] and membre["sso"] is True
    assert membre["appareils"][0]["en_attente"] is True and set(membre["roles"].values()) <= {"lecteur"}
    assert "membre.rejoint" in [e["type"] for e in _types(http, auth)]
    # Le gestionnaire compare le code et approuve avec SA passkey : le membre et ses appareils sont approuvés.
    r = http.post(f"/v1/membres/{membre['id']}/approbation", json={"confirmation": _confirmer(http, auth, pk, "membre.approbation", membre["id"])}, headers=auth)
    assert r.status_code == 200, r.text
    assert nav.get("/v1/moi").json()["passkeys"] == {"approuvees": 1, "en_attente": 0}
    assert nav.get("/v1/projets").status_code == 200
    assert _connexion(http, pka).status_code == 200  # sa passkey ouvre maintenant une session
    nav.close()


def test_suspension_chez_le_fournisseur_et_duree(serveur, http):
    pk, auth = inscrire(http, "sso-suspendu", "chef2@acme-sso.com")
    entreprise("sso-suspendu")
    _activer_sso(serveur, http, auth, pk, "sso-suspendu", "chef2@acme-sso.com", session_duree_s=3600, provisionnement=True)
    bob = _email("bob")
    FAUX_OIDC.utilisateur(bob)
    r, nav = _aller(serveur, "sso-suspendu", bob)
    assert r.status_code == 200
    duree = sql(
        "SELECT s.expire_le - s.cree_le AS d FROM sessions s JOIN utilisateurs u ON u.id = s.utilisateur_id WHERE u.email = $1 AND s.passkey_id LIKE 'sso:%'", bob
    )[0]["d"]
    assert duree == 3600  # durée de session réglée par l'espace (revalidation chez le fournisseur ensuite)
    nav.close()
    # Suspendu chez le fournisseur : la reconnexion suivante est refusée.
    FAUX_OIDC.utilisateurs[bob]["suspendu"] = True
    r, nav = _aller(serveur, "sso-suspendu", bob)
    assert r.status_code == 403 and "suspendu" in r.text and "kantama_session" not in nav.cookies
    nav.close()
    # Bornes de la durée (15 min à 24 h).
    cid = http.get("/v1/sso", headers=auth).json()["fournisseur"]["client_id"]
    assert _configurer(http, auth, pk, cid, None, session_duree_s=60).status_code == 422


# ── Un compte SSO ne signe rien ─────────────────────────────────────────────
async def test_un_compte_sso_ne_signe_rien(serveur, http):
    pk, auth = inscrire(http, "sso-signe", "proprio@acme-sso.com")
    entreprise("sso-signe")
    mac = _second_appareil(http, auth, "Mac")
    proprio = [{"id": b64(pk.id)[:16], "member": "", "label": "PC HP"}, {"id": b64(mac.id)[:16], "member": "", "label": "Mac"}]
    _, ws = await _agent(serveur, http, auth, {"keys": proprio, "members": []})
    _activer_sso(serveur, http, auth, pk, "sso-signe", "proprio@acme-sso.com", provisionnement=True)
    # Kofi arrive par SSO (provisionnement), le gestionnaire l'approuve et le fait signataire en production.
    kofi = _email("kofi")
    FAUX_OIDC.utilisateur(kofi, nom="Kofi")
    r, nav = _aller(serveur, "sso-signe", kofi)
    kofi_id = nav.get("/v1/moi").json()["id"]
    appro = {"confirmation": _confirmer(http, auth, pk, "membre.approbation", kofi_id)}
    assert http.post(f"/v1/membres/{kofi_id}/approbation", json=appro, headers=auth).status_code == 200
    assert http.put(f"/v1/membres/{kofi_id}/roles", json={"roles": {"production": "signataire", "staging": "signataire"}}, headers=auth).status_code == 200
    sk = _session(nav)
    # 1. Session SSO sans passkey : rien à présenter. Présenter la passkey d'un autre (le propriétaire) : refusé.
    o = _preparer(http, sk).json()
    assert _signer(http, sk, pk, o).status_code == 403
    assert http.post("/v1/confirmations/options", json={"but": "agent.approbation", "cible": "x"}, headers=sk).status_code == 200
    # 2. Il ajoute une passkey depuis sa session SSO : elle est EN ATTENTE.
    pkk = Passkey()
    opt = http.post("/v1/passkeys/options", json={"libelle": "PC de Kofi"}, headers=sk).json()
    v = http.post("/v1/passkeys/verifier", json={"defi_id": opt["defi_id"], "credential": pkk.creer(opt["options"])}, headers=sk).json()
    assert v["en_attente"] is True and len(v["code"]) == 6
    # … elle ne signe pas, ne confirme rien, n'ouvre pas de session, ne part vers aucun agent.
    r = _signer(http, sk, pkk, o)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "passkey_en_attente"
    assert sql("SELECT approbations FROM ordres WHERE id = $1", o["id"])[0]["approbations"] in ("[]", [])
    conf = _confirmer(http, sk, pkk, "codes.regeneration", kofi_id)
    assert http.post("/v1/codes-secours", json={"confirmation": conf}, headers=sk).status_code == 403
    assert _connexion(http, pkk).status_code == 403
    assert http.post(f"/v1/passkeys/{b64(pkk.id)}/diffusion", headers=sk).status_code == 409
    diff = http.post(f"/v1/membres/{kofi_id}/diffusion", headers=auth).json()
    ajouts = [x for x in diff["ordres"] if x["action"] == "core.trust.add"]
    assert ajouts == []  # aucune passkey de Kofi n'est proposée à l'agent
    # 3. Il ne peut pas l'approuver lui-même sans une passkey déjà approuvée (elle-même ne confirme rien).
    conf = _confirmer(http, sk, pkk, "passkey.approbation", b64(pkk.id))
    assert http.post(f"/v1/passkeys/{b64(pkk.id)}/approbation", json={"confirmation": conf}, headers=sk).status_code == 403
    # 4. Le gestionnaire compare le code (affiché chez lui) et approuve avec SA passkey.
    appareil = next(m for m in http.get("/v1/membres", headers=auth).json()["membres"] if m["id"] == kofi_id)["appareils"][0]
    assert appareil["en_attente"] and appareil["code"] == v["code"]
    r = http.post(
        f"/v1/passkeys/{b64(pkk.id)}/approbation",
        json={"confirmation": _confirmer(http, auth, pk, "passkey.approbation", b64(pkk.id))},
        headers=auth,
    )
    assert r.status_code == 200, r.text
    # Maintenant seulement, la diffusion propose core.trust.add (à signer par deux appareils du propriétaire).
    diff = http.post(f"/v1/membres/{kofi_id}/diffusion", headers=auth).json()
    ajouts = [x for x in diff["ordres"] if x["action"] == "core.trust.add"]
    assert len(ajouts) == 1
    poses = http.get(f"/v1/ordres/{ajouts[0]['id']}", headers=auth).json()
    assert json.loads(de64(poses["octets"]))["params"]["credential_id"] == b64(pkk.id)
    # Et sa signature est acceptée au central (l'agent, lui, la refusera tant qu'il n'a pas exécuté core.trust.add).
    o = _preparer(http, sk).json()
    assert _signer(http, sk, pkk, o).status_code == 200
    # 5. Le propriétaire, connecté par SSO, ajoute un appareil : en attente aussi, absent de la remise initiale.
    r, navp = _aller(serveur, "sso-signe", "proprio@acme-sso.com")
    sp = _session(navp)
    pkp = Passkey()
    opt = http.post("/v1/passkeys/options", json={"libelle": "Tablette"}, headers=sp).json()
    assert http.post("/v1/passkeys/verifier", json={"defi_id": opt["defi_id"], "credential": pkp.creer(opt["options"])}, headers=sp).json()["en_attente"] is True
    # Il l'approuve lui-même avec une passkey DÉJÀ approuvée (pas avec elle-même).
    soi = _confirmer(http, sp, pkp, "passkey.approbation", b64(pkp.id))
    assert http.post(f"/v1/passkeys/{b64(pkp.id)}/approbation", json={"confirmation": soi}, headers=sp).status_code == 403
    soi = _confirmer(http, sp, pk, "passkey.approbation", b64(pkp.id))
    assert http.post(f"/v1/passkeys/{b64(pkp.id)}/approbation", json={"confirmation": soi}, headers=sp).status_code == 200
    types = [e["type"] for e in _types(http, auth, 120)]
    assert types.count("passkey.approuvee") == 2
    await ws.close()
    for c in (nav, navp):
        c.close()


def test_passkey_en_attente_absente_de_la_remise_initiale(serveur, http):
    """Un agent enrôlé APRÈS reçoit les passkeys du propriétaire : jamais une passkey encore en attente."""
    pk, auth = inscrire(http, "sso-remise", "boss@acme-sso.com")
    entreprise("sso-remise")
    _activer_sso(serveur, http, auth, pk, "sso-remise", "boss@acme-sso.com")
    r, nav = _aller(serveur, "sso-remise", "boss@acme-sso.com")
    sp = _session(nav)
    pkp = Passkey()
    opt = http.post("/v1/passkeys/options", json={"libelle": "Inconnu"}, headers=sp).json()
    assert http.post("/v1/passkeys/verifier", json={"defi_id": opt["defi_id"], "credential": pkp.creer(opt["options"])}, headers=sp).status_code == 201
    a = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    a.id = http.post("/v1/agents/enrolement", json=a.enrolement(code)).json()["agent_id"]
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte}, headers=auth).status_code == 200
    etat = http.get(f"/v1/agents/enrolement/{a.id}", headers=a.entetes_etat()).json()
    ids = [k["id"] for k in etat["trust"]["keys"]]
    assert b64(pk.id) in ids and b64(pkp.id) not in ids
    nav.close()


# ── SSO obligatoire, codes de secours ───────────────────────────────────────
def test_obligatoire_et_codes_de_secours(serveur, http):
    pk, auth = inscrire(http, "sso-oblig", "patron@acme-sso.com")
    entreprise("sso-oblig")
    assert http.post("/v1/formule/essai", headers=auth).status_code in (200, 409)
    # Lia : membre « classique » (invitation, passkey), avec ses codes de secours.
    lia, auth_lia, lia_id, _ = _membre(http, auth, {}, "Lia", "lia@acme-sso.com", pk, auth)
    lia_email = http.get("/v1/moi", headers=auth_lia).json()["email"]
    codes = http.post("/v1/codes-secours", json={"confirmation": _confirmer(http, auth_lia, lia, "codes.regeneration", lia_id)}, headers=auth_lia).json()["codes"]
    FAUX_OIDC.utilisateur(lia_email)
    cid = _activer_sso(serveur, http, auth, pk, "sso-oblig", "patron@acme-sso.com")
    assert _connexion(http, lia).status_code == 200  # pas encore obligatoire
    # Révision de D167 (2026-11-17) : une session ouverte par code de secours AVANT l'activation se ferme aussi (avant :
    # elle restait ouverte 12 h, alors que le même code est refusé ensuite).
    r = http.post("/v1/session/secours", json={"espace": "sso-oblig", "code": codes[1]})
    assert r.status_code == 200, r.text
    auth_secours = {"Authorization": f"Bearer {r.json()['jeton']}"}
    assert http.get("/v1/moi", headers=auth_secours).status_code == 200
    r = _configurer(http, auth, pk, cid, None, actif=True, obligatoire=True)
    assert r.status_code == 200, r.text
    # Ses sessions ouvertes par passkey seule sont fermées ; une nouvelle connexion par passkey est refusée.
    assert http.get("/v1/moi", headers=auth_lia).status_code == 401
    assert http.get("/v1/moi", headers=auth_secours).status_code == 401
    assert http.get("/v1/moi", headers=auth).status_code == 200  # le propriétaire garde la sienne
    r = _connexion(http, lia)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "sso_obligatoire"
    # Code de secours d'un membre qui n'est pas gestionnaire : refusé (le fournisseur décide qui entre).
    r = http.post("/v1/session/secours", json={"espace": "sso-oblig", "code": codes[0]})
    assert r.status_code == 403 and r.json()["detail"]["code"] == "sso_obligatoire"
    # Le propriétaire garde sa passkey (fournisseur en panne : l'espace ne se verrouille pas).
    assert _connexion(http, pk).status_code == 200
    # Lia entre par SSO (adresse rattachée) et signe avec SA passkey, déjà approuvée.
    r, nav = _aller(serveur, "sso-oblig", lia_email)
    assert r.status_code == 200 and nav.get("/v1/moi").json()["sso"]["obligatoire"] is True
    # Révision de D167 (2026-11-17) : lier un téléphone n'ouvre pas de session par passkey seule (avant : 12 h de session
    # sur le téléphone, hors du fournisseur). Liaison approuvée par sa passkey, puis refus à la vérification.
    from conftest import ORIGINE_ANDROID

    li = nav.post("/v1/liaisons").json()
    with httpx.Client(base_url=http.base_url) as tel:
        sc = tel.post("/v1/liaisons/scan", json={"ticket": li["ticket"], "libelle": "Pixel", "plateforme": "android"}).json()
        conf = _confirmer(nav, {}, lia, "liaison.approbation", li["id"])
        assert nav.post(f"/v1/liaisons/{li['id']}/approbation", json={"confirmation": conf}).status_code == 200
        e = tel.post("/v1/liaisons/telephone/etat", json={"secret": sc["secret"]}).json()
        v = tel.post(
            "/v1/liaisons/telephone/verifier",
            json={"secret": sc["secret"], "defi_id": e["inscription"]["defi_id"], "credential": Passkey(origine=ORIGINE_ANDROID).creer(e["inscription"]["options"])},
        )
        assert v.status_code == 403 and v.json()["detail"]["code"] == "sso_obligatoire", v.text
    nav.close()
    # Le propriétaire, lui, garde aussi ses codes de secours.
    moi_id = http.get("/v1/moi", headers=auth).json()["id"]
    pcodes = http.post("/v1/codes-secours", json={"confirmation": _confirmer(http, auth, pk, "codes.regeneration", moi_id)}, headers=auth)
    r = http.post("/v1/session/secours", json={"espace": "sso-oblig", "code": pcodes.json()["codes"][0]})
    assert r.status_code == 200
    # Obligatoire sans actif : refusé.
    assert _configurer(http, auth, pk, cid, None, actif=False, obligatoire=True).status_code == 409


# ── Retour à une formule inférieure ─────────────────────────────────────────
def test_retour_a_une_formule_inferieure(serveur, http):
    pk, auth = inscrire(http, "sso-formule", "dg@acme-sso.com")
    entreprise("sso-formule")
    cid = _activer_sso(serveur, http, auth, pk, "sso-formule", "dg@acme-sso.com", provisionnement=True)
    assert _configurer(http, auth, pk, cid, None, actif=True, obligatoire=True, provisionnement=True).status_code == 200
    # Nana arrive par SSO, approuvée, sans passkey ; Tom a une passkey.
    nana = _email("nana")
    FAUX_OIDC.utilisateur(nana)
    r, nav = _aller(serveur, "sso-formule", nana)
    nana_id = nav.get("/v1/moi").json()["id"]
    http.post(f"/v1/membres/{nana_id}/approbation", json={"confirmation": _confirmer(http, auth, pk, "membre.approbation", nana_id)}, headers=auth)
    nav.close()
    tom, auth_tom, tom_id, _ = _membre(http, auth, {}, "Tom", "tom@acme-sso.com", pk, auth)
    tom_email = http.get("/v1/moi", headers=auth_tom).json()["email"]
    FAUX_OIDC.utilisateur(tom_email)
    assert _connexion(http, tom).status_code == 403  # obligatoire
    # Retour à Équipe : personne n'est verrouillé dehors.
    entreprise("sso-formule", "equipe")
    assert _connexion(http, tom).status_code == 200  # « obligatoire » ne vaut plus : la passkey suffit
    r, nav = _aller(serveur, "sso-formule", tom_email)
    assert r.status_code == 403 and "connectez-vous avec votre passkey" in r.text
    nav.close()
    # Nana n'a pas encore de passkey : le pont SSO reste ouvert pour elle, et elle est prévenue.
    r, nav = _aller(serveur, "sso-formule", nana)
    assert r.status_code == 200
    moi = nav.get("/v1/moi").json()
    assert moi["sso"]["desactive_formule"] is True and moi["sso"]["obligatoire"] is False and moi["passkeys"]["approuvees"] == 0
    nav.close()
    # Pas de nouveau venu par SSO (provisionnement suspendu avec la formule).
    nouveau = _email("neo")
    FAUX_OIDC.utilisateur(nouveau)
    r, nav = _aller(serveur, "sso-formule", nouveau)
    assert r.status_code == 403
    nav.close()
    v = http.get("/v1/sso", headers=auth).json()
    assert v["fige"] is True and v["droit"] is False and [m["id"] for m in v["membres_sans_passkey"]] == [nana_id]
    assert http.get("/v1/sso/espace/sso-formule").json()["desactive_formule"] is True
    assert _configurer(http, auth, pk, cid, None, actif=True).status_code == 402
    assert http.post("/v1/sso/test", headers=auth).status_code == 402
    # Le retrait reste permis : sessions SSO fermées, identités oubliées.
    espace_id = http.get("/v1/moi", headers=auth).json()["espace"]["id"]
    r = http.request("DELETE", "/v1/sso", json={"confirmation": _confirmer(http, auth, pk, "sso.configuration", espace_id)}, headers=auth)
    assert r.status_code == 200 and r.json()["fournisseur"] is None
    assert sql("SELECT count(*) AS n FROM utilisateurs WHERE espace_id = $1 AND sso_sub IS NOT NULL", espace_id)[0]["n"] == 0


# ── Secret client ───────────────────────────────────────────────────────────
def test_secret_jamais_renvoye_ni_journalise(serveur, http, caplog):
    from kantama_central.config import reglages

    caplog.set_level(logging.DEBUG)
    pk, auth = inscrire(http, "sso-secret", "rssi@acme-sso.com")
    entreprise("sso-secret")
    secret = f"tres-secret-{secrets.token_hex(16)}"
    cid, _ = _client(secret=secret)
    FAUX_OIDC.utilisateur("rssi@acme-sso.com")
    r = _configurer(http, auth, pk, cid, secret)
    assert r.status_code == 200 and secret not in r.text and r.json()["fournisseur"]["secret_defini"] is True
    # Erreur de validation avec le secret dans le corps : la réponse ne le renvoie pas (FastAPI renverrait l'entrée).
    r = http.put("/v1/sso", json={"client_secret": secret, "nom": "x"}, headers=auth)
    assert r.status_code == 422 and secret not in r.text
    r = http.put("/v1/sso", json={"client_secret": secret * 100}, headers=auth)
    assert r.status_code == 422 and secret not in r.text
    # Le test réel utilise le secret (client_secret_basic) : réussi.
    assert _tester(serveur, http, auth, "rssi@acme-sso.com")["ok"] is True
    # Mauvais secret chez le fournisseur : le test échoue, la raison ne contient pas de secret.
    FAUX_OIDC.clients[cid]["secret"] = "autre"
    t = _tester(serveur, http, auth, "rssi@acme-sso.com")
    FAUX_OIDC.clients[cid]["secret"] = secret
    assert t["ok"] is False and "invalid_client" in t["raison"]
    # Nulle part : vue, journal, base entière (en clair, hexadécimal, base64), traces.
    for chemin in ("/v1/sso", "/v1/journal?derniers=200", "/v1/moi"):
        assert secret not in http.get(chemin, headers=auth).text
    lignes = sql("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")
    formes = [secret, secret.encode().hex(), b64(secret.encode())]
    for t in lignes:
        for ligne in sql(f'SELECT * FROM "{t["table_name"]}"'):
            texte = json.dumps({k: (v.hex() if isinstance(v, bytes) else str(v)) for k, v in dict(ligne).items()})
            assert not any(f in texte for f in formes), t["table_name"]
    assert not any(secret in rec.getMessage() for rec in caplog.records)
    # Sans clé de chiffrement sur le serveur : un secret ne peut pas être enregistré (503), rien n'est gardé en clair.
    cle = reglages().sso_cle
    reglages().sso_cle = ""
    try:
        r = _configurer(http, auth, pk, cid, "nouveau-secret")
        assert r.status_code == 503 and "nouveau-secret" not in r.text
    finally:
        reglages().sso_cle = cle
    assert http.get("/v1/sso", headers=auth).json()["fournisseur"]["secret_defini"] is True


# ── Configuration : droits et contrôles ─────────────────────────────────────
def test_configuration_controles(serveur, http):
    pk, auth = inscrire(http, "sso-config", "it@acme-sso.com")
    cid, _ = _client()
    # Solo : 402 ; lecture permise.
    r = _configurer(http, auth, pk, cid, None)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "sso"
    entreprise("sso-config")
    # Activer sans test réussi : 409 ; émetteur annoncé différent : refusé ; http hors boucle locale : refusé.
    assert _configurer(http, auth, pk, cid, None, actif=True).status_code == 409
    FAUX_OIDC.attaque = "decouverte_iss"
    try:
        r = _configurer(http, auth, pk, cid, None)
    finally:
        FAUX_OIDC.attaque = None
    assert r.status_code == 422 and "émetteur annoncé" in r.json()["detail"]["message"]
    r = _configurer(http, auth, pk, cid, None, emetteur="http://idp.acme-sso.com")
    assert r.status_code == 422 and "https" in r.json()["detail"]["message"]
    assert _configurer(http, auth, pk, cid, None, domaines=["pas un domaine"]).status_code == 422
    # Client public (sans secret, PKCE seul) : accepté.
    r = _configurer(http, auth, pk, cid, None)
    assert r.status_code == 200 and r.json()["fournisseur"]["secret_defini"] is False
    # Un membre qui n'est pas gestionnaire ne configure rien.
    assert http.post("/v1/formule/essai", headers=auth).status_code in (200, 409)
    _, auth_m, _, _ = _membre(http, auth, {}, "Mo", "mo@acme-sso.com", pk, auth)
    assert http.put("/v1/sso", json={}, headers=auth_m).status_code == 403
    assert http.post("/v1/sso/test", headers=auth_m).status_code == 403
    # Changer l'identité du fournisseur invalide le test : l'activation exige un nouveau test.
    FAUX_OIDC.utilisateur("it@acme-sso.com")
    assert _tester(serveur, http, auth, "it@acme-sso.com")["ok"] is True
    cid2, _ = _client()
    r = _configurer(http, auth, pk, cid2, None)
    assert r.status_code == 200 and r.json()["fournisseur"]["test"] is None
    assert _configurer(http, auth, pk, cid2, None, actif=True).status_code == 409


# ── Domaine du client (lot E) ───────────────────────────────────────────────
def test_sso_sur_le_domaine_du_client(serveur, http):
    pk, auth = inscrire(http, "sso-domaine", "ops@acme-sso.com")
    entreprise("sso-domaine")
    _activer(http, auth, pk, "ops.sso-essai.com")
    nom = "ops.sso-essai.com"
    cid = _activer_sso(serveur, http, auth, pk, "sso-domaine", "ops@acme-sso.com")
    retour_domaine = f"https://{nom}/v1/sso/retour"
    assert http.get("/v1/sso", headers=auth).json()["redirect_uris"] == [RETOUR, retour_domaine]
    FAUX_OIDC.clients[cid]["redirect_uris"].add(retour_domaine)
    # Sur le domaine : redirect_uri du domaine ; session liée à CE domaine (cookie sans Domain, revérifiée).
    r, nav = _aller(serveur, "sso-domaine", "ops@acme-sso.com", hote=nom)
    assert r.status_code == 200, r.text
    autorisation = next(x for x in reversed(FAUX_OIDC.requetes) if x["chemin"] == "/authorize")["params"]
    assert autorisation["redirect_uri"] == retour_domaine
    assert "domain=" not in r.headers["set-cookie"].lower()
    jeton = nav.cookies["kantama_session"]
    assert http.get("/v1/moi", headers={"Authorization": f"Bearer {jeton}", **H(nom)}).status_code == 200
    assert http.get("/v1/moi", headers={"Authorization": f"Bearer {jeton}"}).status_code == 401
    nav.close()
    # Commencé sur le domaine, revenu sur la console principale : refusé.
    with httpx.Client(base_url=_base(serveur), timeout=15) as nav:
        FAUX_OIDC.identite = "ops@acme-sso.com"
        d = nav.get("/v1/sso/debut", params={"espace": "sso-domaine"}, headers=H(nom))
        a = httpx.get(d.headers["location"])
        u = urlsplit(a.headers["location"])
        r = nav.get(f"{u.path}?{u.query}")
        assert r.status_code == 403 and "autre adresse" in r.text
    # Sur le domaine d'un client, un autre espace n'existe pas.
    assert http.get("/v1/sso/espace/sso-flux", headers=H(nom)).json() == {"sso": False}


def test_tentatives_echues_purgees(serveur, http, espace_attaques):
    with httpx.Client(base_url=_base(serveur), timeout=15) as nav:
        d = nav.get("/v1/sso/debut", params={"espace": "sso-attaques"})
        state = parse_qs(urlsplit(d.headers["location"]).query)["state"][0]
        sql("UPDATE defis SET expire_le = 1 WHERE id = $1", state)
        nav.get("/v1/sso/debut", params={"espace": "sso-attaques"})
    assert sql("SELECT count(*) AS n FROM defis WHERE id = $1", state)[0]["n"] == 0


def test_arrivee_sur_le_domaine_sous_sso_obligatoire(serveur, http):
    """Révision de D157 et D167 (2026-11-17) : l'arrivée sur le domaine d'un client ouvre une session par passkey seule ;
    sous SSO obligatoire, elle suit la règle de la connexion (403 `sso_obligatoire`, le propriétaire excepté). Avant,
    un membre soumis au SSO entrait ainsi sur le domaine sans passer par le fournisseur."""
    from test_domaine import _arriver

    nom = "ops.sso-oblig.com"
    pk, auth = inscrire(http, "sso-oblig-dom", "dg@acme-oblig.com")
    entreprise("sso-oblig-dom")
    _activer(http, auth, pk, nom)
    lia, auth_lia, lia_id, _ = _membre(http, auth, {}, "Lia", "lia@acme-oblig.com", pk, auth)
    lia_email = http.get("/v1/moi", headers=auth_lia).json()["email"]
    FAUX_OIDC.utilisateur(lia_email)
    cid = _activer_sso(serveur, http, auth, pk, "sso-oblig-dom", "dg@acme-oblig.com", domaines=["acme-oblig.com"])

    def ticket(h: dict, qui: Passkey):
        return http.post("/v1/domaine/arrivee", json={"confirmation": _confirmer(http, h, qui, "domaine.arrivee", nom)}, headers=h)

    # Deux tickets pris avant l'obligation ; pour le second, la création de la passkey est déjà commencée.
    t1 = ticket(auth_lia, lia).json()["url"].split("#t=", 1)[1]
    t2 = ticket(auth_lia, lia).json()["url"].split("#t=", 1)[1]
    o2 = http.post("/v1/domaine/arrivee/options", json={"ticket": t2, "libelle": "PC sur le domaine"}, headers=H(nom))
    assert o2.status_code == 200, o2.text
    assert _configurer(http, auth, pk, cid, None, actif=True, obligatoire=True, domaines=["acme-oblig.com"]).status_code == 200

    def refuse(r) -> None:
        assert r.status_code == 403 and r.json()["detail"]["code"] == "sso_obligatoire", r.text

    refuse(http.post("/v1/domaine/arrivee/options", json={"ticket": t1}, headers=H(nom)))
    assert http.post("/v1/domaine/arrivee/options", json={"ticket": t1}, headers=H(nom)).status_code == 404  # brûlé
    pkd = Passkey(origine=f"https://{nom}", rp_id=nom)
    http.cookies.clear()
    refuse(http.post("/v1/domaine/arrivee/verifier", json={"defi_id": o2.json()["defi_id"], "credential": pkd.creer(o2.json()["options"])}, headers=H(nom)))
    assert "kantama_session" not in http.cookies
    assert sql("SELECT count(*) AS n FROM passkeys WHERE utilisateur_id = $1 AND rp_id = $2", lia_id, nom)[0]["n"] == 0
    # Venue par le fournisseur sur la console principale, Lia ne prend plus de ticket non plus.
    r, nav = _aller(serveur, "sso-oblig-dom", lia_email)
    assert r.status_code == 200, r.text
    refuse(nav.post("/v1/domaine/arrivee", json={"confirmation": _confirmer(nav, {}, lia, "domaine.arrivee", nom)}))
    nav.close()
    # Le propriétaire arrive sur son domaine (sa passkey reste sa porte, D167).
    _arriver(http, auth, pk, nom)
