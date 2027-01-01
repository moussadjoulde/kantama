"""Lot N4 : notifications sortantes (§56, D334 à D341) — canaux Telegram, Slack, Discord et webhook générique, adresse
chiffrée jamais rendue, texte fixe sans détail, filtres, débit, formule. Faux services locaux (conftest : FAUX_CANAUX)."""

import asyncio
import hashlib
import hmac
import time

import asyncpg
import pytest
from conftest import BASE_TEST, FAUX_CANAUX
from test_connexion import _attendre
from test_surveillance import _mesures, _projet, _sonde

from kantama_central import canaux

JETON = "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0"


def _recus(prefixe):
    return [x for x in FAUX_CANAUX.recus if x["chemin"].startswith(prefixe)]


async def _sql(q, *a):
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    try:
        return await c.fetch(q, *a)
    finally:
        await c.close()


def test_texte_fixe_et_debit():
    a = {"id": "alr_1", "projet": "demo", "titre": "demo · api ne répond plus", "detail": "token=sk_live_secret", "gravite": "panne"}
    t = canaux.texte("alerte.ouverte", a)
    assert t.startswith("[panne · ouverte] demo · api ne répond plus") and "sk_live" not in t and "/alertes" in t
    assert "3 alertes non envoyées" in canaux.texte("alerte.resolue", a, 3)
    assert all(canaux.admettre("cnl_debit", 100.0 + i) for i in range(10)) and not canaux.admettre("cnl_debit", 110.0)
    assert canaux._retenues["cnl_debit"] == 1 and canaux.admettre("cnl_debit", 161.0)


@pytest.mark.asyncio
async def test_canaux_de_bout_en_bout(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "canaux")
    v = http.get("/v1/canaux", headers=auth).json()
    assert v["canaux"] == [] and v["limite"] == 1 and v["chiffrement"] is True and v["gestionnaire"] is True
    # Adresses refusées : jeton Telegram mal formé, webhook Slack hors de hooks.slack.com, projet inconnu.
    assert http.post("/v1/canaux", json={"type": "telegram", "libelle": "x", "jeton": "abc", "chat": "42"}, headers=auth).status_code == 422
    r = http.post("/v1/canaux", json={"type": "slack", "libelle": "x", "url": "https://exemple.com/services/x"}, headers=auth)
    assert r.status_code == 422 and r.json()["detail"]["champ"] == "url"
    r = http.post("/v1/canaux", json={"type": "telegram", "libelle": "x", "jeton": JETON, "chat": "42", "projets": ["inconnu"]}, headers=auth)
    assert r.status_code == 422
    # Telegram : créé ; l'adresse n'est jamais rendue, seulement masquée ; chiffrée en base.
    r = http.post("/v1/canaux", json={"type": "telegram", "libelle": "Astreinte", "jeton": JETON, "chat": "-100123", "gravite_min": "panne"}, headers=auth)
    assert r.status_code == 201, r.text
    tg = r.json()["canal"]
    assert tg["cible"] == "bot …saw0 · discussion -100123" and JETON not in str(http.get("/v1/canaux", headers=auth).json())
    ligne = (await _sql("SELECT cible FROM canaux WHERE id = $1", tg["id"]))[0]
    assert JETON.encode() not in bytes(ligne["cible"])
    # Solo : un canal au plus (402) ; Équipe : cinq.
    r = http.post("/v1/canaux", json={"type": "discord", "libelle": "x", "url": f"{FAUX_CANAUX.url}/api/webhooks/1/x"}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "canaux_notification"
    await _sql("UPDATE espaces SET formule = 'equipe' WHERE slug = 'canaux'")
    r = http.post(
        "/v1/canaux", json={"type": "discord", "libelle": "Équipe", "url": f"{FAUX_CANAUX.url}/api/webhooks/1/jeton-discord", "gravite_min": "alerte"}, headers=auth
    )
    assert r.status_code == 201
    dc = r.json()["canal"]
    r = http.post(
        "/v1/canaux",
        json={"type": "webhook", "libelle": "Outil interne", "url": f"{FAUX_CANAUX.url}/interne", "gravite_min": "alerte", "projets": ["demo"]},
        headers=auth,
    )
    assert r.status_code == 201 and r.json()["secret"].startswith("whsec_")
    secret = r.json()["secret"]
    assert "secret" not in str(http.get("/v1/canaux", headers=auth).json()["canaux"])
    # Essai : message fixe.
    assert http.post(f"/v1/canaux/{tg['id']}/essai", headers=auth).json()["ok"] is True
    assert _recus(f"/bot{JETON}/sendMessage")[-1]["json"]["text"].startswith("[essai]")

    # Une sonde en panne : l'alerte (panne) part sur les trois canaux, au texte fixe, sans le détail (message d'erreur).
    avant = len(FAUX_CANAUX.recus)
    for _ in range(3):
        await ws.send(_mesures(_sonde(False, erreur="connexion refusée token=sk_live_x")))
    assert await _attendre(lambda: len(FAUX_CANAUX.recus) >= avant + 3, 100)
    nouveaux = FAUX_CANAUX.recus[avant:]
    tg_msg = next(x for x in nouveaux if x["chemin"].startswith("/bot"))["json"]
    assert tg_msg["chat_id"] == "-100123" and tg_msg["text"].startswith("[panne · ouverte] demo · api ne répond plus") and "sk_live" not in str(nouveaux)
    discord = next(x for x in nouveaux if x["chemin"].startswith("/api/webhooks/"))["json"]
    assert discord["allowed_mentions"] == {"parse": []} and discord["content"].startswith("[panne")
    interne = next(x for x in nouveaux if x["chemin"] == "/interne")
    t, v1 = (p.split("=", 1)[1] for p in interne["entetes"]["Kantama-Signature"].split(","))
    assert hmac.compare_digest(v1, hmac.new(secret.encode(), t.encode() + b"." + interne["corps"], hashlib.sha256).hexdigest())
    assert "detail" not in interne["json"]["alerte"]
    # Filtres : Discord en pause ; Telegram ne reçoit que les pannes ; la résolution part (resolues par défaut).
    assert http.put(f"/v1/canaux/{dc['id']}", json={"actif": False}, headers=auth).json()["canal"]["actif"] is False
    avant = len(FAUX_CANAUX.recus)
    await ws.send(_mesures(_sonde(True)))
    assert await _attendre(lambda: len(FAUX_CANAUX.recus) >= avant + 2, 100)
    await asyncio.sleep(0.5)
    nouveaux = FAUX_CANAUX.recus[avant:]
    assert not any(x["chemin"].startswith("/api/webhooks/") for x in nouveaux)
    assert any("[panne · résolue]" in (x["json"] or {}).get("text", "") for x in nouveaux)
    # Service en erreur : le canal le dit.
    FAUX_CANAUX.statut = 500
    try:
        assert http.post(f"/v1/canaux/{tg['id']}/essai", headers=auth).json() == {"ok": False, "erreur": "réponse 500"}
    finally:
        FAUX_CANAUX.statut = 200
    c = next(x for x in http.get("/v1/canaux", headers=auth).json()["canaux"] if x["id"] == tg["id"])
    assert c["dernier_ok"] is False and c["derniere_erreur"] == "réponse 500"
    # Retrait, journal.
    assert len(http.delete(f"/v1/canaux/{dc['id']}", headers=auth).json()["canaux"]) == 2
    types = [e["type"] for e in http.get("/v1/journal?derniers=200", headers=auth).json()]
    assert {"canal.cree", "canal.modifie", "canal.essai", "canal.retire"} <= set(types)
    assert int(time.time()) > 0
    await ws.close()


def test_httpx_ne_journalise_pas_les_adresses():
    """L'adresse de l'API Telegram contient le jeton du bot : httpx (qui journalise chaque requête en INFO, adresse
    comprise) doit rester muet, même si un autre module met le niveau global à INFO."""
    import logging

    import kantama_central.app  # noqa: F401  (pose les niveaux à l'import)

    logging.getLogger().setLevel(logging.INFO)
    for nom in ("httpx", "httpcore"):
        assert not logging.getLogger(nom).isEnabledFor(logging.INFO), nom


def test_raison_refus_lisible_sans_secret():
    """La console montre la raison du service (« chat not found »), jamais le jeton ni la discussion."""
    from kantama_central.canaux import raison_refus

    jeton = "9246034641:AAFt-faux-jeton"
    assert raison_refus(400, '{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}') == "réponse 400 : Bad Request: chat not found"
    assert jeton not in raison_refus(401, '{"description":"Unauthorized for bot ' + jeton + '"}', [jeton, "-1944806217"])
    assert raison_refus(404, '{"message": "Unknown Webhook", "code": 10015}') == "réponse 404 : Unknown Webhook"
    assert raison_refus(403, "invalid_token") == "réponse 403 : invalid_token"
    assert raison_refus(502, "<html><body>Bad gateway</body></html>") == "réponse 502"
    assert raison_refus(500, "") == "réponse 500"
    assert len(raison_refus(400, '{"description":"' + "x" * 500 + '"}')) <= len("réponse 400 : ") + 160
