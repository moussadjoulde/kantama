"""Un vrai serveur (uvicorn) sur une base de test dédiée, partagé par la session de tests."""

from __future__ import annotations

import asyncio
import json
import os
import socket
import threading
import time

import httpx
import pytest

# KANTAMA_ESSAI=a1 : base propre à un essai (plusieurs agents peuvent tester en parallèle).
SUFFIXE = os.environ.get("KANTAMA_ESSAI", "")
BASE_TEST = "kantama_test" + (f"_{SUFFIXE}" if SUFFIXE else "")
os.environ["KANTAMA_BASE_URL"] = f"postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/{BASE_TEST}"
# App mobile : origine d'une assertion faite par l'app Android NATIVE (SHA-256 du certificat d'essai).
ORIGINE_ANDROID = "android:apk-key-hash:" + "S2FudGFtYS1lc3NhaS1jZXJ0aWZpY2F0LWFuZHJvaWQ"
os.environ["KANTAMA_ORIGINES"] = f'["http://localhost:3000", "{ORIGINE_ANDROID}"]'
# Notifications : jamais le vrai service Expo dans un essai (les essais qui en ont besoin lèvent un factice local).
os.environ["KANTAMA_PUSH_URL"] = "http://127.0.0.1:9/push-desactive-dans-les-essais"
os.environ["KANTAMA_BATTEMENT_S"] = "15"
# Offre payante (kantama.app) : les formules, l'essai et la facturation sont essayés ; tests/test_offre_libre.py
# essaie le défaut des centraux auto-hébergés.
os.environ["KANTAMA_OFFRE"] = "payante"
# Lot 5 : règles de surveillance accélérées pour les essais ; webhooks vers 127.0.0.1 autorisés.
os.environ["KANTAMA_MUET_S"] = "4"
os.environ["KANTAMA_SURVEILLANCE_S"] = "1"
# Lot M : la passe périodique des budgets ne tourne pas dans les essais (horloge injectée : budgets.evaluer(t)).
os.environ["KANTAMA_BUDGETS_S"] = "0"
os.environ["KANTAMA_WEBHOOK_RESEAU_LOCAL"] = "true"
# §67 : sondes extérieures vers un faux site local (127.0.0.1) ; la boucle mesure ce qui est dû toutes les secondes.
os.environ["KANTAMA_SONDES_EXT_RESEAU_LOCAL"] = "true"
os.environ["KANTAMA_SONDES_EXT_S"] = "1"
os.environ["KANTAMA_WEBHOOK_ESSAIS"] = "[0.2, 0.4]"
os.environ["KANTAMA_WEBHOOK_DELAI_S"] = "2"
# Lot 5 : erreurs au format Sentry, seuils abaissés pour les essais.
os.environ["KANTAMA_ERREUR_RECRUDESCENCE"] = "5"
os.environ["KANTAMA_ERREUR_DEBIT_MIN"] = "40"
# Lot 6 : serveur MCP, limites abaissées pour les essais.
os.environ["KANTAMA_MCP_PREPARATIONS_MIN"] = "4"
os.environ["KANTAMA_MCP_BROUILLONS_MAX"] = "3"
# Lot E : la vérification du domaine fait une VRAIE requête DNS, mais vers un faux serveur local (jamais un DNS
# public). Il est lancé ici pour que son port soit connu avant le central.
import importlib.util as _iu  # noqa: E402
import pathlib as _pl  # noqa: E402

_spec = _iu.spec_from_file_location("faux_dns", _pl.Path(__file__).resolve().parent.parent / "outils" / "faux_dns.py")
faux_dns = _iu.module_from_spec(_spec)
_spec.loader.exec_module(faux_dns)
FAUX_DNS = faux_dns.FauxDNS().demarrer()
os.environ["KANTAMA_DNS_SERVEURS"] = '["127.0.0.1"]'
os.environ["KANTAMA_DNS_PORT"] = str(FAUX_DNS.port)
os.environ["KANTAMA_DNS_DELAI_S"] = "2"
# Lot F : SSO contre un FAUX fournisseur OIDC local (jamais un vrai), clés générées à la volée ; secret client
# chiffré par une clé d'essai tirée au hasard.
_spec_oidc = _iu.spec_from_file_location("faux_oidc", _pl.Path(__file__).resolve().parent.parent / "outils" / "faux_oidc.py")
faux_oidc = _iu.module_from_spec(_spec_oidc)
_spec_oidc.loader.exec_module(faux_oidc)
FAUX_OIDC = faux_oidc.FauxOIDC().demarrer()
import base64 as _b64  # noqa: E402
import secrets as _secrets  # noqa: E402

os.environ["KANTAMA_SSO_CLE"] = _b64.urlsafe_b64encode(_secrets.token_bytes(32)).rstrip(b"=").decode()
os.environ["KANTAMA_SSO_HTTP_LOCAL"] = "true"
os.environ["KANTAMA_SSO_JWKS_MIN_S"] = "0"
# Lot N4 : canaux de notification vers de FAUX Telegram, Slack et Discord locaux ; clé de chiffrement d'essai.
_spec_canaux = _iu.spec_from_file_location("faux_canaux", _pl.Path(__file__).resolve().parent.parent / "outils" / "faux_canaux.py")
faux_canaux = _iu.module_from_spec(_spec_canaux)
_spec_canaux.loader.exec_module(faux_canaux)
FAUX_CANAUX = faux_canaux.FauxCanaux().demarrer()
os.environ["KANTAMA_CANAUX_CLE"] = _b64.urlsafe_b64encode(_secrets.token_bytes(32)).rstrip(b"=").decode()
os.environ["KANTAMA_CANAUX_ESSAIS"] = json.dumps({k: FAUX_CANAUX.url for k in ("telegram", "slack", "discord")})


async def _preparer_base() -> None:
    import asyncpg

    admin = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await admin.execute(f"DROP DATABASE IF EXISTS {BASE_TEST} WITH (FORCE)")
    await admin.execute(f"CREATE DATABASE {BASE_TEST}")
    await admin.close()
    from sqlalchemy.ext.asyncio import create_async_engine

    from kantama_central import modeles  # noqa: F401
    from kantama_central.db import Base

    m = create_async_engine(os.environ["KANTAMA_BASE_URL"])
    async with m.begin() as c:
        await c.run_sync(Base.metadata.create_all)
    await m.dispose()


def _port_libre() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def serveur():
    asyncio.run(_preparer_base())
    import uvicorn

    from kantama_central.app import app

    port = _port_libre()
    # Lot 5 : DSN des erreurs et URL des signaux pointent vers CE central d'essai (jamais un autre port).
    os.environ["KANTAMA_URL_RECEPTION"] = f"http://127.0.0.1:{port}"
    from kantama_central.config import reglages

    reglages.cache_clear()
    srv = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", ws="websockets-sansio"))
    t = threading.Thread(target=srv.run, daemon=True)
    t.start()
    for _ in range(100):
        if srv.started:
            break
        time.sleep(0.05)
    yield f"127.0.0.1:{port}"
    srv.should_exit = True
    t.join(timeout=5)


@pytest.fixture(autouse=True)
def _limiteurs_a_zero():
    """Les limiteurs d'essais en mémoire comptent par adresse (tous les essais viennent de 127.0.0.1) ou par
    espace : sans remise à zéro, un fichier d'essais épuisait la limite du suivant (429). Les essais qui
    vérifient un limiteur le remplissent eux-mêmes."""
    from kantama_central import documentation_avis, routes_confiance, routes_equipe, routes_mobile

    for m in (documentation_avis, routes_confiance, routes_equipe, routes_mobile):
        m._ESSAIS.clear()
    yield


@pytest.fixture
def http(serveur):
    with httpx.Client(base_url=f"http://{serveur}", timeout=10) as c:
        yield c


def inscrire(http: httpx.Client, espace: str, email: str | None = None):
    """Crée un espace avec une première passkey ; renvoie (passkey, entêtes d'authentification)."""
    from outils import Passkey

    pk = Passkey()
    o = http.post("/v1/comptes/inscription/options", json={"espace": espace, "nom": "Ibrahima D.", "email": email or f"{espace}@exemple.com", "libelle": "PC HP"})
    assert o.status_code == 200, o.text
    v = http.post("/v1/comptes/inscription/verifier", json={"defi_id": o.json()["defi_id"], "credential": pk.creer(o.json()["options"])})
    assert v.status_code == 201, v.text
    return pk, {"Authorization": f"Bearer {v.json()['jeton']}"}
