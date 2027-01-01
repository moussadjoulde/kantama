"""Domaine et marque personnalisés (lot E, docs/protocole-central-agent.md §43).

Vrai central, vraie base, VRAIE requête DNS vers un faux serveur local (conftest.FAUX_DNS : jamais un DNS public) ;
agents factices Ed25519. La garantie « l'agent n'accepte un domaine que par ordre signé » est essayée sur le VRAI
code de l'agent (Go : internal/ordre/domaine_test.go, internal/central/domaine_exec_test.go)."""

import asyncio
import json

import pytest
from conftest import FAUX_DNS, inscrire
from test_connexion import _attendre, _ouvrir
from test_cycle import _enroler, _manifeste, sql
from test_equipe import _confirmer
from test_ordres import DECLARATIONS

from outils import AgentFactice, Passkey, b64, de64

RP_ADD = {
    "id": "core.rp.add",
    "label": "Accepter les signatures faites depuis un domaine",
    "level": "double",
    "environments": [],
    "params": [
        {"name": "rp_id", "type": "string", "required": True, "pattern": "[a-z0-9.-]+", "max_length": 253},
        {"name": "origins", "type": "string", "required": True, "pattern": "https?://[a-z0-9.:,/-]+", "max_length": 1024},
    ],
}
RP_REMOVE = {
    "id": "core.rp.remove",
    "label": "Ne plus accepter un domaine",
    "level": "single",
    "environments": [],
    "params": [{"name": "rp_id", "type": "string", "required": True, "pattern": "[a-z0-9.-]+", "max_length": 253}],
}
TRUST_ADD = {
    "id": "core.trust.add",
    "label": "Ajouter une passkey de confiance",
    "level": "double",
    "environments": [],
    "params": [
        {"name": "credential_id", "type": "string", "required": True, "max_length": 1024},
        {"name": "alg", "type": "choice", "required": True, "choices": ["ES256", "RS256"]},
        {"name": "public_key", "type": "string", "required": True, "max_length": 2048},
        {"name": "label", "type": "string", "required": True, "max_length": 64},
        {"name": "member", "type": "string", "required": False, "max_length": 32},
        {"name": "rp_id", "type": "string", "required": False, "max_length": 253},
    ],
}


def H(hote: str) -> dict:
    """En-tête posé par le relais de la console : l'hôte demandé par le navigateur."""
    return {"X-Kantama-Hote": hote}


def entreprise(slug: str, formule: str = "entreprise") -> None:
    sql("UPDATE espaces SET formule = $1 WHERE slug = $2", formule, slug)


def _ajouter_verifier(http, auth, nom: str) -> dict:
    r = http.post("/v1/domaine", json={"nom": nom}, headers=auth)
    assert r.status_code == 201, r.text
    enr = r.json()["domaine"]["enregistrement"]
    FAUX_DNS.enregistrements[enr["nom"]] = [enr["valeur"]]
    v = http.post("/v1/domaine/verification", headers=auth)
    assert v.status_code == 200 and v.json()["domaine"]["verifie_le"], v.text
    return v.json()


def _activer(http, auth, pk, nom: str) -> dict:
    _ajouter_verifier(http, auth, nom)
    r = http.post("/v1/domaine/activation", json={"confirmation": _confirmer(http, auth, pk, "domaine.activation", nom)}, headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _arriver(http, auth, pk, nom: str, libelle: str = "PC sur le domaine") -> tuple[Passkey, dict]:
    """Ticket sur la console principale (passkey principale), puis passkey créée SUR le domaine ; renvoie la
    passkey du domaine et l'en-tête de sa session (ouverte sur ce domaine seulement)."""
    r = http.post("/v1/domaine/arrivee", json={"confirmation": _confirmer(http, auth, pk, "domaine.arrivee", nom)}, headers=auth)
    assert r.status_code == 200, r.text
    url = r.json()["url"]
    assert url.startswith(f"https://{nom}/arrivee#t=")
    ticket = url.split("#t=", 1)[1]
    o = http.post("/v1/domaine/arrivee/options", json={"ticket": ticket, "libelle": libelle}, headers=H(nom))
    assert o.status_code == 200, o.text
    assert o.json()["options"]["rp"]["id"] == nom
    # Le ticket est à usage unique.
    assert http.post("/v1/domaine/arrivee/options", json={"ticket": ticket}, headers=H(nom)).status_code == 404
    pkd = Passkey(origine=f"https://{nom}", rp_id=nom)
    v = http.post("/v1/domaine/arrivee/verifier", json={"defi_id": o.json()["defi_id"], "credential": pkd.creer(o.json()["options"])}, headers=H(nom))
    assert v.status_code == 201, v.text
    jeton = v.cookies["kantama_session"]
    http.cookies.clear()
    return pkd, {"Authorization": f"Bearer {jeton}", **H(nom)}


def _connexion(http, pk: Passkey, hote: str | None = None) -> dict:
    h = H(hote) if hote else {}
    o = http.post("/v1/session/options", headers=h)
    assert o.status_code == 200, o.text
    return http.post("/v1/session/verifier", json={"defi_id": o.json()["defi_id"], "credential": pk.signer(de64(o.json()["options"]["challenge"]))}, headers=h)


# ── Vérification DNS (faux serveur local) ─────────────────────────────────────
def test_verification_dns(http):
    pk, auth = inscrire(http, "dom-dns")
    entreprise("dom-dns")
    r = http.post("/v1/domaine", json={"nom": "https://Ops.Dns-Essai.com/console"}, headers=auth)
    assert r.status_code == 201, r.text
    d = r.json()["domaine"]
    assert d["nom"] == "ops.dns-essai.com" and d["verifie_le"] is None
    enr = d["enregistrement"]
    assert enr["type"] == "TXT" and enr["nom"] == "_kantama.ops.dns-essai.com" and enr["valeur"].startswith("kantama-verification=")
    assert d["cible"] and d["origine"] == "https://ops.dns-essai.com"

    # Rien dans le DNS : NXDOMAIN, réellement demandé au (faux) serveur.
    FAUX_DNS.requetes.clear()
    v = http.post("/v1/domaine/verification", headers=auth).json()["domaine"]
    assert v["verifie_le"] is None and v["verification"]["ok"] is False and "NXDOMAIN" in v["verification"]["raison"]
    assert "_kantama.ops.dns-essai.com" in FAUX_DNS.requetes
    # Un TXT, mais pas la bonne valeur.
    FAUX_DNS.enregistrements["_kantama.ops.dns-essai.com"] = ["kantama-verification=autre", "v=spf1 -all"]
    v = http.post("/v1/domaine/verification", headers=auth).json()["domaine"]
    assert v["verifie_le"] is None and "sans la valeur attendue" in v["verification"]["raison"]
    # Le nom existe sans TXT : NoAnswer.
    FAUX_DNS.enregistrements["_kantama.ops.dns-essai.com"] = []
    v = http.post("/v1/domaine/verification", headers=auth).json()["domaine"]
    assert v["verifie_le"] is None and "pas d'enregistrement TXT" in v["verification"]["raison"]
    # La bonne valeur, parmi d'autres.
    FAUX_DNS.enregistrements["_kantama.ops.dns-essai.com"] = ["v=spf1 -all", enr["valeur"]]
    v = http.post("/v1/domaine/verification", headers=auth).json()["domaine"]
    assert v["verifie_le"] and v["verification"]["ok"] is True
    types = [e["type"] for e in http.get("/v1/journal?derniers=20", headers=auth).json()]
    assert "domaine.ajoute" in types and "domaine.verifie" in types and "domaine.verification_echouee" in types
    # Le proxy de l'exploitant peut demander un certificat pour un domaine vérifié, et pour lui seul.
    assert http.get("/v1/tls/autorise", params={"domain": "ops.dns-essai.com"}).status_code == 200
    assert http.get("/v1/tls/autorise", params={"domain": "evil.dns-essai.com"}).status_code == 404
    # Vérifié n'est pas encore servi : il faut l'activer (passkey).
    assert http.get("/v1/hote", headers=H("ops.dns-essai.com")).status_code == 421


def test_noms_refuses(http):
    _, auth = inscrire(http, "dom-noms")
    entreprise("dom-noms")
    for nom in ("localhost", "127.0.0.1", "10.0.0.1", "x", "ops.localhost", "evil.localhost", "-a.com", "a..com", "exemple"):
        r = http.post("/v1/domaine", json={"nom": nom}, headers=auth)
        assert r.status_code == 422, (nom, r.text)


# ── Un domaine n'appartient qu'à un espace ──────────────────────────────────────
def test_domaine_deja_pris(http):
    _, auth_a = inscrire(http, "dom-pris-a")
    _, auth_b = inscrire(http, "dom-pris-b")
    entreprise("dom-pris-a")
    entreprise("dom-pris-b")
    nom = "pris.client-essai.com"
    # B le demande d'abord sans le prouver : cela n'empêche pas A (pas d'accaparement d'un nom).
    rb = http.post("/v1/domaine", json={"nom": nom}, headers=auth_b)
    assert rb.status_code == 201
    _ajouter_verifier(http, auth_a, nom)
    # B pose sa propre valeur : le domaine est déjà relié à A → 409.
    enr_b = rb.json()["domaine"]["enregistrement"]
    FAUX_DNS.enregistrements[enr_b["nom"]] = [enr_b["valeur"]]
    v = http.post("/v1/domaine/verification", headers=auth_b)
    assert v.status_code == 409 and v.json()["detail"]["code"] == "domaine_pris", v.text
    # Un troisième espace ne peut même plus le demander.
    _, auth_c = inscrire(http, "dom-pris-c")
    entreprise("dom-pris-c")
    r = http.post("/v1/domaine", json={"nom": nom.upper()}, headers=auth_c)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "domaine_pris"
    # Un espace n'a qu'un domaine.
    assert http.post("/v1/domaine", json={"nom": "autre.client-essai.com"}, headers=auth_a).status_code == 409


# ── Aucun hôte non vérifié ──────────────────────────────────────────────────────
def test_hote_non_verifie_refuse(http):
    pk, auth = inscrire(http, "dom-hote")
    entreprise("dom-hote")
    nom = "ops.hote-essai.com"
    # Hôte quelconque (injection de l'en-tête Host) : 421 sur toute route, même sans session.
    for chemin, methode in (("/v1/hote", "GET"), ("/v1/session/options", "POST"), ("/v1/sante", "GET"), ("/v1/moi", "GET")):
        r = http.request(methode, chemin, headers=H("evil.example"))
        assert r.status_code == 421 and r.json()["detail"]["code"] == "hote_inconnu", (chemin, r.text)
    # Demandé, puis vérifié : toujours refusé tant qu'il n'est pas activé.
    http.post("/v1/domaine", json={"nom": nom}, headers=auth)
    assert http.get("/v1/hote", headers=H(nom)).status_code == 421
    enr = http.get("/v1/domaine", headers=auth).json()["domaine"]["enregistrement"]
    FAUX_DNS.enregistrements[enr["nom"]] = [enr["valeur"]]
    assert http.post("/v1/domaine/verification", headers=auth).json()["domaine"]["verifie_le"]
    assert http.get("/v1/hote", headers=H(nom)).status_code == 421
    # L'activation exige une passkey fraîche (sans confirmation : 422).
    assert http.post("/v1/domaine/activation", json={}, headers=auth).status_code == 422
    r = http.post("/v1/domaine/activation", json={"confirmation": _confirmer(http, auth, pk, "domaine.activation", nom)}, headers=auth)
    assert r.status_code == 200, r.text
    h = http.get("/v1/hote", headers=H(f"{nom.upper()}:443")).json()
    assert h["principal"] is False and h["domaine"] == nom and h["rp_id"] == nom and h["espace"]["slug"] == "dom-hote"
    assert http.get("/v1/hote", headers=H("localhost:3000")).json()["principal"] is True
    # Un sous-domaine du domaine vérifié n'est PAS accepté pour autant.
    assert http.get("/v1/hote", headers=H(f"x.{nom}")).status_code == 421
    # Pas de création d'espace sur un domaine de client.
    r = http.post("/v1/comptes/inscription/options", json={"espace": "intrus", "nom": "I", "email": "i@exemple.com"}, headers=H(nom))
    assert r.status_code == 403


# ── Une session par domaine ─────────────────────────────────────────────────────
def test_sessions_isolees_par_domaine(http):
    pk, auth = inscrire(http, "dom-session")
    entreprise("dom-session")
    nom = "ops.session-essai.com"
    _activer(http, auth, pk, nom)
    pkd, auth_d = _arriver(http, auth, pk, nom)

    assert http.get("/v1/moi", headers=auth_d).status_code == 200
    # Le jeton du domaine ne vaut pas sur la console principale, ni sur un autre domaine activé.
    sans_hote = {"Authorization": auth_d["Authorization"]}
    assert http.get("/v1/moi", headers=sans_hote).status_code == 401
    assert http.get("/v1/moi", headers={**sans_hote, **H("localhost:3000")}).status_code == 401
    # Et inversement : la session principale ne vaut pas sur le domaine.
    assert http.get("/v1/moi", headers={**auth, **H(nom)}).status_code == 401
    # Connexion : la passkey du domaine n'ouvre rien sur la console principale ; la principale rien sur le domaine.
    r = _connexion(http, pkd)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "passkey_autre_domaine"
    r = _connexion(http, pk, nom)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "passkey_autre_domaine"
    # Chacune ouvre une session chez elle, et le cookie posé est limité à l'hôte (aucun attribut Domain).
    r = _connexion(http, pkd, nom)
    assert r.status_code == 200, r.text
    cookie = r.headers["set-cookie"].lower()
    assert "domain=" not in cookie and "samesite=strict" in cookie and "httponly" in cookie
    http.cookies.clear()
    assert _connexion(http, pk).status_code == 200
    http.cookies.clear()
    # Le compte d'un autre espace ne peut pas entrer sur ce domaine, même avec une passkey « du domaine ».
    _, auth_x = inscrire(http, "dom-session-x")
    intrus = Passkey(origine=f"https://{nom}", rp_id=nom)
    r = _connexion(http, intrus, nom)
    assert r.status_code == 401  # inconnue : jamais enregistrée
    # Une passkey de la console principale présentée pour une confirmation sur le domaine : refusée.
    o = http.post("/v1/confirmations/options", json={"but": "passkey.retrait", "cible": b64(pkd.id)}, headers=auth_d)
    assert o.json()["options"]["rpId"] == nom
    conf = {"defi_id": o.json()["defi_id"], "credential": pk.signer(de64(o.json()["options"]["challenge"]))}
    r = http.post(f"/v1/passkeys/{b64(pkd.id)}/retrait", json={"confirmation": conf}, headers=auth_d)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "passkey_autre_domaine", r.text
    assert http.get("/v1/moi", headers=auth_x).json()["espace"]["slug"] == "dom-session-x"


# ── Logo : SVG malveillant assaini, servi avec une CSP stricte ──────────────────
SVG_MALVEILLANT = b"""<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10" onload="alert(1)">
<script>alert(document.cookie)</script>
<style>@import url(https://evil.example/x.css);</style>
<foreignObject width="10" height="10"><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://evil.example"></iframe></foreignObject>
<a xlink:href="javascript:alert(1)"><rect width="10" height="10"/></a>
<image href="https://evil.example/p.png" width="1" height="1"/>
<use xlink:href="https://evil.example/s.svg#x"/>
<circle cx="5" cy="5" r="4" fill="url(https://evil.example/f)" onclick="alert(2)" style="fill:#7B8EFF"/>
<path d="M0 0L10 10" stroke="#fff" style="background:url(javascript:alert(3))"/>
<set attributeName="href" to="javascript:alert(4)"/>
</svg>"""


def test_logo_svg_malveillant_assaini(http):
    _, auth = inscrire(http, "dom-logo")
    entreprise("dom-logo")
    r = http.put("/v1/marque/logo", content=SVG_MALVEILLANT, headers={**auth, "Content-Type": "image/svg+xml"})
    assert r.status_code == 200, r.text
    retires = r.json()["retires"]
    for x in ("<script>", "<style>", "<foreignObject>", "<a>", "<image>", "<use>", "<set>", "onload=", "onclick="):
        assert x in retires, (x, retires)
    g = http.get("/v1/marque/logo", headers=auth)
    assert g.status_code == 200 and g.headers["content-type"].startswith("image/svg+xml")
    assert "default-src 'none'" in g.headers["content-security-policy"] and "sandbox" in g.headers["content-security-policy"]
    assert g.headers["x-content-type-options"] == "nosniff"
    corps = g.content.decode().lower()
    for interdit in ("script", "onload", "onclick", "javascript", "evil.example", "foreignobject", "iframe", "@import", "<a", "href"):
        assert interdit not in corps, (interdit, corps)
    assert "<circle" in corps and "fill:#7b8eff" in corps  # le dessin reste
    # Refus nets : DOCTYPE / entités, racine qui n'est pas un SVG, XML mal formé, mauvais type, trop gros.
    bombe = b'<?xml version="1.0"?><!DOCTYPE s [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]><svg xmlns="http://www.w3.org/2000/svg">&b;</svg>'
    assert http.put("/v1/marque/logo", content=bombe, headers={**auth, "Content-Type": "image/svg+xml"}).status_code == 422
    html = b'<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>'
    assert http.put("/v1/marque/logo", content=html, headers={**auth, "Content-Type": "image/svg+xml"}).status_code == 422
    assert http.put("/v1/marque/logo", content=b"<svg", headers={**auth, "Content-Type": "image/svg+xml"}).status_code == 422
    assert http.put("/v1/marque/logo", content=b"GIF89a....", headers={**auth, "Content-Type": "image/gif"}).status_code == 415
    gros = b'<svg xmlns="http://www.w3.org/2000/svg">' + b" " * (101 * 1024) + b"</svg>"
    assert http.put("/v1/marque/logo", content=gros, headers={**auth, "Content-Type": "image/svg+xml"}).status_code == 413
    # PNG : contrôlé (signature, dimensions ≤ 1024).
    import struct
    import zlib

    def png(lg, h):
        ihdr = struct.pack(">IIBBBBB", lg, h, 8, 2, 0, 0, 0)
        bloc = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))  # noqa: E731
        return b"\x89PNG\r\n\x1a\n" + bloc(b"IHDR", ihdr) + bloc(b"IDAT", zlib.compress(b"\x00" * (3 * lg + 1))) + bloc(b"IEND", b"")

    assert http.put("/v1/marque/logo", content=png(2048, 10), headers={**auth, "Content-Type": "image/png"}).status_code == 422
    assert http.put("/v1/marque/logo", content=b"\x89PNG faux", headers={**auth, "Content-Type": "image/png"}).status_code == 422
    r = http.put("/v1/marque/logo", content=png(64, 64), headers={**auth, "Content-Type": "image/png"})
    assert r.status_code == 200 and r.json()["marque"]["logo_type"] == "image/png"
    # Couleur : lisible sur le fond de la charte, sinon refusée ; nom borné.
    assert http.put("/v1/marque", json={"couleur": "#111111"}, headers=auth).json()["detail"]["code"] == "couleur_illisible"
    assert http.put("/v1/marque", json={"couleur": "rouge"}, headers=auth).status_code == 422
    assert http.put("/v1/marque", json={"nom": "x" * 41}, headers=auth).status_code == 422
    r = http.put("/v1/marque", json={"nom": "  Ops   Client ", "couleur": "#7b8eff"}, headers=auth)
    assert r.status_code == 200 and r.json()["marque"]["nom"] == "Ops Client" and r.json()["marque"]["couleur"] == "#7B8EFF"
    assert r.json()["marque"]["propulse_par"] == "Kantama"


# ── Formule : Entreprise seulement ; un retour ne coupe rien (domaine figé) ─────
def test_limite_de_formule(http):
    pk, auth = inscrire(http, "dom-formule")
    # Solo, puis Équipe : 402 sur le domaine et la marque.
    for f in ("solo", "equipe"):
        entreprise("dom-formule", f)
        r = http.post("/v1/domaine", json={"nom": "ops.formule-essai.com"}, headers=auth)
        assert r.status_code == 402 and r.json()["detail"]["code"] == "limite_formule" and r.json()["detail"]["ressource"] == "domaine"
        assert http.put("/v1/marque", json={"nom": "X"}, headers=auth).status_code == 402
        assert http.put("/v1/marque/logo", content=b'<svg xmlns="http://www.w3.org/2000/svg"/>', headers={**auth, "Content-Type": "image/svg+xml"}).status_code == 402
        assert http.get("/v1/domaine", headers=auth).json()["droit"] is False
    entreprise("dom-formule")
    nom = "ops.formule-essai.com"
    _activer(http, auth, pk, nom)
    assert http.put("/v1/marque", json={"nom": "Ops", "couleur": "#7B8EFF"}, headers=auth).status_code == 200
    pkd, auth_d = _arriver(http, auth, pk, nom)
    # Retour à Solo : rien n'est coupé. Le domaine est servi, on s'y connecte, la marque reste, figée.
    entreprise("dom-formule", "solo")
    assert http.get("/v1/hote", headers=H(nom)).json()["marque"]["nom"] == "Ops"
    assert http.get("/v1/moi", headers=auth_d).status_code == 200
    assert _connexion(http, pkd, nom).status_code == 200
    http.cookies.clear()
    v = http.get("/v1/domaine", headers=auth).json()
    assert v["fige"] is True and v["domaine"]["actif_le"] and v["marque"]["figee"] is True
    # Plus de changement…
    assert http.put("/v1/marque", json={"nom": "Autre"}, headers=auth).status_code == 402
    # … mais un nouvel appareil sur le domaine reste possible (ne bloquer personne), et retirer reste permis.
    _arriver(http, auth, pk, nom, "Second PC")
    assert http.delete("/v1/marque/logo", headers=auth).status_code == 200


# ── Bascule sans casse : ancienne passkey, ancien agent, ordre signé pour l'agent ─
@pytest.mark.asyncio
async def test_bascule_sans_casse(serveur, http):
    pk, auth = inscrire(http, "dom-bascule")
    entreprise("dom-bascule")
    # Un second appareil principal (core.rp.add se signe à deux appareils, comme une passkey).
    pk2 = Passkey()
    o = http.post("/v1/passkeys/options", json={"libelle": "Mac"}, headers=auth)
    assert http.post("/v1/passkeys/verifier", json={"defi_id": o.json()["defi_id"], "credential": pk2.creer(o.json()["options"])}, headers=auth).status_code == 201

    # Un agent récent (connaît core.rp.add) et un ancien (ne le connaît pas).
    recent = _enroler(http, auth)
    ws = await _ouvrir(serveur, recent)
    assert json.loads(await ws.recv())["type"] == "ready"
    decl = [*DECLARATIONS, RP_ADD, RP_REMOVE, TRUST_ADD]
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste("dom-recent", decl)}))
    ancien = _enroler(http, auth)
    ws2 = await _ouvrir(serveur, ancien)
    assert json.loads(await ws2.recv())["type"] == "ready"
    await ws2.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste("dom-ancien", DECLARATIONS)}))
    assert await _attendre(lambda: {"dom-recent", "dom-ancien"} <= {p["nom"] for p in http.get("/v1/projets", headers=auth).json()})

    nom = "ops.bascule-essai.com"
    act = _activer(http, auth, pk, nom)
    assert len(act["ordres"]) == 1 and act["ordres"][0]["agent"] == recent.id
    assert any(x["agent"] == ancien.id and "mettre à jour" in x["raison"] for x in act["sans_ordre"])
    o = http.get(f"/v1/ordres/{act['ordres'][0]['id']}", headers=auth).json()
    octets = json.loads(de64(o["octets"]))
    assert octets["action"] == "core.rp.add" and octets["params"] == {"rp_id": nom, "origins": f"https://{nom}"}
    # Le central ne fait rien partir seul : rien n'est transmis sans deux signatures.
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(ws.recv(), 0.5)
    for p in (pk, pk2):
        r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": p.signer(de64(o["defi"]))}, headers=auth)
        assert r.status_code == 200, r.text
    m = json.loads(await asyncio.wait_for(ws.recv(), 5))
    assert m["type"] == "order" and len(m["envelope"]["approvals"]) == 2

    # Arrivée sur le domaine : nouvelle passkey (RP ID du domaine).
    pkd, auth_d = _arriver(http, auth, pk, nom)
    # Ancienne passkey, ancien agent : un ordre se prépare et se signe depuis la console principale, comme avant.
    prep = http.post(
        "/v1/ordres/preparation", json={"projet": "dom-ancien", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    assert prep.status_code == 201, prep.text
    r = http.post(f"/v1/ordres/{prep.json()['id']}/approbations", json={"credential": pk.signer(de64(prep.json()["defi"]))}, headers=auth)
    assert r.status_code == 200 and r.json()["statut"] in ("waiting", "sent"), r.text
    m2 = json.loads(await asyncio.wait_for(ws2.recv(), 5))
    assert m2["type"] == "order"
    # Depuis le domaine, sur l'agent qui n'a pas (encore) accepté le domaine : le central ne transmet pas une
    # signature que l'agent refuserait.
    prep = http.post(
        "/v1/ordres/preparation", json={"projet": "dom-recent", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth_d
    )
    assert prep.status_code == 201, prep.text
    o_rp = http.get(f"/v1/ordres/{prep.json()['id']}", headers=auth_d).json()
    assert o_rp["rp_id"] == nom
    r = http.post(f"/v1/ordres/{prep.json()['id']}/approbations", json={"credential": pkd.signer(de64(prep.json()["defi"]))}, headers=auth_d)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "domaine_inconnu_de_l_agent", r.text
    # La passkey du domaine ne part qu'aux agents qui ont accepté le domaine (core.trust.add {rp_id}).
    dif = http.post(f"/v1/passkeys/{b64(pkd.id)}/diffusion", headers=auth_d).json()
    assert dif["ordres"] == [] and any("n'accepte pas encore" in x["raison"] for x in dif["sans_ordre"])
    # L'agent a exécuté core.rp.add : son inventaire l'annonce (informatif ; la garantie est chez lui).
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "manifest": _manifeste("dom-recent", decl),
                "trust": {"keys": [], "members": [], "relying_parties": [{"rp_id": nom, "origins": [f"https://{nom}"]}]},
            }
        )
    )
    assert await _attendre(
        lambda: http.get("/v1/domaine", headers=auth).json()["agents"][0]["connait"] or any(a["connait"] for a in http.get("/v1/domaine", headers=auth).json()["agents"])
    )
    dif = http.post(f"/v1/passkeys/{b64(pkd.id)}/diffusion", headers=auth_d).json()
    assert len(dif["ordres"]) == 1
    t = http.get(f"/v1/ordres/{dif['ordres'][0]['id']}", headers=auth).json()
    assert json.loads(de64(t["octets"]))["params"]["rp_id"] == nom
    r = http.post(f"/v1/ordres/{prep.json()['id']}/approbations", json={"credential": pkd.signer(de64(prep.json()["defi"]))}, headers=auth_d)
    assert r.status_code == 200, r.text
    # La politique remise à l'enrôlement d'un NOUVEL agent reste la principale, sans les passkeys du domaine.
    nouveau = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    nouveau.id = http.post("/v1/agents/enrolement", json=nouveau.enrolement(code)).json()["agent_id"]
    assert http.post(f"/v1/agents/{nouveau.id}/approbation", json={"fingerprint": nouveau.empreinte}, headers=auth).status_code == 200
    etat = http.get(f"/v1/agents/enrolement/{nouveau.id}", headers=nouveau.entetes_etat()).json()
    assert etat["policy"]["rp_id"] == "localhost" and f"https://{nom}" not in etat["policy"]["origins"]
    assert b64(pkd.id) not in [k["id"] for k in etat["trust"]["keys"]] and b64(pk.id) in [k["id"] for k in etat["trust"]["keys"]]
    # Retrait du domaine : core.rp.remove préparé pour l'agent qui l'avait accepté ; sessions du domaine fermées.
    r = http.request("DELETE", "/v1/domaine", json={"confirmation": _confirmer(http, auth, pk, "domaine.retrait", nom)}, headers=auth)
    assert r.status_code == 200, r.text
    assert (
        len(r.json()["ordres"]) == 1
        and json.loads(de64(http.get(f"/v1/ordres/{r.json()['ordres'][0]['id']}", headers=auth).json()["octets"]))["action"] == "core.rp.remove"
    )
    assert http.get("/v1/hote", headers=H(nom)).status_code == 421
    assert http.get("/v1/moi", headers=auth).status_code == 200  # la console principale n'a pas bougé
    await ws.close()
    await ws2.close()
