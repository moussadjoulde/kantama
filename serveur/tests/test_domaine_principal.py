"""Changement de domaine principal (kantama.kaloumshop.example → kantama.app) sans perdre l'accès.

Vrai central, vraie base, agents factices. Le principal change EN COURS d'essai (réglages relus) : l'essai remet tout en
place à la fin (passkeys et sessions rattachées à l'ancien domaine, principal mémorisé), pour les essais suivants."""

import asyncio
import json
import os

import pytest
from conftest import inscrire
from test_connexion import _attendre, _ouvrir
from test_cycle import _enroler, _manifeste, sql
from test_domaine import RP_ADD, RP_REMOVE, TRUST_ADD, H
from test_equipe import _confirmer
from test_ordres import DECLARATIONS

from outils import Passkey, b64, de64

ANCIEN = "localhost"
NOUVEAU = "kantama-nouveau.test"
ORIGINE_NOUVEAU = f"https://{NOUVEAU}"


def _changer_principal(rp_id: str, origines: list[str], anciens: list[dict]) -> None:
    from kantama_central.config import reglages

    os.environ["KANTAMA_RP_ID"] = rp_id
    os.environ["KANTAMA_ORIGINES"] = json.dumps(origines)
    os.environ["KANTAMA_RP_ANCIENS"] = json.dumps(anciens)
    reglages.cache_clear()


def _connexion(http, pk: Passkey, hote: str):
    o = http.post("/v1/session/options", headers=H(hote))
    assert o.status_code == 200, o.text
    return http.post("/v1/session/verifier", json={"defi_id": o.json()["defi_id"], "credential": pk.signer(de64(o.json()["options"]["challenge"]))}, headers=H(hote))


def _auth(http, r, hote: str) -> dict:
    assert r.status_code == 200, r.text
    jeton = r.cookies["kantama_session"]
    http.cookies.clear()
    return {"Authorization": f"Bearer {jeton}", **H(hote)}


@pytest.mark.asyncio
async def test_changement_de_domaine_principal(serveur, http):
    from kantama_central import domaines

    avant = {k: os.environ.get(k) for k in ("KANTAMA_RP_ID", "KANTAMA_ORIGINES", "KANTAMA_RP_ANCIENS")}
    pk, auth = inscrire(http, "dp-transition")
    sql("UPDATE espaces SET formule = 'entreprise' WHERE slug = 'dp-transition'")
    pk2 = Passkey()
    o = http.post("/v1/passkeys/options", json={"libelle": "Mac"}, headers=auth)
    assert http.post("/v1/passkeys/verifier", json={"defi_id": o.json()["defi_id"], "credential": pk2.creer(o.json()["options"])}, headers=auth).status_code == 201
    agent = _enroler(http, auth)
    ws = await _ouvrir(serveur, agent)
    assert json.loads(await ws.recv())["type"] == "ready"
    decl = [*DECLARATIONS, RP_ADD, RP_REMOVE, TRUST_ADD]
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste("dp-projet", decl)}))
    assert await _attendre(lambda: "dp-projet" in {p["nom"] for p in http.get("/v1/projets", headers=auth).json()})
    try:
        # ── Bascule : nouveau principal, l'ancien reste servi ─────────────────────────────────────────
        _changer_principal(NOUVEAU, [ORIGINE_NOUVEAU], [{"rp_id": ANCIEN, "origines": ["http://localhost:3000"]}])
        a = http.get("/v1/domaine-principal/annonce", headers=H(ANCIEN))
        assert a.status_code == 200 and a.json()["ancien"] is True and a.json()["principal"] == NOUVEAU, a.text
        assert http.get("/v1/domaine-principal/annonce", headers=H(NOUVEAU)).json()["ancien"] is False
        # Les passkeys existantes sont rattachées à l'ancien domaine : elles entrent sur l'ancien hôte seulement.
        assert (
            sql(
                "SELECT count(*) FROM passkeys p JOIN utilisateurs u ON u.id = p.utilisateur_id JOIN espaces e ON e.id = u.espace_id "
                "WHERE e.slug = 'dp-transition' AND p.rp_id = $1",
                ANCIEN,
            )[0][0]
            == 2
        )
        r = _connexion(http, pk, NOUVEAU)
        assert r.status_code == 403 and r.json()["detail"]["code"] == "passkey_autre_domaine", r.text
        http.cookies.clear()
        auth_ancien = _auth(http, _connexion(http, pk, ANCIEN), ANCIEN)
        assert http.get("/v1/moi", headers=auth_ancien).status_code == 200
        # L'agent garde l'ancien comme domaine épinglé ; le nouveau n'est pas encore accepté.
        e = http.get("/v1/domaine-principal", headers=auth_ancien).json()
        assert e["ici_ancien"] is True and e["agents"][0]["domaine_epingle"] == ANCIEN and e["agents"][0]["accepte"] is False
        assert {x["domaine"] for x in e["passkeys"]} == {ANCIEN}

        # ── core.rp.add {nouveau} : préparé par le central, rien ne part sans deux appareils ─────────────
        prep = http.post("/v1/domaine-principal/agents", headers=auth_ancien)
        assert prep.status_code == 200 and len(prep.json()["ordres"]) == 1, prep.text
        o = http.get(f"/v1/ordres/{prep.json()['ordres'][0]['id']}", headers=auth_ancien).json()
        octets = json.loads(de64(o["octets"]))
        assert octets["action"] == "core.rp.add" and octets["params"] == {"rp_id": NOUVEAU, "origins": ORIGINE_NOUVEAU}
        r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth_ancien)
        assert r.status_code == 200 and r.json()["statut"] not in ("sent",), r.text
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ws.recv(), 0.5)
        r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk2.signer(de64(o["defi"]))}, headers=auth_ancien)
        assert r.status_code == 200, r.text
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        assert m["type"] == "order" and len(m["envelope"]["approvals"]) == 2
        # Préparé deux fois : le même ordre, pas un second.
        assert [x["id"] for x in http.post("/v1/domaine-principal/agents", headers=auth_ancien).json()["ordres"]] == [o["id"]]

        # ── Arrivée sur le nouveau domaine : passkey du NOUVEAU RP ─────────────────────────────────────
        r = http.post(
            "/v1/domaine-principal/arrivee", json={"confirmation": _confirmer(http, auth_ancien, pk, "domaine_principal.arrivee", NOUVEAU)}, headers=auth_ancien
        )
        assert r.status_code == 200, r.text
        assert r.json()["url"].startswith(f"{ORIGINE_NOUVEAU}/demenagement#t=")
        ticket = r.json()["url"].split("#t=", 1)[1]
        assert http.post("/v1/domaine-principal/arrivee/options", json={"ticket": ticket}, headers=H(ANCIEN)).status_code == 403
        op = http.post("/v1/domaine-principal/arrivee/options", json={"ticket": ticket, "libelle": "PC (nouveau)"}, headers=H(NOUVEAU))
        assert op.status_code == 200 and op.json()["options"]["rp"]["id"] == NOUVEAU, op.text
        assert http.post("/v1/domaine-principal/arrivee/options", json={"ticket": ticket}, headers=H(NOUVEAU)).status_code == 404  # usage unique
        pkn = Passkey(origine=ORIGINE_NOUVEAU, rp_id=NOUVEAU)
        v = http.post("/v1/domaine-principal/arrivee/verifier", json={"defi_id": op.json()["defi_id"], "credential": pkn.creer(op.json()["options"])}, headers=H(NOUVEAU))
        assert v.status_code == 201 and v.json()["passkey"]["domaine"] == NOUVEAU, v.text
        auth_nouveau = {"Authorization": f"Bearer {v.cookies['kantama_session']}", **H(NOUVEAU)}
        http.cookies.clear()
        assert sql("SELECT rp_id FROM passkeys WHERE id = $1", b64(pkn.id))[0][0] is None  # principal (nouveau)
        # La nouvelle passkey se connecte sur le nouvel hôte, pas sur l'ancien.
        assert _connexion(http, pkn, NOUVEAU).status_code == 200
        http.cookies.clear()
        assert _connexion(http, pkn, ANCIEN).status_code == 403
        http.cookies.clear()

        # ── Relais : une signature du nouveau domaine ne part pas vers un agent qui ne l'annonce pas ─────
        prep = http.post(
            "/v1/ordres/preparation",
            json={"projet": "dp-projet", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}},
            headers=auth_nouveau,
        )
        assert prep.status_code == 201, prep.text
        r = http.post(f"/v1/ordres/{prep.json()['id']}/approbations", json={"credential": pkn.signer(de64(prep.json()["defi"]))}, headers=auth_nouveau)
        assert r.status_code == 409 and r.json()["detail"]["code"] == "domaine_inconnu_de_l_agent", r.text
        dif = http.post(f"/v1/passkeys/{b64(pkn.id)}/diffusion", headers=auth_nouveau).json()
        assert dif["ordres"] == [] and any("n'accepte pas encore" in x["raison"] for x in dif["sans_ordre"])
        # L'agent a exécuté core.rp.add : il l'annonce. La diffusion porte alors rp_id = nouveau domaine.
        await ws.send(
            json.dumps(
                {
                    "type": "inventory",
                    "services": [],
                    "manifest": _manifeste("dp-projet", decl),
                    "trust": {"keys": [], "members": [], "relying_parties": [{"rp_id": NOUVEAU, "origins": [ORIGINE_NOUVEAU]}]},
                }
            )
        )
        assert await _attendre(lambda: http.get("/v1/domaine-principal", headers=auth_nouveau).json()["agents"][0]["accepte"])
        # Comme la page « Changement de domaine » : l'identifiant vient de SA liste, et le bouton est cliqué depuis
        # l'ancienne adresse (un identifiant tronqué y donnait « Passkey inconnue »).
        listee = next(x for x in http.get("/v1/domaine-principal", headers=auth_ancien).json()["passkeys"] if x["domaine"] == NOUVEAU)
        assert listee["id"] == b64(pkn.id)
        r = http.post(f"/v1/passkeys/{listee['id']}/diffusion", headers=auth_ancien)
        assert r.status_code == 200 and len(r.json()["ordres"]) == 1, r.text
        http.post(f"/v1/ordres/{r.json()['ordres'][0]['id']}/abandon", headers=auth_ancien)
        dif = http.post(f"/v1/passkeys/{b64(pkn.id)}/diffusion", headers=auth_nouveau).json()
        assert len(dif["ordres"]) == 1, dif
        t = http.get(f"/v1/ordres/{dif['ordres'][0]['id']}", headers=auth_nouveau).json()
        assert json.loads(de64(t["octets"]))["params"]["rp_id"] == NOUVEAU
        # Une passkey de l'ancien domaine (domaine épinglé de l'agent) se diffuse SANS rp_id.
        dif_ancien = http.post(f"/v1/passkeys/{b64(pk2.id)}/diffusion", headers=auth_ancien).json()
        assert len(dif_ancien["ordres"]) == 1
        t2 = http.get(f"/v1/ordres/{dif_ancien['ordres'][0]['id']}", headers=auth_ancien).json()
        assert "rp_id" not in json.loads(de64(t2["octets"]))["params"]

        # ── Fin de transition : l'ancien hôte n'est plus servi ─────────────────────────────────────────
        _changer_principal(NOUVEAU, [ORIGINE_NOUVEAU], [])
        r = http.get("/v1/domaine-principal/annonce", headers=H(ANCIEN))
        assert r.status_code == 421, r.text
        assert http.get("/v1/moi", headers=auth_nouveau).status_code == 200
    finally:
        await ws.close()
        for k, v in avant.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        from kantama_central.config import reglages

        reglages.cache_clear()
        # Remise en place pour les essais suivants (le principal redevient « localhost »).
        sql("UPDATE passkeys SET rp_id = NULL WHERE rp_id = $1", ANCIEN)
        sql("UPDATE sessions SET hote = NULL WHERE hote = $1", ANCIEN)
        sql("UPDATE agents SET rp_principal = $1 WHERE rp_principal IS NOT NULL", ANCIEN)
        sql("UPDATE reglages_plateforme SET valeur = $1::jsonb WHERE cle = 'rp_principal'", json.dumps({"rp_id": ANCIEN}))
        domaines._synchronise = ANCIEN
