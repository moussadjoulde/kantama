"""App mobile (planche v8, écrans M:) côté central : liaison du téléphone par ticket (usage unique, expiration,
liée à l'utilisateur, journal chaîné), origine Android native, notifications Expo contre un serveur FACTICE
local (jamais le vrai service ; jamais le contenu d'un ordre), refus et signalement d'un ordre, suspension
et réactivation d'une passkey. docs/protocole-central-agent.md §32 à §35."""

from __future__ import annotations

import base64
import hashlib
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
from conftest import ORIGINE_ANDROID, inscrire
from test_ecrans_a import _ajouter, _confirmer, _id
from test_ordres import _projet_pret

from kantama_central import routes_mobile
from kantama_central.config import controler_origine, origine_android, reglages
from outils import RP_ID, Passkey, b64, de64


# ── Serveur factice de l'API Expo Push ──────────────────────────────────────
class FacticeExpo:
    """Reçoit les envois comme https://exp.host/--/api/v2/push/send ; répond un ticket par message.
    Les jetons listés dans `inconnus` reçoivent « DeviceNotRegistered »."""

    def __init__(self):
        self.recus: list[dict] = []
        self.entetes: list[dict] = []
        self.inconnus: set[str] = set()
        f = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                corps = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                f.entetes.append(dict(self.headers))
                f.recus.extend(corps)
                tickets = [
                    {"status": "error", "message": "inconnu", "details": {"error": "DeviceNotRegistered"}} if m["to"] in f.inconnus else {"status": "ok", "id": "t"}
                    for m in corps
                ]
                rep = json.dumps({"data": tickets}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(rep)))
                self.end_headers()
                self.wfile.write(rep)

            def log_message(self, *a):
                pass

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}/--/api/v2/push/send"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def attendre(self, n: int, delai: float = 15.0) -> list[dict]:  # plafond large : machine chargée, la condition décide
        fin = time.time() + delai
        while time.time() < fin and len(self.recus) < n:
            time.sleep(0.05)
        return self.recus


@pytest.fixture
def expo():
    f = FacticeExpo()
    ancienne = reglages().push_url
    reglages().push_url = f.url
    yield f
    reglages().push_url = ancienne
    f.srv.shutdown()


# ── Le téléphone, tel que l'app le fait (passkey native Android : origine apk-key-hash) ─
def _lier(http, auth_console, pc: Passkey, libelle="Pixel 9 · empreinte", plateforme="android") -> tuple[Passkey, dict, dict]:
    li = http.post("/v1/liaisons", headers=auth_console)
    assert li.status_code == 201, li.text
    li = li.json()
    with httpx.Client(base_url=http.base_url) as tel:  # aucun cookie : le téléphone n'a pas de session
        sc = tel.post("/v1/liaisons/scan", json={"ticket": li["ticket"], "libelle": libelle, "plateforme": plateforme})
        assert sc.status_code == 200, sc.text
        sc = sc.json()
        assert http.get(f"/v1/liaisons/{li['id']}", headers=auth_console).json()["code"] == sc["code"]  # même code des deux côtés
        conf = _confirmer(http, auth_console, pc, "liaison.approbation", li["id"])
        assert http.post(f"/v1/liaisons/{li['id']}/approbation", json={"confirmation": conf}, headers=auth_console).status_code == 200
        e = tel.post("/v1/liaisons/telephone/etat", json={"secret": sc["secret"]}).json()
        assert e["etat"] == "approuvee" and e["inscription"]["options"]["rp"]["id"] == RP_ID
        pk = Passkey(origine=ORIGINE_ANDROID if plateforme == "android" else "http://localhost:3000")
        v = tel.post(
            "/v1/liaisons/telephone/verifier", json={"secret": sc["secret"], "defi_id": e["inscription"]["defi_id"], "credential": pk.creer(e["inscription"]["options"])}
        )
        assert v.status_code == 201, v.text
    return pk, {"Authorization": f"Bearer {v.json()['jeton']}"}, li


def test_origines_admises():
    assert controler_origine("https://kantama.kaloumshop.example") is None and controler_origine("http://localhost:3100") is None
    assert controler_origine(ORIGINE_ANDROID) is None
    for mauvaise in ("http://kantama.exemple.com", "https://exemple.com/chemin", "android:apk-key-hash:AAAA", "android:apk-key-hash:" + "A" * 42 + "=", "*", "ios:app"):
        assert controler_origine(mauvaise), mauvaise
    hexa = ":".join(f"{x:02X}" for x in range(32))
    assert origine_android(hexa) == "android:apk-key-hash:" + base64.urlsafe_b64encode(bytes(range(32))).rstrip(b"=").decode()
    with pytest.raises(ValueError):
        origine_android("AB:CD")


def test_liaison_complete_et_politique_des_agents(http):
    pc, auth = inscrire(http, "mobile-liaison")
    tel, auth_tel, li = _lier(http, auth, pc)
    moi = http.get("/v1/moi", headers=auth_tel)
    assert moi.status_code == 200 and moi.json()["espace"]["slug"] == "mobile-liaison"
    pks = http.get("/v1/passkeys", headers=auth_tel).json()
    # Ordre de création strict, même pour deux passkeys créées dans la même seconde (rang des passkeys, 2026-11-17).
    assert [p["libelle"] for p in pks] == ["PC HP", "Pixel 9 · empreinte"] and [p["cet_appareil"] for p in pks] == [False, True]
    vue = http.get(f"/v1/liaisons/{li['id']}", headers=auth).json()
    assert vue["etat"] == "terminee" and vue["passkey"] == _id(tel)[:16] and vue["approuvee_par"] == "PC HP"
    # Le téléphone ouvre ensuite ses sessions avec SA passkey (origine Android déclarée au central).
    o = http.post("/v1/session/options").json()
    assert http.post("/v1/session/verifier", json={"defi_id": o["defi_id"], "credential": tel.signer(de64(o["options"]["challenge"]))}).status_code == 200
    # Journal chaîné intact, avec chaque étape.
    j = http.get("/v1/journal?derniers=20", headers=auth).json()
    types = [e["type"] for e in j]
    for t in ("liaison.creee", "liaison.scannee", "liaison.approuvee", "passkey.ajoutee"):
        assert t in types, t
    assert next(e for e in j if e["type"] == "passkey.ajoutee" and e["data"]["libelle"] == "Pixel 9 · empreinte")["data"]["via"].startswith("liaison du téléphone")
    assert not any(li["ticket"] in json.dumps(e) for e in j), "le ticket ne doit jamais entrer au journal"
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    # La politique remise aux agents porte l'origine de l'app : l'agent pourra vérifier ses signatures.
    from outils import AgentFactice

    a = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    a.id = http.post("/v1/agents/enrolement", json=a.enrolement(code)).json()["agent_id"]
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte}, headers=auth).status_code == 200
    etat = http.get(f"/v1/agents/enrolement/{a.id}", headers=a.entetes_etat()).json()
    assert ORIGINE_ANDROID in etat["policy"]["origins"] and etat["policy"]["rp_id"] == RP_ID
    assert any(k["id"] == _id(tel) for k in etat["trust"]["keys"])


def test_ticket_usage_unique_expiration_et_cloisonnement(http):
    pc, auth = inscrire(http, "mobile-ticket")
    _, auth_autre = inscrire(http, "mobile-ticket-b")
    li = http.post("/v1/liaisons", headers=auth).json()
    assert li["qr"].startswith("kantama://lier?c=") and li["qr"].endswith("&t=" + li["ticket"]) and li["expire_le"] - li["cree_le"] == 300
    assert http.get(f"/v1/liaisons/{li['id']}", headers=auth).json()["code"] is None  # rien avant le scan
    with httpx.Client(base_url=http.base_url) as tel:
        assert tel.post("/v1/liaisons/scan", json={"ticket": "AAAA-BBBB-CCCC", "libelle": "x", "plateforme": "ios"}).status_code == 404
        # La saisie à la main tolère casse et tirets.
        sc = tel.post("/v1/liaisons/scan", json={"ticket": li["ticket"].lower().replace("-", " "), "libelle": "iPhone", "plateforme": "ios"})
        assert sc.status_code == 200
        secret = sc.json()["secret"]
        # Usage unique : une photo du QR ne sert plus à rien.
        assert tel.post("/v1/liaisons/scan", json={"ticket": li["ticket"], "libelle": "Intrus", "plateforme": "ios"}).status_code == 409
        # Lié à l'utilisateur : un autre espace ne voit ni n'approuve cette liaison.
        assert http.get(f"/v1/liaisons/{li['id']}", headers=auth_autre).status_code == 404
        assert http.post(f"/v1/liaisons/{li['id']}/approbation", json={}, headers=auth_autre).status_code == 404
        # Rien avant l'approbation par passkey ; une approbation sans passkey est refusée.
        assert "inscription" not in tel.post("/v1/liaisons/telephone/etat", json={"secret": secret}).json()
        assert tel.post("/v1/liaisons/telephone/verifier", json={"secret": secret, "defi_id": "x", "credential": {}}).status_code == 409
        assert http.post(f"/v1/liaisons/{li['id']}/approbation", json={}, headers=auth).status_code == 422
        mauvais = _confirmer(http, auth, pc, "liaison.approbation", "lia_autre")
        assert http.post(f"/v1/liaisons/{li['id']}/approbation", json={"confirmation": mauvais}, headers=auth).status_code == 403
        assert tel.post("/v1/liaisons/telephone/etat", json={"secret": "faux"}).status_code == 401
        # Refusée dans la console : le téléphone le lit, et ne peut plus rien.
        assert http.post(f"/v1/liaisons/{li['id']}/refus", headers=auth).status_code == 200
        assert tel.post("/v1/liaisons/telephone/etat", json={"secret": secret}).json()["etat"] == "refusee"
        # Expiration : un ticket échu est refusé.
        li2 = http.post("/v1/liaisons", headers=auth).json()
        _vieillir(li2["id"])
        assert tel.post("/v1/liaisons/scan", json={"ticket": li2["ticket"], "libelle": "x", "plateforme": "ios"}).status_code == 404
        assert http.get(f"/v1/liaisons/{li2['id']}", headers=auth).json()["etat"] == "expiree"
        # Anti-force brute : au-delà de la limite par adresse et par quart d'heure, 429.
        routes_mobile._ESSAIS.clear()
        ancienne, reglages().liaison_essais_min = reglages().liaison_essais_min, 3
        try:
            codes = [tel.post("/v1/liaisons/scan", json={"ticket": f"AAAA-BBBB-CCC{i}", "libelle": "x", "plateforme": "ios"}).status_code for i in range(4)]
            assert codes == [404, 404, 404, 429]
        finally:
            reglages().liaison_essais_min = ancienne
            routes_mobile._ESSAIS.clear()
    j = http.get("/v1/journal?derniers=30", headers=auth).json()
    assert {"liaison.creee", "liaison.scannee", "liaison.refusee"} <= {e["type"] for e in j}
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True


def _vieillir(liaison_id: str) -> None:
    """Fait échoir un ticket, par une connexion à part (jamais le moteur du serveur d'essai)."""
    import asyncio
    import os

    from sqlalchemy import update
    from sqlalchemy.ext.asyncio import create_async_engine

    from kantama_central.modeles import Liaison

    async def f():
        m = create_async_engine(os.environ["KANTAMA_BASE_URL"])
        async with m.begin() as c:
            await c.execute(update(Liaison).where(Liaison.id == liaison_id).values(expire_le=int(time.time()) - 1))
        await m.dispose()

    asyncio.run(f())


@pytest.mark.asyncio
async def test_notifications_sans_contenu_d_ordre(serveur, http, expo):
    pc, auth, a, ws = await _projet_pret(serveur, http, "mobile-push")
    tel, auth_tel, _ = _lier(http, auth, pc)
    # Une session ouverte par code de secours ou un jeton malformé n'enregistrent rien.
    assert http.put("/v1/notifications/appareil", json={"jeton": "pas-un-jeton", "plateforme": "android"}, headers=auth_tel).status_code == 422
    jeton = "ExponentPushToken[essai-kantama-0001]"
    assert http.put("/v1/notifications/appareil", json={"jeton": jeton, "plateforme": "android"}, headers=auth_tel).status_code == 200
    assert http.get("/v1/notifications/appareil", headers=auth_tel).json()["actives"] is True
    o = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "escrow.release", "params": {"delivery_id": 4242, "motif": "livraison confirmée"}},
        headers=auth,
    ).json()
    m = expo.attendre(1)
    assert len(m) == 1 and m[0]["to"] == jeton and m[0]["data"] == {"genre": "ordre", "id": o["id"]} and m[0]["categoryId"] == "ordre"
    brut = json.dumps(m[0], ensure_ascii=False)
    # Jamais le contenu signé : ni action, ni projet, ni environnement, ni paramètre, ni octets.
    for interdit in ("escrow", "séquestre", "kaloum-shop", "production", "4242", "livraison", o["octets"][:20], a.empreinte):
        assert interdit not in brut, interdit
    assert "Authorization" not in expo.entetes[0]  # pas de jeton d'accès Expo réglé
    # Une alerte qui s'ouvre prévient aussi le téléphone (texte fixe) : 3 échecs de suite d'une sonde.
    for _ in range(3):
        sonde = {"key": "api_core", "service": "api_core", "env": "production", "kind": "http", "target": "t", "ok": False, "error": "délai"}
        await ws.send(json.dumps({"type": "probes", "at": int(time.time()), "interval": 30, "results": [sonde]}))
    m = expo.attendre(2)
    assert m[1]["data"]["genre"] == "alerte" and "api_core" not in json.dumps(m[1], ensure_ascii=False)
    # Jeton déclaré inconnu par le service : oublié.
    expo.inconnus.add(jeton)
    http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    expo.attendre(3)
    for _ in range(50):
        if not http.get("/v1/notifications/appareil", headers=auth_tel).json()["actives"]:
            break
        time.sleep(0.05)
    assert http.get("/v1/notifications/appareil", headers=auth_tel).json()["actives"] is False
    # Désactivé : rien ne part.
    n = len(expo.recus)
    http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    time.sleep(0.5)
    assert len(expo.recus) == n
    await ws.close()


@pytest.mark.asyncio
async def test_refus_signalement_suspension_et_reactivation(serveur, http, expo):
    pc, auth, a, ws = await _projet_pret(serveur, http, "mobile-signaler")
    mac = _ajouter(http, auth, "MacBook Pro")
    tel, auth_tel, _ = _lier(http, auth, pc)
    assert http.put("/v1/notifications/appareil", json={"jeton": "ExponentPushToken[essai-kantama-0002]", "plateforme": "android"}, headers=auth_tel).status_code == 200

    # Refus simple : l'ordre ne peut plus être signé, rien n'est suspendu.
    o = http.post(
        "/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    ).json()
    r = http.post(f"/v1/ordres/{o['id']}/refus", json={}, headers=auth_tel)
    assert r.status_code == 200 and r.json()["statut"] == "abandoned" and r.json()["refus"]["par"] == "Pixel 9 · empreinte" and r.json()["suspendues"] == []
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pc.signer(de64(o["defi"]))}, headers=auth).status_code == 409
    assert http.post(f"/v1/ordres/{o['id']}/refus", json={}, headers=auth_tel).status_code == 409

    # Signalé SANS suspendre (interrupteur coupé) : alerte, mais le Mac qui a signé reste actif.
    o = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "escrow.release", "params": {"delivery_id": 41, "motif": "x"}},
        headers=auth,
    ).json()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": mac.signer(de64(o["defi"]))}, headers=auth).status_code == 200
    r = http.post(f"/v1/ordres/{o['id']}/refus", json={"signaler": True, "suspendre": False}, headers=auth_tel)
    assert r.status_code == 200 and r.json()["suspendues"] == [] and r.json()["alerte"] and r.json()["bloc"] > 0
    assert not {p["libelle"]: p for p in http.get("/v1/passkeys", headers=auth_tel).json()}["MacBook Pro"]["suspendue_le"]

    # « Je n'ai pas demandé cela » : le PC a signé 1 sur 2, le téléphone signale.
    o = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "escrow.release", "params": {"delivery_id": 42, "motif": "x"}},
        headers=auth,
    ).json()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pc.signer(de64(o["defi"]))}, headers=auth).status_code == 200
    # Le PC a aussi signé (1 sur 2) un autre ordre, encore en brouillon.
    x = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "escrow.release", "params": {"delivery_id": 43, "motif": "x"}},
        headers=auth,
    ).json()
    assert http.post(f"/v1/ordres/{x['id']}/approbations", json={"credential": pc.signer(de64(x["defi"]))}, headers=auth).status_code == 200
    n = len(expo.attendre(4))
    r = http.post(f"/v1/ordres/{o['id']}/refus", json={"signaler": True, "remarque": "Je n'étais pas devant l'ordinateur."}, headers=auth_tel)
    assert r.status_code == 200, r.text
    v = r.json()
    assert v["statut"] == "abandoned" and v["refus"]["signale"] is True and v["proprietaire"] == "Ibrahima D."
    assert v["suspendues"] == [{"passkey": _id(pc)[:16], "libelle": "PC HP"}] and v["alerte"]
    # La passkey du PC est suspendue : sa session est fermée, elle n'ouvre plus de session, ne signe plus, ne confirme plus.
    assert http.get("/v1/moi", headers=auth).status_code == 401
    so = http.post("/v1/session/options").json()
    assert http.post("/v1/session/verifier", json={"defi_id": so["defi_id"], "credential": pc.signer(de64(so["options"]["challenge"]))}).status_code == 403
    o2 = http.post(
        "/v1/ordres/preparation",
        json={"projet": "kaloum-shop", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}},
        headers=auth_tel,
    ).json()
    assert http.post(f"/v1/ordres/{o2['id']}/approbations", json={"credential": pc.signer(de64(o2["defi"]))}, headers=auth_tel).status_code == 403
    pks = {p["libelle"]: p for p in http.get("/v1/passkeys", headers=auth_tel).json()}
    assert pks["PC HP"]["suspendue_le"] and not pks["MacBook Pro"]["suspendue_le"]
    # Révision de D97 (2026-11-17) : la signature déjà posée par le PC sur l'autre ordre n'est plus relayée ; le Mac signe
    # et l'ordre attend encore un second appareil (avant : 2 sur 2, transmis à l'agent avec la signature du PC).
    rx = http.post(f"/v1/ordres/{x['id']}/approbations", json={"credential": mac.signer(de64(x["defi"]))}, headers=auth_tel)
    assert rx.status_code == 200 and rx.json()["statut"] == "draft" and rx.json()["signees"] == 1, rx.text
    # L'alerte « panne » est ouverte et part au téléphone (texte fixe).
    al = http.get("/v1/alertes", headers=auth_tel).json()["alertes"]
    assert any(x["id"] == v["alerte"] and x["regle"] == "signalement" and x["gravite"] == "panne" and "PC HP" in x["detail"] for x in al)
    m = expo.attendre(n + 1)
    assert any(x["data"] == {"genre": "signalement", "id": v["alerte"]} for x in m[n:])
    # Réactivation : deux appareils DISTINCTS autres que le PC (Mac + téléphone), jamais le PC lui-même.
    assert (
        http.post(
            f"/v1/passkeys/{_id(pc)}/reactivation", json={"confirmation": _confirmer(http, auth_tel, pc, "passkey.reactivation", _id(pc))}, headers=auth_tel
        ).status_code
        == 403
    )
    r1 = http.post(f"/v1/passkeys/{_id(pc)}/reactivation", json={"confirmation": _confirmer(http, auth_tel, tel, "passkey.reactivation", _id(pc))}, headers=auth_tel)
    assert r1.status_code == 200 and r1.json()["reactivee"] is False and r1.json()["demande"]["requises"] == 2
    again = http.post(f"/v1/passkeys/{_id(pc)}/reactivation", json={"confirmation": _confirmer(http, auth_tel, tel, "passkey.reactivation", _id(pc))}, headers=auth_tel)
    assert again.status_code == 409
    r2 = http.post(f"/v1/passkeys/{_id(pc)}/reactivation", json={"confirmation": _confirmer(http, auth_tel, mac, "passkey.reactivation", _id(pc))}, headers=auth_tel)
    assert r2.status_code == 200 and r2.json()["reactivee"] is True
    so = http.post("/v1/session/options").json()
    assert http.post("/v1/session/verifier", json={"defi_id": so["defi_id"], "credential": pc.signer(de64(so["options"]["challenge"]))}).status_code == 200
    types = [e["type"] for e in http.get("/v1/journal?derniers=40", headers=auth_tel).json()]
    for t in ("ordre.refuse", "passkey.suspendue", "ordre.signale", "alerte.ouverte", "passkey.reactivee"):
        assert t in types, t
    assert http.get("/v1/journal/verification", headers=auth_tel).json()["intact"] is True
    await ws.close()


def test_vecteurs_partages_avec_le_telephone():
    """Défi, sceau et nombre de l'ordre : le central (Python), la console et l'app (TypeScript) calculent
    les mêmes valeurs sur les mêmes octets (spec/vecteurs/ordre-v1.json, relu par mobile/lib/*.test.ts)."""
    import pathlib

    from kantama_central.routes_ordres import defi_ordre

    v = json.loads((pathlib.Path(__file__).resolve().parents[2] / "spec" / "vecteurs" / "ordre-v1.json").read_text(encoding="utf-8"))
    for x in v["ordres"]:
        octets = de64(x["octets"])
        assert b64(defi_ordre(octets)) == x["defi"]
        h = hashlib.sha256(json.loads(octets)["id"].encode()).digest()
        assert format((h[0] << 8) | h[1], "016b") == x["sceau"]
        n = hashlib.sha256(("kantama/nombre/v1:" + json.loads(octets)["id"]).encode()).digest()
        assert 10 + n[0] % 90 == x["nombre"]
