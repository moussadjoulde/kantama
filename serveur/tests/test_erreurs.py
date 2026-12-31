"""Lot 5 : réception des erreurs au format Sentry, avec le VRAI SDK Python (sentry-sdk) pointé vers le DSN
du central local (aucun service tiers). Regroupement, compteurs, masquage des données personnelles,
limites de taille et de débit, alertes (nouvelle, revenue, recrudescence)."""

import asyncio
import gzip
import json
import time

import asyncpg
import httpx
import pytest
import sentry_sdk
from conftest import BASE_TEST
from test_connexion import _attendre
from test_sauvegardes import _projet

PERSONNEL = ["awa.diallo@exemple.com", "+224 622 12 34 56", "4111 1111 1111 1111", "41.202.219.77", "hunter2", "Bearer eyJhbGciOi", "Awa Diallo"]


def _sdk(dsn: str):
    sentry_sdk.init(dsn=dsn, environment="production", release="cas@1.4.2", default_integrations=False, send_default_pii=True, max_breadcrumbs=10)
    sentry_sdk.set_user({"id": "42", "email": "awa.diallo@exemple.com", "ip_address": "41.202.219.77", "username": "Awa Diallo"})
    sentry_sdk.set_tag("carte", "4111 1111 1111 1111")
    sentry_sdk.set_extra("mot_de_passe", "hunter2")
    sentry_sdk.add_breadcrumb(message="connexion de awa.diallo@exemple.com avec Bearer eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl")


def _paiement(reference: str, client: str):
    secret = "hunter2"  # variable locale : jamais gardée
    raise ValueError(f"paiement {reference} refusé pour {client} (tél. +224 622 12 34 56) secret={secret}")


def _capturer(f, *args):
    try:
        f(*args)
    except Exception as e:  # noqa: BLE001
        sentry_sdk.capture_exception(e)


def _erreurs(http, auth, etat="non_resolue"):
    return http.get(f"/v1/projets/cas/erreurs?etat={etat}", headers=auth).json()


@pytest.mark.asyncio
async def test_erreurs_sdk_sentry_regroupement_masquage_alertes(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "erreurs", backups=[])
    assert _erreurs(http, auth)["dsn"] is None
    d = http.post("/v1/projets/cas/erreurs/dsn", headers=auth).json()
    assert d["dsn"].startswith("http://") and d["dsn"].endswith(f"@{serveur}/v1/sentry/{d['numero']}")

    _sdk(d["dsn"])
    _capturer(_paiement, "PAY-1042", "awa.diallo@exemple.com")
    _capturer(_paiement, "PAY-1043", "awa.diallo@exemple.com")  # même lieu, autre message : même erreur
    _capturer(lambda: {}["cle_absente"])  # KeyError : une autre erreur
    sentry_sdk.capture_message("file d'attente pleine : 1200 messages")
    await asyncio.to_thread(sentry_sdk.flush, 5)
    assert await _attendre(lambda: sum(x["compte"] for x in _erreurs(http, auth)["erreurs"]) == 4, 100)
    e = _erreurs(http, auth)
    par_type = {x["type"]: x for x in e["erreurs"]}
    v = par_type["ValueError"]
    assert v["compte"] == 2 and v["environnements"] == ["production"] and v["version"] == "cas@1.4.2" and v["niveau"] == "error"
    # Titre de la dernière occurrence, masqué : e-mail, téléphone (6 chiffres ou plus), « secret= ».
    assert v["titre"] == "ValueError: paiement PAY-1043 refusé pour [email] (tél. [nombre]) secret=••••"
    assert "test_erreurs" in (v["lieu"] or "") and "_paiement" in v["lieu"]
    assert par_type["KeyError"]["compte"] == 1 and e["comptes"]["non_resolue"] == 3 and e["occurrences_24h"] == 4
    message = next(x for x in e["erreurs"] if x["type"] is None)
    assert message["niveau"] == "info" and "[nombre]" not in message["titre"]  # 4 chiffres : pas masqués

    # Le détail ne garde qu'un résumé : pile sans variables, ni utilisateur, ni extra, ni fil d'Ariane.
    det = http.get(f"/v1/erreurs/{v['id']}", headers=auth).json()
    occ = det["occurrences"][0]["contenu"]
    assert occ["exceptions"][-1]["cadres"][-1]["fonction"] == "_paiement" and occ["sdk"]["nom"] == "sentry.python"
    assert set(occ) == {
        "exceptions",
        "message",
        "niveau",
        "plateforme",
        "environnement",
        "version",
        "transaction",
        "requete",
        "execution",
        "systeme",
        "navigateur",
        "sdk",
    }
    assert sum(det["heures"][i][1] for i in range(48)) == 2

    # Aucune donnée personnelle nulle part : ni dans les réponses, ni dans la base, ni au journal.
    brut = json.dumps([_erreurs(http, auth, "toutes"), det, http.get("/v1/journal", headers=auth).json()], ensure_ascii=False)
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    for table in ("erreurs", "evenements_erreur", "journal", "alertes"):
        brut += json.dumps([dict(r) for r in await c.fetch(f"select * from {table}")], default=str, ensure_ascii=False)
    await c.close()
    fuites = [x for x in PERSONNEL if x in brut]
    assert not fuites, f"données personnelles gardées : {fuites}"

    # Alertes : une par nouvelle erreur de niveau error (pas pour le message « info »).
    alertes = [x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == "erreur"]
    assert sorted(x["titre"].split(" : ")[0] for x in alertes) == ["cas · nouvelle erreur", "cas · nouvelle erreur"]

    # Résoudre l'erreur clôt son alerte ; si elle revient, elle se rouvre (« revenue »).
    assert http.post(f"/v1/erreurs/{v['id']}/etat", json={"etat": "resolue"}, headers=auth).json()["etat"] == "resolue"
    assert await _attendre(lambda: len([x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == "erreur"]) == 1)
    _capturer(_paiement, "PAY-1044", "awa.diallo@exemple.com")
    await asyncio.to_thread(sentry_sdk.flush, 5)
    assert await _attendre(lambda: any("erreur revenue" in x["titre"] for x in http.get("/v1/alertes", headers=auth).json()["alertes"]), 100)
    assert next(x for x in _erreurs(http, auth)["erreurs"] if x["id"] == v["id"])["compte"] == 3

    # Recrudescence (KANTAMA_ERREUR_RECRUDESCENCE = 5 dans les essais) : l'alerte s'aggrave en panne.
    for i in range(2):
        _capturer(_paiement, f"PAY-20{i}", "x@exemple.com")
    await asyncio.to_thread(sentry_sdk.flush, 5)
    assert await _attendre(lambda: any(x["gravite"] == "panne" and "recrudescence" in x["titre"] for x in http.get("/v1/alertes", headers=auth).json()["alertes"]), 100)
    # Ignorer : l'alerte se clôt et l'erreur n'alerte plus.
    http.post(f"/v1/erreurs/{par_type['KeyError']['id']}/etat", json={"etat": "ignoree"}, headers=auth)
    _capturer(lambda: {}["cle_absente"])
    await asyncio.to_thread(sentry_sdk.flush, 5)
    assert await _attendre(lambda: next(x for x in _erreurs(http, auth, "ignoree")["erreurs"])["compte"] == 2, 100)
    assert not any("KeyError" in x["titre"] for x in http.get("/v1/alertes", headers=auth).json()["alertes"])
    sentry_sdk.get_client().close()
    types = [x["type"] for x in http.get("/v1/journal", headers=auth).json()]
    assert {"erreurs.dsn_cree", "erreur.nouvelle", "erreur.resolue", "erreur.revenue", "erreur.ignoree"} <= set(types)
    await ws.close()


@pytest.mark.asyncio
async def test_erreurs_limites_et_refus(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "erreurs-limites", backups=[])
    d = http.post("/v1/projets/cas/erreurs/dsn", headers=auth).json()
    cle, n = d["dsn"].split("://", 1)[1].split("@", 1)[0], d["numero"]
    url = f"http://{serveur}/v1/sentry/api/{n}/envelope/"
    entete = {"X-Sentry-Auth": f"Sentry sentry_key={cle}, sentry_version=7"}

    def env(*evs, extra=b""):
        lignes = [json.dumps({"dsn": d["dsn"]}).encode()]
        for ev in evs:
            p = json.dumps(ev).encode()
            lignes += [json.dumps({"type": "event", "length": len(p)}).encode(), p]
        return b"\n".join(lignes) + extra

    ev = {"event_id": "a" * 32, "level": "error", "exception": {"values": [{"type": "RuntimeError", "value": "boum"}]}, "timestamp": time.time()}
    with httpx.Client() as c:
        assert c.post(url, content=env(ev), headers={"X-Sentry-Auth": "Sentry sentry_key=" + "0" * 32}).status_code == 403
        assert c.post(f"http://{serveur}/v1/sentry/api/999999/envelope/", content=env(ev), headers=entete).status_code == 404
        # Clé dans l'adresse (SDK des navigateurs) ; autres éléments (session, client_report) ignorés ; CORS.
        r = c.post(url + f"?sentry_key={cle}", content=env(ev, extra=b'\n{"type":"session"}\n{"sid":"x"}'))
        assert r.status_code == 200 and r.json()["id"] == "a" * 32 and r.headers["access-control-allow-origin"] == "*"
        assert c.options(url).status_code == 204
        # Ancien point « store » (événement JSON, compressé deflate).
        import zlib

        r = c.post(
            f"http://{serveur}/v1/sentry/api/{n}/store/",
            content=zlib.compress(json.dumps({**ev, "event_id": "b" * 32}).encode()),
            headers={**entete, "Content-Encoding": "deflate"},
        )
        assert r.status_code == 200
        # Limites : corps > 1 Mio, bombe gzip (petite compressée, énorme décompressée), événement > 256 Kio.
        assert c.post(url, content=b"x" * (1024 * 1024 + 1), headers=entete).status_code == 413
        bombe = gzip.compress(env({**ev, "message": "z" * (8 * 1024 * 1024)}))
        assert len(bombe) < 100_000
        assert c.post(url, content=bombe, headers={**entete, "Content-Encoding": "gzip"}).status_code == 413
        assert c.post(url, content=env({**ev, "message": "y" * (300 * 1024)}), headers=entete).status_code == 413
        assert c.post(url, content=b"pas du json\n", headers=entete).status_code == 400
        assert c.post(url, content=env(ev), headers={**entete, "Content-Encoding": "zstd"}).status_code == 415
        # Débit (KANTAMA_ERREUR_DEBIT_MIN = 40 dans les essais) : 429 avec Retry-After.
        r = c.post(url, content=env(*[{**ev, "event_id": None} for _ in range(45)]), headers=entete)
        assert r.status_code == 429 and r.headers["retry-after"] == "60"
    e = _erreurs(http, auth)
    assert e["erreurs"][0]["compte"] == 2 and e["erreurs"][0]["titre"] == "RuntimeError: boum"
    # Nouvelle clé : l'ancien DSN cesse aussitôt de fonctionner.
    http.post("/v1/projets/cas/erreurs/dsn", headers=auth)
    with httpx.Client() as c:
        assert c.post(url, content=env(ev), headers=entete).status_code == 403
    await ws.close()
