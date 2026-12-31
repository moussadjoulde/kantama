"""Lot 2 : la console prépare l'ordre, chaque passkey le signe, le central relaie au niveau atteint."""

import asyncio
import hashlib
import json
import threading

import httpx
import pytest
from conftest import inscrire
from test_connexion import _agent_approuve, _attendre, _ouvrir

from kantama_central.parametres import ParametreInvalide, valider
from outils import Passkey, b64, de64

DECLARATIONS = [
    {
        "id": "core.service.restart",
        "label": "Redémarrer un service",
        "level": "single",
        "environments": ["staging", "production"],
        "params": [{"name": "service", "type": "choice", "required": True, "choices": ["api_core", "api_payment"]}],
    },
    {
        "id": "escrow.release",
        "label": "Libérer un séquestre",
        "level": "double",
        "environments": ["production"],
        "params": [{"name": "delivery_id", "type": "int", "required": True, "min": 1}, {"name": "motif", "type": "string", "required": True, "max_length": 80}],
    },
    {
        "id": "payments.reconcile",
        "label": "Rapprocher un paiement",
        "level": "single",
        "environments": ["production"],
        "params": [{"name": "reference", "type": "string", "required": True, "pattern": "PAY-[0-9]{6}"}],
    },
]


def _manifeste():
    return {
        "project": "kaloum-shop",
        "label": "KALOUM-SHOP",
        "sha256": "ab" * 32,
        "environments": ["staging", "production"],
        "actions": [d["id"] for d in DECLARATIONS],
        "declarations": DECLARATIONS,
    }


async def _projet_pret(serveur, http, espace):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()  # ready
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste()}))
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return pk, auth, a, ws


def _second_appareil(http, auth):
    second = Passkey()
    o = http.post("/v1/passkeys/options", json={"libelle": "iPhone"}, headers=auth).json()
    assert http.post("/v1/passkeys/verifier", json={"defi_id": o["defi_id"], "credential": second.creer(o["options"])}, headers=auth).status_code == 201
    return second


# ── Validation des paramètres (sans serveur) ───────────────────────────────
def test_parametres_types_et_bornes():
    esc = DECLARATIONS[1]
    assert valider(esc, {"delivery_id": "42", "motif": "litige clos"}) == {"delivery_id": 42, "motif": "litige clos"}
    for mauvais, champ in (
        ({"delivery_id": 0, "motif": "x"}, "delivery_id"),
        ({"delivery_id": "4x", "motif": "x"}, "delivery_id"),
        ({"delivery_id": True, "motif": "x"}, "delivery_id"),
        ({"delivery_id": 3}, "motif"),
        ({"delivery_id": 3, "motif": "a\nb"}, "motif"),
        ({"delivery_id": 3, "motif": "x" * 81}, "motif"),
        ({"delivery_id": 3, "motif": "x", "autre": 1}, "autre"),
    ):
        with pytest.raises(ParametreInvalide) as e:
            valider(esc, mauvais)
        assert e.value.nom == champ
    rec = DECLARATIONS[2]
    assert valider(rec, {"reference": "PAY-123456"})
    with pytest.raises(ParametreInvalide):  # le motif est ancré aux deux bouts
        valider(rec, {"reference": "PAY-123456; rm -rf /"})
    with pytest.raises(ParametreInvalide):
        valider(DECLARATIONS[0], {"service": "db"})


# ── Parcours HTTP + WebSocket ──────────────────────────────────────────────
@pytest.mark.asyncio
async def test_projet_genere_depuis_le_manifeste(serveur, http):
    _, auth, a, ws = await _projet_pret(serveur, http, "projet-genere")
    liste = http.get("/v1/projets", headers=auth).json()
    assert liste[0]["nom"] == "kaloum-shop" and liste[0]["libelle"] == "KALOUM-SHOP" and liste[0]["actions"] == 3
    p = http.get("/v1/projets/kaloum-shop", headers=auth).json()
    assert p["environnements"] == ["staging", "production"] and p["agent"]["empreinte"] == a.empreinte
    assert {d["id"]: d["level"] for d in p["actions"]}["escrow.release"] == "double"
    assert http.get("/v1/projets/inconnu", headers=auth).status_code == 404
    await ws.close()


@pytest.mark.asyncio
async def test_preparation_signature_simple_et_relais(serveur, http):
    pk, auth, a, ws = await _projet_pret(serveur, http, "signature-simple")
    r = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    assert r.status_code == 201, r.text
    o = r.json()
    octets = de64(o["octets"])
    contenu = json.loads(octets)
    # Le défi est celui que l'agent recalculera : SHA-256(domaine ‖ 0 ‖ octets exacts).
    assert de64(o["defi"]) == hashlib.sha256(b"kantama/ordre/v1\x00" + octets).digest()
    assert contenu["agent"] == a.empreinte and contenu["params"] == {"service": "api_core"} and contenu["expires_at"] - contenu["issued_at"] == 300
    assert o["statut"] == "draft" and o["requises"] == 1 and o["declaration"]["label"] == "Redémarrer un service"
    assert [x["id"] for x in http.get("/v1/ordres?statut=draft", headers=auth).json()] == [o["id"]]

    r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth)
    assert r.status_code == 200, r.text
    assert r.json()["statut"] == "sent" and r.json()["signee_par_moi"] is True
    recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
    assert recu["type"] == "order" and de64(recu["envelope"]["order"]) == octets  # octets inchangés
    ap = recu["envelope"]["approvals"]
    assert len(ap) == 1 and set(ap[0]) == {"credential_id", "authenticator_data", "client_data_json", "signature"}

    await ws.send(json.dumps(a.recu(octets, "accepted")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "accepted")
    # Plus rien à signer : l'ordre est clos.
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).status_code == 409
    types = [e["type"] for e in http.get("/v1/journal", headers=auth).json()]
    assert types.index("ordre.prepare") < types.index("ordre.signe") < types.index("ordre.recu") < types.index("ordre.transmis")
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()


@pytest.mark.asyncio
async def test_double_signature_exige_deux_appareils(serveur, http):
    pk, auth, a, ws = await _projet_pret(serveur, http, "deux-signatures")
    second = _second_appareil(http, auth)
    o = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "escrow.release", "params": {"delivery_id": 9, "motif": "livraison confirmée"}},
        headers=auth,
    ).json()
    defi = de64(o["defi"])
    r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(defi)}, headers=auth)
    assert r.json()["statut"] == "draft" and r.json()["signees"] == 1 and r.json()["requises"] == 2
    # Le même appareil ne compte pas deux fois.
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(defi)}, headers=auth).status_code == 409
    r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": second.signer(defi)}, headers=auth)
    assert r.json()["statut"] == "sent"
    recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
    assert [x["credential_id"] for x in recu["envelope"]["approvals"]] == [b64(pk.id), b64(second.id)]
    await ws.close()


@pytest.mark.asyncio
async def test_refus_avant_signature(serveur, http):
    pk, auth, _, ws = await _projet_pret(serveur, http, "refus-preparation")

    def preparer(**kw):
        return http.post(
            "/v1/ordres/preparation",
            json={"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}, **kw},
            headers=auth,
        )

    assert preparer(action="db.drop").status_code == 422  # hors liste fermée
    assert preparer(env="dev").status_code == 422
    assert preparer(action="escrow.release", env="staging", params={"delivery_id": 1, "motif": "x"}).status_code == 422  # pas autorisée en staging
    r = preparer(action="payments.reconcile", params={"reference": "PAY-12; ls"})
    assert r.status_code == 422 and r.json()["detail"]["champ"] == "reference"
    assert preparer(projet="inconnu").status_code == 404

    # Une signature sur d'autres octets (ou un autre défi) est refusée.
    o = preparer().json()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(b"\x00" * 32)}, headers=auth).status_code == 401
    # Abandon : plus signable ensuite.
    assert http.post(f"/v1/ordres/{o['id']}/abandon", headers=auth).json()["statut"] == "abandoned"
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).status_code == 409
    # Un autre espace ne voit pas l'ordre.
    _, autre = inscrire(http, "voisin-ordres")
    assert http.get(f"/v1/ordres/{o['id']}", headers=autre).status_code == 404
    assert http.post(f"/v1/ordres/{o['id']}/abandon", headers=autre).status_code == 404
    await ws.close()


@pytest.mark.asyncio
async def test_passkey_d_un_autre_espace_refusee(serveur, http):
    _, auth, _, ws = await _projet_pret(serveur, http, "passkey-etrangere")
    etrangere, _ = inscrire(http, "espace-etranger")
    o = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "staging", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    ).json()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": etrangere.signer(de64(o["defi"]))}, headers=auth).status_code == 403
    await ws.close()


@pytest.mark.asyncio
async def test_brouillon_expire(serveur, http):
    pk, auth, _, ws = await _projet_pret(serveur, http, "brouillon-expire")
    o = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "staging", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    ).json()
    from sqlalchemy import update
    from sqlalchemy.ext.asyncio import create_async_engine

    from kantama_central.config import reglages
    from kantama_central.modeles import Ordre

    m = create_async_engine(reglages().base_url)  # moteur propre au test : celui du serveur vit dans une autre boucle
    async with m.begin() as c:
        await c.execute(update(Ordre).where(Ordre.id == o["id"]).values(expire_le=1))
    await m.dispose()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).status_code == 410
    assert http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "expired"
    await ws.close()


def test_flux_en_direct(serveur, http):
    _, auth = inscrire(http, "flux-direct")
    lignes: list[str] = []

    def lire():
        with httpx.Client(base_url=f"http://{serveur}", timeout=10) as c, c.stream("GET", "/v1/flux?apres=0", headers=auth) as r:
            assert r.headers["content-type"].startswith("text/event-stream")
            for ligne in r.iter_lines():
                lignes.append(ligne)
                if sum(1 for x in lignes if x.startswith("data:")) >= 2:
                    return

    t = threading.Thread(target=lire, daemon=True)
    t.start()
    http.post("/v1/agents/codes", headers=auth)  # un événement de plus que « espace.cree »
    t.join(timeout=8)
    donnees = [json.loads(x[5:]) for x in lignes if x.startswith("data:")]
    assert [d["type"] for d in donnees][:1] == ["espace.cree"] and len(donnees) == 2
    assert donnees[0]["seq"] < donnees[1]["seq"]
    # (client neuf : celui des tests garde le cookie de session posé à l'inscription)
    assert httpx.get(f"http://{serveur}/v1/flux", timeout=5).status_code == 401


@pytest.mark.asyncio
async def test_flux_signale_chaque_inventaire(serveur, http):
    """L'agent envoie son inventaire APRÈS le résultat d'une exécution (il relit git et docker, plus ou
    moins vite) : la console doit l'apprendre par le flux, pas en devinant un délai. Chaque inventaire
    reçu après l'ouverture du flux y passe (« event: inventaire », sans « id: »), commité avant d'être
    signalé, et seulement dans l'espace de l'agent."""
    pk, auth, a, ws = await _projet_pret(serveur, http, "flux-inventaire")
    _, auth_autre = inscrire(http, "flux-inventaire-autre")
    lignes: list[str] = []
    autres: list[str] = []

    async def lire(entetes, sortie, attendus, pret):
        async with httpx.AsyncClient(base_url=f"http://{serveur}", timeout=30) as c, c.stream("GET", "/v1/flux", headers=entetes) as r:
            evenement = None
            async for ligne in r.aiter_lines():
                if ligne.startswith("retry:"):
                    pret.set()  # le flux a noté son point de départ : ce qui suit lui sera signalé
                elif ligne == "":
                    evenement = None  # fin d'un événement SSE : le suivant (journal, avec « id: » en tête) repart de zéro
                elif ligne.startswith("event:"):
                    evenement = ligne[6:].strip()
                elif ligne.startswith("data:") and evenement == "inventaire":
                    sortie.append(ligne[5:])
                    if len(sortie) >= attendus:
                        return
                elif ligne.startswith("id:") and evenement == "inventaire":
                    raise AssertionError("un inventaire ne prend pas de rang du journal")

    pret_lecteur, pret_voisin = asyncio.Event(), asyncio.Event()
    lecteur = asyncio.create_task(lire(auth, lignes, 2, pret_lecteur))
    voisin = asyncio.create_task(lire(auth_autre, autres, 1, pret_voisin))
    # Flux ouverts (et non « au bout de 1,2 s » : sur une machine chargée, le flux note son point de départ
    # plus tard, et des inventaires envoyés avant lui ne lui sont jamais signalés). Celui de _projet_pret,
    # antérieur, n'est pas rejoué.
    await asyncio.wait_for(asyncio.gather(pret_lecteur.wait(), pret_voisin.wait()), timeout=20)
    previsus = [{"service": "web", "online": [{"branch": "essai", "slug": "essai"}]}]
    for n in (1, 2):
        await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste(), "previews": previsus[: n - 1]}))
    await asyncio.wait_for(lecteur, timeout=15)
    recus = [json.loads(x) for x in lignes]
    assert [x["projet"] for x in recus] == ["kaloum-shop", "kaloum-shop"] and all(x["agent"] == a.id for x in recus)
    assert recus[0]["rang"] < recus[1]["rang"]
    # Signalé après le commit : la relecture qui suit voit déjà le dernier inventaire.
    assert http.get("/v1/projets/kaloum-shop", headers=auth).json()["previsualisations"] == previsus
    await asyncio.sleep(1.2)
    assert not voisin.done() and autres == []  # un autre espace n'en sait rien
    voisin.cancel()
    await ws.close()


def test_flux_reprend_apres_last_event_id(serveur, http):
    _, auth = inscrire(http, "flux-reprise")  # 1 espace.cree, 2 passkey.ajoutee
    http.post("/v1/agents/codes", headers=auth)  # 3 agent.code_cree
    with httpx.Client(base_url=f"http://{serveur}", timeout=10) as c, c.stream("GET", "/v1/flux", headers={**auth, "Last-Event-ID": "2"}) as r:
        for ligne in r.iter_lines():
            if ligne.startswith("data:"):
                ev = json.loads(ligne[5:])
                assert ev["seq"] == 3 and ev["type"] == "agent.code_cree" and len(ev["empreinte"]) == 64
                break
