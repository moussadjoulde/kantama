"""Copies hors site des sauvegardes : alerte quand la dernière copie n'est pas partie, historique de l'envoi."""

import json
import time

import pytest
from test_connexion import _attendre
from test_sauvegardes import COPIE, _alertes, _avis, _backup, _manifeste, _projet

HS = {
    "target": "r2",
    "kind": "s3",
    "endpoint": "https://abc.r2.cloudflarestorage.com",
    "bucket": "kantama-sauv",
    "keep": 30,
    "kept": 0,
    "secret_set": False,
    "secret": "R2_SECRET",
    "env": "production",
    "recovery_key": "BPub",
}


def _hs(http, auth):
    return [x for x in _alertes(http, auth, "sauvegarde") if "hors site" in x["titre"]]


@pytest.mark.asyncio
async def test_copie_hors_site_alerte_et_historique(serveur, http):
    t = int(time.time())
    echec = {"target": "r2", "status": "failed", "error": "clé secrète absente", "at": t, "backup_id": COPIE["id"], "duration_ms": 1}
    copie = {**COPIE, "at": t, "offsite": echec}
    pk, auth, a, ws = await _projet(serveur, http, "hors-site", backups=[{**_backup(copies=[copie]), "offsite": HS}])
    # Clé secrète pas saisie : alerte aussitôt, qui dit quoi faire.
    assert await _attendre(lambda: _hs(http, auth), 60)
    al = _hs(http, auth)[0]
    assert al["titre"] == "cas · base : copie hors site en échec" and "R2_SECRET" in al["detail"]
    # Une copie réussie (avis signé, puis inventaire) : l'alerte se ferme, l'historique montre l'envoi.
    ok = {"target": "r2", "key": "cas/base/x.ksv", "status": "succeeded", "size": 14_300_000, "sha256": "cd" * 32,
        "at": t, "backup_id": "20261113T060000Z-0a1b2c3f", "duration_ms": 900}
    copie2 = {**COPIE, "id": "20261113T060000Z-0a1b2c3f", "at": t, "offsite": ok}
    bilan = {"name": "base", "kind": "postgres", "trigger": "schedule", "copy": copie2, "offsite": {**ok, "secret": "jamais"}}
    await ws.send(json.dumps(_avis(a, "backup.run", "succeeded", bilan)))
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste(),
        "backups": [{**_backup(copies=[copie2]), "offsite": {**HS, "secret_set": True, "kept": 1}}]}))
    assert await _attendre(lambda: not _hs(http, auth), 60)
    v = http.get("/v1/projets/cas/sauvegardes", headers=auth).json()
    assert v["sauvegardes"][0]["offsite"]["kept"] == 1
    h = v["historique"][0]["hors_site"]
    assert h["status"] == "succeeded" and h["key"] == "cas/base/x.ksv" and "secret" not in h
    await ws.close()


@pytest.mark.asyncio
async def test_copie_hors_site_en_retard(serveur, http):
    # Clé saisie mais aucune copie réussie deux heures après la sauvegarde : alerte avec l'erreur de l'agent.
    t = int(time.time())
    echec = {"target": "r2", "status": "failed", "error": "dépôt : réponse 503 du stockage", "at": t, "backup_id": COPIE["id"], "duration_ms": 1}
    copie = {**COPIE, "at": t - 3 * 3600, "offsite": echec}
    pk, auth, a, ws = await _projet(serveur, http, "hors-site-retard", backups=[{**_backup(copies=[copie]), "offsite": {**HS, "secret_set": True}}])
    assert await _attendre(lambda: _hs(http, auth), 60)
    assert "503" in _hs(http, auth)[0]["detail"]
    await ws.close()
