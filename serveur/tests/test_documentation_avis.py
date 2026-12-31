"""Documentation publique : avis « utile ? » et signalements (sans session, sans donnée personnelle), back-office."""

from __future__ import annotations

import asyncio
import os

import pytest
from conftest import inscrire

from outils import de64

OP = "doc-operateur@exemple.com"


@pytest.fixture
def operateur_doc(serveur, http):
    from kantama_central.config import reglages

    avant = os.environ.get("KANTAMA_OPERATEURS")
    os.environ["KANTAMA_OPERATEURS"] = f'["{OP}"]'
    reglages.cache_clear()
    pk, auth = inscrire(http, "doc-op", OP)
    yield pk, auth
    if avant is None:
        os.environ.pop("KANTAMA_OPERATEURS", None)
    else:
        os.environ["KANTAMA_OPERATEURS"] = avant
    reglages.cache_clear()


def _confirmation(http, auth, pk, geste, cible):
    o = http.post("/v1/operateur/confirmations/options", json={"geste": geste, "cible": cible}, headers=auth)
    assert o.status_code == 200, o.text
    return {"defi_id": o.json()["defi_id"], "credential": pk.signer(de64(o.json()["options"]["challenge"]))}


def _colonnes(table: str) -> set[str]:
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import create_async_engine

    from kantama_central.config import reglages

    async def lire():
        m = create_async_engine(reglages().base_url)  # moteur à part : celui du serveur vit dans sa propre boucle
        try:
            async with m.connect() as c:
                r = await c.execute(text("select column_name from information_schema.columns where table_name = :t"), {"t": table})
                return {x[0] for x in r}
        finally:
            await m.dispose()

    return asyncio.run(lire())


def test_avis(serveur, http):
    url = "/v1/public/documentation/avis"
    assert http.post(url, json={"page": "cli-kantama", "utile": True}).status_code == 204
    assert http.post(url, json={"page": "", "utile": False}).status_code == 204  # accueil de la documentation
    for mauvais in ({"page": "../etc", "utile": True}, {"page": "A B", "utile": True}, {"page": "cli"}, {"page": "x", "utile": True, "empreinte": "court"}):
        assert http.post(url, json=mauvais).status_code == 422, mauvais
    # Même navigateur, même page : un seul vote gardé, sans erreur pour le visiteur.
    e = "a" * 32
    assert http.post(url, json={"page": "concepts", "utile": True, "empreinte": e}).status_code == 204
    assert http.post(url, json={"page": "concepts", "utile": False, "empreinte": e}).status_code == 204
    # Aucune donnée personnelle dans la table.
    assert _colonnes("avis_documentation") == {"id", "page", "utile", "empreinte", "cree_le"}


def test_avis_limiteur(serveur, http):
    url = "/v1/public/documentation/avis"
    codes = [http.post(url, json={"page": "glossaire", "utile": True}).status_code for _ in range(31)]
    assert codes[:30] == [204] * 30 and codes[30] == 429


def test_signalement(serveur, http):
    url = "/v1/public/documentation/signalement"
    assert http.post(url, json={"page": "cli-kantama", "message": "trop court"[:5]}).status_code == 422
    assert http.post(url, json={"page": "cli-kantama", "message": "Il manque l'option --port.", "contact": "pas-une-adresse"}).status_code == 422
    r = http.post(url, json={"page": "cli-kantama", "message": "Il manque l'option --port dans le tableau.", "contact": "lecteur@exemple.com"})
    assert r.status_code == 201 and r.json()["id"].startswith("sgd")
    assert http.post(url, json={"page": "", "message": "Une coquille sur l'accueil de la doc."}).status_code == 201
    codes = [http.post(url, json={"page": "x", "message": "Encore un signalement."}).status_code for _ in range(4)]
    assert codes[:3] == [201, 201, 201] and codes[3] == 429  # 5 par heure et par adresse
    assert _colonnes("signalements_documentation") == {"id", "page", "message", "contact", "cree_le", "traite_le", "traite_par"}


def test_back_office(serveur, http, operateur_doc):
    pk, op = operateur_doc
    from kantama_central import documentation_avis

    documentation_avis._ESSAIS.clear()
    http.post("/v1/public/documentation/avis", json={"page": "kantama-yaml", "utile": False})
    http.post("/v1/public/documentation/avis", json={"page": "kantama-yaml", "utile": True})
    s = http.post("/v1/public/documentation/signalement", json={"page": "kantama-yaml", "message": "L'exemple de backups est faux."}).json()["id"]

    _, client = inscrire(http, "doc-client")
    assert http.get("/v1/operateur/documentation", headers=client).status_code == 404  # pas opérateur
    v = http.get("/v1/operateur/documentation", headers=op).json()
    p = next(x for x in v["pages"] if x["page"] == "kantama-yaml")
    assert p["j30"]["oui"] >= 1 and p["j30"]["non"] >= 1 and p["url"].endswith("/kantama-yaml")
    sg = next(x for x in v["signalements"] if x["id"] == s)
    assert sg["etat"] == "a_traiter" and v["a_traiter"] >= 1

    url = f"/v1/operateur/documentation/signalements/{s}/etat"
    assert http.post(url, json={"traite": True}, headers=op).status_code == 428  # sans passkey
    r = http.post(url, json={"traite": True, "confirmation": _confirmation(http, op, pk, "signalement_doc", s)}, headers=op)
    assert r.status_code == 200 and r.json()["etat"] == "traite"
    r = http.post(url, json={"traite": False, "confirmation": _confirmation(http, op, pk, "signalement_doc", s)}, headers=op)
    assert r.json()["etat"] == "a_traiter"

    # Support : lit, ne traite pas (le compte existe avant d'être ajouté à l'équipe).
    pk_s, sup = inscrire(http, "doc-support", "doc-support@exemple.com")
    r = http.post(
        "/v1/operateur/operateurs",
        json={"email": "doc-support@exemple.com", "role": "support", "confirmation": _confirmation(http, op, pk, "operateurs", "doc-support@exemple.com")},
        headers=op,
    )
    assert r.status_code in (200, 201), r.text
    assert http.get("/v1/operateur/documentation", headers=sup).status_code == 200
    assert http.post(url, json={"traite": True}, headers=sup).status_code == 403
