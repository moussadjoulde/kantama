"""Lot 5 : sauvegardes (métadonnées seulement) et signaux des tâches planifiées.

Vrai central (uvicorn), vraie base ; un agent factice annonce ses sauvegardes et ses tâches, envoie un
résultat signé (ordre core.backup.test) et des avis signés (planning). L'application d'essai appelle les
URL de signal comme le ferait une crontab (curl)."""

import asyncio
import calendar
import hashlib
import json
import time

import httpx
import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

from kantama_central.cron import Cron, CronInvalide
from outils import b64, de64

ESSAI = {
    "id": "core.backup.test",
    "label": "Essai de restauration",
    "level": "single",
    "environments": [],
    "params": [
        {"name": "backup", "type": "choice", "required": True, "choices": ["base"]},
        {"name": "id", "type": "string", "required": False, "pattern": "[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}", "max_length": 26},
    ],
}
LANCER = {
    "id": "core.backup.run",
    "label": "Lancer une sauvegarde",
    "level": "single",
    "environments": [],
    "params": [{"name": "backup", "type": "choice", "required": True, "choices": ["base"]}],
}
COPIE = {
    "id": "20261113T040000Z-0a1b2c3d",
    "at": int(time.time()) - 3600,
    "size": 14_200_000,
    "sha256": "ab" * 32,
    "duration_ms": 11000,
    "trigger": "schedule",
    "pg_version": "16",
    "tables": 43,
}


def _backup(next_at=None, copies=(COPIE,), last_test=None):
    return {
        "name": "base",
        "kind": "postgres",
        "service": "postgres",
        "database": "cas",
        "env": "production",
        "every": 86400,
        "at": "04:00",
        "keep": 7,
        "test_every": 604800,
        "dir": "/var/lib/kantama-agent/sauvegardes/base",
        "next_at": next_at or int(time.time()) + 3600,
        "running": False,
        "copies": list(copies),
        "last_test": last_test,
    }


def _manifeste(jobs=()):
    return {
        "project": "cas",
        "label": "Cas",
        "sha256": "ef" * 32,
        "environments": ["production", "preproduction"],
        "actions": ["core.backup.run", "core.backup.test"],
        "declarations": [LANCER, ESSAI],
        "jobs": list(jobs),
    }


def _avis(agent, kind, statut, bilan, raison=None, env="production"):
    a = json.dumps(
        {"v": 1, "agent": agent.empreinte, "kind": kind, "project": "cas", "env": env, "status": statut, "reason": raison, "backup": bilan, "at": int(time.time())},
        ensure_ascii=False,
    ).encode()
    return {"type": "notice", "notice": b64(a), "signature": agent.signer(b"kantama/avis/v1", a)}


async def _projet(serveur, http, espace, backups=None, jobs=()):
    pk, auth, a = _agent_approuve(http, espace)
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste(jobs), "backups": backups if backups is not None else [_backup()]}))
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    return pk, auth, a, ws


def _alertes(http, auth, regle):
    return [x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == regle]


@pytest.mark.asyncio
async def test_sauvegardes_avis_resultat_signe_et_alertes(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "sauvegardes")
    # Inventaire : la déclaration et les copies gardées sur le serveur, telles quelles.
    p = http.get("/v1/projets/cas/sauvegardes", headers=auth).json()
    assert p["sauvegardes"][0]["copies"][0]["sha256"] == "ab" * 32 and p["historique"] == []

    # Sauvegarde planifiée en échec (avis signé) : alerte « sauvegarde » ; un avis mal signé est refusé.
    faux = _avis(a, "backup.run", "failed", {"name": "base", "kind": "postgres", "trigger": "schedule"}, "pg_dump : connexion refusée")
    faux["signature"] = a.signer(b"kantama/resultat/v1", de64(faux["notice"]))
    await ws.send(json.dumps(faux))
    await ws.send(json.dumps(_avis(a, "backup.run", "failed", {"name": "base", "kind": "postgres", "trigger": "schedule"}, "pg_dump : connexion refusée")))
    assert await _attendre(lambda: _alertes(http, auth, "sauvegarde"))
    al = _alertes(http, auth, "sauvegarde")[0]
    assert al["titre"] == "cas · base : sauvegarde en échec" and al["gravite"] == "alerte" and "connexion refusée" in al["detail"]
    types = [e["type"] for e in http.get("/v1/journal", headers=auth).json()]
    assert "avis.signature_invalide" in types and "sauvegarde.echouee" in types

    # Sauvegarde réussie : alerte résolue, historique avec les métadonnées (jamais de contenu).
    copie = {**COPIE, "id": "20261113T050000Z-0a1b2c3e", "at": int(time.time()) + 2}  # après l'échec
    await ws.send(json.dumps(_avis(a, "backup.run", "succeeded", {"name": "base", "kind": "postgres", "trigger": "schedule", "copy": copie, "kept": 2})))
    assert await _attendre(lambda: not _alertes(http, auth, "sauvegarde"))
    h = http.get("/v1/projets/cas/sauvegardes", headers=auth).json()["historique"]
    assert [x["statut"] for x in h][:2] == ["succeeded", "failed"] and h[0]["taille"] == 14_200_000 and h[0]["tables"] == 43 and h[0]["declenchement"] == "schedule"

    # Restauration d'essai sur ORDRE signé : environnement vérifié à la préparation, résultat signé.
    r = http.post("/v1/ordres/preparation", json={"projet": "cas", "env": "preproduction", "action": "core.backup.test", "params": {"backup": "base"}}, headers=auth)
    assert r.status_code == 422 and "se signe en production" in r.json()["detail"]["message"]
    o = http.post("/v1/ordres/preparation", json={"projet": "cas", "env": "production", "action": "core.backup.test", "params": {"backup": "base"}}, headers=auth).json()
    assert http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).json()["statut"] == "sent"
    octets = de64(json.loads(await asyncio.wait_for(ws.recv(), 5))["envelope"]["order"])
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    essai = {
        "at": int(time.time()),
        "status": "failed",
        "reason": "42 tables sur 43 après restauration",
        "backup_id": copie["id"],
        "backup_sha256": "ab" * 32,
        "image": "postgres:16.14-alpine",
        "tables": 42,
        "expected_tables": 43,
        "rows": 1812406,
        "duration_ms": 371000,
        "trigger": "order",
        "order_id": o["id"],
        "contenu": "ne doit pas être gardé",
    }
    res = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": a.empreinte,
            "action": "core.backup.test",
            "status": "failed",
            "reason": "42 tables sur 43 après restauration",
            "backup": {"name": "base", "kind": "postgres", "trigger": "order", "test": essai},
            "started_at": int(time.time()) - 371,
            "finished_at": int(time.time()),
        },
        ensure_ascii=False,
    ).encode()
    await ws.send(json.dumps({"type": "result", "result": b64(res), "signature": a.signer(b"kantama/resultat/v1", res)}))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "failed")
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["resultat"]
    assert d["backup"]["test"]["tables"] == 42 and "contenu" not in d["backup"]["test"]
    # Essai en échec : PANNE (une sauvegarde qu'on ne sait pas restaurer n'en est pas une), pas d'alerte « execution ».
    assert await _attendre(lambda: _alertes(http, auth, "sauvegarde"))
    al = _alertes(http, auth, "sauvegarde")[0]
    assert al["gravite"] == "panne" and al["titre"] == "cas · base : restauration d'essai en échec" and not _alertes(http, auth, "execution")
    ev = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "ordre.execute"][-1]
    assert ev["data"]["sauvegarde"] == "base" and ev["data"]["status"] == "failed"
    # Essai planifié réussi : résolue.
    await ws.send(
        json.dumps(
            _avis(
                a,
                "backup.test",
                "succeeded",
                {"name": "base", "kind": "postgres", "trigger": "schedule", "test": {**essai, "status": "succeeded", "reason": None, "tables": 43}},
            )
        )
    )
    assert await _attendre(lambda: not _alertes(http, auth, "sauvegarde"))

    # Vue d'ensemble : une ligne par sauvegarde déclarée, la taille par jour, le dernier essai.
    v = http.get("/v1/sauvegardes", headers=auth).json()
    assert v["sauvegardes"][0]["projet"] == "cas" and v["sauvegardes"][0]["stockage"] == 14_200_000 and v["faites_24h"] == 1
    assert v["tailles"][-1]["octets"] == 14_200_000 and v["dernier_essai"]["statut"] == "succeeded"
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    await ws.close()


@pytest.mark.asyncio
async def test_sauvegarde_en_retard(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "sauvegarde-retard", backups=[{**_backup(next_at=int(time.time()) - 7200), "every": 3600}])
    # Échéance annoncée dépassée de plus de min(every, 1 h), aucune réussite depuis : alerte « en retard ».
    assert await _attendre(lambda: _alertes(http, auth, "sauvegarde"), 60)
    assert _alertes(http, auth, "sauvegarde")[0]["titre"] == "cas · base : sauvegarde en retard"
    copie = {**COPIE, "id": "20261113T060000Z-0a1b2c3f", "at": int(time.time())}
    await ws.send(json.dumps(_avis(a, "backup.run", "succeeded", {"name": "base", "kind": "postgres", "trigger": "schedule", "copy": copie})))
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste(), "backups": [_backup(next_at=int(time.time()) + 3600, copies=[copie])]}))
    assert await _attendre(lambda: not _alertes(http, auth, "sauvegarde"))
    await asyncio.sleep(2.5)  # plusieurs passes du central : elle ne se rouvre pas
    assert not _alertes(http, auth, "sauvegarde")
    await ws.close()


def test_cron():
    t = calendar.timegm((2026, 11, 13, 10, 7, 0))  # 13/11/2026 10:07 UTC (un vendredi)

    def heure(x):
        return time.strftime("%Y-%m-%d %H:%M", time.gmtime(x))

    assert heure(Cron("0 4 * * *").suivante(t)) == "2026-11-14 04:00"
    assert heure(Cron("*/15 * * * *").suivante(t)) == "2026-11-13 10:15"
    assert heure(Cron("30 9 * * 1-5").suivante(t)) == "2026-11-16 09:30"  # lundi
    assert heure(Cron("0 0 1 * *").suivante(t)) == "2026-12-01 00:00"
    assert heure(Cron("0 12 29 2 *").suivante(t)) == "2028-02-29 12:00"
    for mauvais in ("* * * *", "60 * * * *", "0 5-2 * * *", "@daily", "*/0 * * * *", "0 0 31 2 *"):
        with pytest.raises(CronInvalide):
            Cron(mauvais).suivante(t)


def test_cron_jour_ou_semaine():
    t = calendar.timegm((2026, 11, 13, 10, 7, 0))
    # « 0 6 13 * 5 » : le 13 du mois OU un vendredi (comme cron). Après le vendredi 13 à 10:07 → vendredi 20.
    assert time.strftime("%Y-%m-%d %H:%M", time.gmtime(Cron("0 6 13 * 5").suivante(t))) == "2026-11-20 06:00"


def _tache(http, auth, nom):
    return next(x for x in http.get("/v1/projets/cas/taches", headers=auth).json()["taches"] if x["nom"] == nom)


@pytest.mark.asyncio
async def test_taches_signaux_retard_echec_et_alertes(serveur, http):
    jobs = [
        {"name": "export", "label": "Export comptable", "every": "1m", "grace": "1m", "env": "production"},
        {"name": "nocturne", "cron": "0 4 * * *", "grace": "15m", "env": "production"},
    ]
    pk, auth, a, ws = await _projet(serveur, http, "taches", backups=[], jobs=jobs)
    assert await _attendre(lambda: len(http.get("/v1/projets/cas/taches", headers=auth).json()["taches"]) == 2)
    x = _tache(http, auth, "export")
    assert x["etat"] == "sans_url" and x["every_s"] == 60 and x["grace_s"] == 60 and x["libelle"] == "Export comptable"
    assert _tache(http, auth, "nocturne")["cron"] == "0 4 * * *"

    # URL de signal : montrée une fois ; seul son début reste lisible.
    u = http.post(f"/v1/taches/{x['id']}/url", headers=auth).json()
    url, debut = u["url"], u["jeton_debut"]
    assert "/v1/signal/" in url and debut == url.rsplit("/", 1)[1][:6]
    assert url not in json.dumps(http.get("/v1/projets/cas/taches", headers=auth).json()) and _tache(http, auth, "export")["etat"] == "nouvelle"
    base = f"http://{serveur}"
    chemin = url.split("/v1/signal/", 1)[1]
    with httpx.Client(base_url=base) as app:
        assert app.get(f"/v1/signal/{chemin[:-1]}x").status_code == 404
        assert app.get(f"/v1/signal/{chemin}/bizarre").status_code == 404
        # À l'heure : début puis réussite, comme « curl $URL/start ; commande && curl $URL ».
        assert app.get(f"/v1/signal/{chemin}/start").text == "OK\n"
        assert _tache(http, auth, "export")["etat"] == "en_cours"
        assert app.post(f"/v1/signal/{chemin}", content=b"sortie de la commande").status_code == 200
        t = _tache(http, auth, "export")
        assert t["etat"] == "ok" and t["duree_ms"] is not None and [s["type"] for s in t["signaux"]] == ["success", "start"]
        assert not _alertes(http, auth, "tache")

        # En retard : plus aucun signal au-delà de every + grace (1 + 1 min) → alerte (ambre).
        async with _horloge(serveur, http, auth, x["id"], decalage=-150):
            assert await _attendre(lambda: _alertes(http, auth, "tache"), 60)
        al = _alertes(http, auth, "tache")[0]
        assert al["titre"] == "cas · Export comptable : tâche en retard" and al["gravite"] == "alerte"
        assert _tache(http, auth, "export")["etat"] == "en_retard"

        # Échec signalé (code de sortie 3) : la même alerte s'aggrave en panne.
        assert app.get(f"/v1/signal/{chemin}/3").status_code == 200
        assert await _attendre(lambda: _alertes(http, auth, "tache") and _alertes(http, auth, "tache")[0]["gravite"] == "panne")
        assert _tache(http, auth, "export")["etat"] == "echec" and _tache(http, auth, "export")["signaux"][0]["code"] == 3

        # Réussite : résolue d'elle-même.
        assert app.get(f"/v1/signal/{chemin}/0").status_code == 200
        assert await _attendre(lambda: not _alertes(http, auth, "tache"))
        types = [e["type"] for e in http.get("/v1/journal", headers=auth).json()]
        assert "tache.url_creee" in types and "tache.en_retard" in types and "tache.echec" in types

        # Une nouvelle URL invalide l'ancienne.
        u2 = http.post(f"/v1/taches/{x['id']}/url", headers=auth).json()
        assert app.get(f"/v1/signal/{chemin}").status_code == 404
        assert app.get("/v1/signal/" + u2["url"].split("/v1/signal/", 1)[1]).status_code == 200

    # Tâche retirée du manifeste : inactive, plus de signal accepté.
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste(jobs[1:]), "backups": []}))
    assert await _attendre(lambda: not _tache(http, auth, "export")["active"])
    with httpx.Client(base_url=base) as app:
        assert app.get("/v1/signal/" + u2["url"].split("/v1/signal/", 1)[1]).status_code == 404
    await ws.close()


class _horloge:
    """Recule les dates de la tâche dans la base (comme si le temps avait passé)."""

    def __init__(self, serveur, http, auth, tache_id, decalage):
        self.tache_id, self.decalage = tache_id, decalage

    async def __aenter__(self):
        import asyncpg
        from conftest import BASE_TEST

        c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
        await c.execute(
            "update taches set debut_le = debut_le + $2, fin_le = fin_le + $2, succes_le = succes_le + $2, signal_le = signal_le + $2 where id = $1",
            self.tache_id,
            self.decalage,
        )
        await c.close()

    async def __aexit__(self, *_):
        return False
