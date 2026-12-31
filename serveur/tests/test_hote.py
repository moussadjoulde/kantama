"""Lot N1 : ressources de l'hôte (§53, D308 à D316) — nettoyage, points, seuils, alertes, prévision « disque plein »."""

import json
import time

import asyncpg
import pytest
from conftest import BASE_TEST
from fastapi import HTTPException
from test_connexion import _attendre
from test_surveillance import _alertes, _projet, _types

from kantama_central import hote

GO = 1 << 30


def _host(disque_pct=40.0, avail=60 * GO, mem=30.0, cpu=5.0, load1=0.2, inodes_pct=10.0, **extra):
    total = 100 * GO
    used = int(disque_pct * GO)
    return {
        "cpu": cpu,
        "cores": 2,
        "mem_total": 4 * GO,
        "mem_available": int(4 * GO * (1 - mem / 100)),
        "mem_pct": mem,
        "swap_total": 0,
        "swap_free": 0,
        "swap_pct": 0,
        "load1": load1,
        "load5": 0.1,
        "load15": 0.1,
        "uptime": 86400,
        "disks": [
            {
                "mount": "/",
                "fs": "ext4",
                "total": total,
                "free": avail,
                "avail": avail,
                "used": used,
                "used_pct": disque_pct,
                "inodes": 1000,
                "inodes_free": int(1000 * (1 - inodes_pct / 100)),
                "inodes_pct": inodes_pct,
            },
        ],
        "net": [{"iface": "eth0", "rx": 1200.5, "tx": 300.0}],
        **extra,
    }


def _metrics(host, at=None):
    return json.dumps({"type": "metrics", "at": at or int(time.time()), "interval": 30, "containers": [], "requests": [], "host": host})


def _hote(http, auth, nom="demo", fenetre=3600):
    return http.get(f"/v1/projets/{nom}/hote?fenetre={fenetre}", headers=auth).json()


# ── Fonctions pures ─────────────────────────────────────────────────────────
def test_prevision_exacte_sur_des_points_connus():
    t = 1_800_000_000
    h0 = t - 48 * 3600
    # +1 Gio par jour, exactement, sur 48 heures ; 10 Gio disponibles → plein dans 10 jours.
    heures = [(h0 + i * 3600, 50 * GO + i * GO / 24) for i in range(48)]
    p = hote.prevision(heures, 10 * GO, t)
    assert p["etat"] == "croissance" and p["jours"] == 10.0 and p["pente_octets_j"] == GO and p["r2"] == 1.0
    assert p["plein_le"] == t + 10 * 86400 and p["heures"] == 48 and p["couverture_h"] == 48.0
    # Stable ou en baisse : pas de date.
    assert hote.prevision([(h0 + i * 3600, 50 * GO - i) for i in range(48)], 10 * GO, t)["etat"] == "stable"
    # Trop peu d'heures, ou pas 24 h couvertes : rien n'est estimé.
    assert hote.prevision(heures[:11], 10 * GO, t)["etat"] == "insuffisant"
    assert hote.prevision([(h0 + i * 1800, 1.0 * i) for i in range(20)], 10 * GO, t)["etat"] == "insuffisant"
    assert hote.prevision([], 10 * GO, t) == {"methode": hote.prevision([], 1, t)["methode"], "heures": 0, "etat": "insuffisant", "couverture_h": 0}


def test_nettoyage_et_points():
    h = hote.propre(
        {**_host(), "cpu": "beaucoup", "mem_pct": 140, "disks": [{"mount": "relatif", "total": 5}, {"mount": "/data", "total": 0}, *_host()["disks"]], "net": "non"}
    )
    assert h["cpu"] is None and h["mem_pct"] is None and [d["mount"] for d in h["disks"]] == ["/"] and h["net"] == []
    cles = {(c, e) for c, e, _ in hote.points(hote.propre(_host()))}
    assert ("h_disk", "/") in cles and ("h_disk_o", "/") in cles and ("h_rx", "eth0") in cles and ("h_cpu", "") in cles
    assert ("h_swap", "") not in cles  # pas d'échange : pas de série
    assert hote.propre("x") is None and hote.propre({"unavailable": "x"})["unavailable"] == "x"


def test_seuils_valides_et_bornes():
    v = hote.valider_seuils({"disque": 80, "charge": 1.5, "soutien_s": None}, dict(hote.DEFAUTS))
    assert v["disque"] == 80 and v["charge"] == 1.5 and v["soutien_s"] == 300
    for saisie, champ in (({"disque": 101}, "disque"), ({"disque": 96}, "disque_panne"), ({"prevision_panne_j": 20}, "prevision_panne_j"), ({"x": 1}, "x")):
        with pytest.raises(HTTPException) as e:
            hote.valider_seuils(saisie, dict(hote.DEFAUTS))
        assert e.value.status_code == 422 and e.value.detail["champ"] == champ


# ── Bout en bout (vrai central, agent factice) ──────────────────────────────
@pytest.mark.asyncio
async def test_releve_series_et_alertes_de_disque(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "hote-disque")
    # Agent d'avant ce lot : pas de champ host, rien ne casse, la vue le dit (relevé nul).
    await ws.send(json.dumps({"type": "metrics", "at": int(time.time()), "interval": 30, "containers": [], "requests": []}))
    v = _hote(http, auth)
    assert v["releve"] is None and v["agent"]["id"] == a.id and v["seuils"] == hote.DEFAUTS and v["droit"] is True and v["gestionnaire"] is True

    await ws.send(_metrics(_host(disque_pct=90.0, avail=10 * GO)))
    assert await _attendre(lambda: any(x["regle"] == "hote" for x in _alertes(http, auth)))
    al = next(x for x in _alertes(http, auth) if x["regle"] == "hote")
    assert al["gravite"] == "alerte" and "disque / à 90,0 %" in al["titre"] and al["projet"] == "demo"
    v = _hote(http, auth)
    assert v["releve"]["disks"][0]["used_pct"] == 90.0 and v["releve_le"] and [x["regle"] for x in v["alertes"]] == ["hote"]
    assert {(s["cle"], s["etiquette"]) for s in v["series"]} >= {("h_disk", "/"), ("h_mem", ""), ("h_rx", "eth0")}
    assert v["previsions"]["/"]["etat"] == "insuffisant"
    # Aggravation au-delà du seuil de panne, puis retour sous le seuil moins l'hystérésis : résolue.
    await ws.send(_metrics(_host(disque_pct=96.0, avail=4 * GO)))
    assert await _attendre(lambda: next(x for x in _alertes(http, auth) if x["regle"] == "hote")["gravite"] == "panne")
    # Seuil de panne desserré : la panne en cours redevient une alerte, sans être fermée ni rouverte.
    ouverte = next(x for x in _alertes(http, auth) if x["regle"] == "hote")
    assert http.put("/v1/projets/demo/hote/seuils", json={"disque_panne": 99}, headers=auth).status_code == 200
    await ws.send(_metrics(_host(disque_pct=96.0, avail=4 * GO)))
    assert await _attendre(lambda: next(x for x in _alertes(http, auth) if x["regle"] == "hote")["gravite"] == "alerte")
    assert next(x for x in _alertes(http, auth) if x["regle"] == "hote")["id"] == ouverte["id"]
    await ws.send(_metrics(_host(disque_pct=84.0)))
    await ws.send(_metrics(_host(disque_pct=82.0)))
    assert await _attendre(lambda: not any(x["regle"] == "hote" for x in _alertes(http, auth)))
    # Inodes presque épuisés : une alerte à part.
    await ws.send(_metrics(_host(inodes_pct=95.0)))
    assert await _attendre(lambda: any("inodes" in x["titre"] for x in _alertes(http, auth)))
    assert "alerte.ouverte" in _types(http, auth)
    # Un champ host illisible ou indisponible (agent hors de Linux) : gardé tel quel pour le dire, sans alerte.
    await ws.send(_metrics({"unavailable": "ressources de l'hôte illisibles", "disks": [], "net": []}))
    assert await _attendre(lambda: (_hote(http, auth)["releve"] or {}).get("unavailable"))
    await ws.close()


@pytest.mark.asyncio
async def test_seuils_regles_par_un_gestionnaire_et_journal(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "hote-seuils")
    r = http.put("/v1/projets/demo/hote/seuils", json={"disque": 99, "disque_panne": 98}, headers=auth)
    assert r.status_code == 422 and r.json()["detail"]["champ"] == "disque_panne"
    assert http.put("/v1/projets/demo/hote/seuils", json={"inconnu": 1}, headers=auth).status_code == 422
    r = http.put("/v1/projets/demo/hote/seuils", json={"disque": 70, "charge": 1.5}, headers=auth)
    assert r.status_code == 200 and r.json()["seuils"]["disque"] == 70 and r.json()["seuils"]["charge"] == 1.5
    assert _hote(http, auth)["seuils"]["disque"] == 70
    # Le relevé suivant est jugé avec le nouveau seuil (75 % ≥ 70 %).
    await ws.send(_metrics(_host(disque_pct=75.0)))
    assert await _attendre(lambda: any(x["regle"] == "hote" for x in _alertes(http, auth)))
    assert "hote.seuils" in _types(http, auth)
    assert http.put("/v1/projets/demo/hote/seuils", json={"defauts": True}, headers=auth).json()["seuils"] == hote.DEFAUTS
    assert http.put("/v1/projets/inconnu/hote/seuils", json={}, headers=auth).status_code == 404
    await ws.close()


@pytest.mark.asyncio
async def test_memoire_soutenue_et_prevision_disque_plein(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "hote-prevision")
    t = int(time.time())
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    espace = await c.fetchval("SELECT espace_id FROM agents WHERE id = $1", a.id)
    # 48 heures d'espace utilisé qui croît de 2 Gio par jour jusqu'aux 80 Gio du relevé, et 5 minutes de mémoire à 95 %.
    lignes = [(espace, a.id, "demo", "h_disk_o", "", "", "/", t - (48 - i) * 3600, 76 * GO + i * 2 * GO / 24) for i in range(48)]
    lignes += [(espace, a.id, "demo", "h_mem", "", "", "", t - 290 + i * 30, 95.0) for i in range(9)]
    await c.executemany("INSERT INTO mesures (espace_id, agent_id, projet, cle, service, env, etiquette, at, valeur) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", lignes)
    await c.close()
    # 10 Gio disponibles à 2 Gio par jour : plein dans 5 jours (≤ 14 : alerte ; > 3 : pas une panne).
    await ws.send(_metrics(_host(disque_pct=80.0, avail=10 * GO, mem=95.0)))
    assert await _attendre(lambda: len([x for x in _alertes(http, auth) if x["regle"] == "hote"]) == 2)
    titres = sorted(x["titre"] for x in _alertes(http, auth) if x["regle"] == "hote")
    assert any("plein dans 5,0 jours" in x for x in titres) and any("mémoire du serveur à 95,0 %" in x for x in titres)
    p = _hote(http, auth, fenetre=8 * 86400)["previsions"]["/"]
    assert p["etat"] == "croissance" and 4.9 <= p["jours"] <= 5.1 and p["heures"] >= 48
    # La mémoire redescend : l'alerte se ferme dès que la moyenne de la fenêtre passe sous le seuil.
    for _ in range(12):
        await ws.send(_metrics(_host(disque_pct=80.0, avail=10 * GO, mem=20.0)))
    assert await _attendre(lambda: not any("mémoire" in x["titre"] for x in _alertes(http, auth)))
    await ws.close()
