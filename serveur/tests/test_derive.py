"""Dérive et conformité (lot K, docs/protocole-central-agent.md §49) : ce que fait le CENTRAL — avis de dérive signés par
l'agent (vérifiés, gardés tels quels, au journal chaîné), règle d'alerte « derive », « Reprendre l'état signé » PRÉPARÉ
mais jamais transmis seul, « Accepter comme nouvelle référence » par un ordre signé (deux appareils), rapport de
conformité vérifiable hors ligne par le vérificateur publié, sans secret.

Vrai central, vraie base ; agents factices Ed25519. Ce que l'AGENT garantit (comparaison, avis signés, aucune valeur de
variable, acceptation de l'état exact relu) est essayé sur son vrai code (Go : internal/derive, internal/central)."""

import asyncio
import hashlib
import json
import os
import secrets
import subprocess
import sys
import time

import pytest
from conftest import inscrire
from test_connexion import _attendre, _ouvrir
from test_cycle import VERIFICATEUR, _enroler, _manifeste, _resultat, _signer, sql
from test_domaine import entreprise
from test_ordres import DECLARATIONS, _second_appareil
from test_scim import _espace_id, _jeton

from outils import AgentFactice, b64, de64

COMMIT = "c" * 40
DEPLOY = {
    "id": "core.deploy",
    "label": "Déployer un commit",
    "level": "single",
    "environments": [],
    "params": [
        {"name": "service", "type": "choice", "required": True, "choices": ["web"]},
        {"name": "commit", "type": "string", "required": True, "pattern": "[0-9a-f]{40}", "max_length": 40},
    ],
}
ACCEPTER = {
    "id": "core.drift.accept",
    "label": "Accepter l'état observé comme nouvelle référence",
    "level": "double",
    "environments": [],
    "params": [
        {"name": "drifts", "type": "string", "required": True, "pattern": "[0-9a-f]{16}(?:,[0-9a-f]{16}){0,19}", "max_length": 339},
        {"name": "observed", "type": "string", "required": True, "pattern": "[0-9a-f]{16}(?:,[0-9a-f]{16}){0,19}", "max_length": 339},
    ],
}
ESSAI = {
    "id": "core.backup.test",
    "label": "Essai de restauration",
    "level": "single",
    "environments": [],
    "params": [{"name": "backup", "type": "choice", "required": True, "choices": ["base"]}],
}
DECLS = [*DECLARATIONS, DEPLOY, ACCEPTER, ESSAI]


def _etat(agent: AgentFactice, projet: str, ouvertes=()) -> dict:
    """Inventaire « drift » d'un agent du lot K, attestation signée comprise."""
    t = int(time.time())
    e = json.dumps(
        {
            "v": 1,
            "agent": agent.empreinte,
            "kind": "drift.state",
            "project": projet,
            "at": t,
            "interval": 600,
            "reference": {"sha256": "ab" * 32, "origin": "initial", "created_at": t - 3600, "set_at": t - 60},
            "subjects": 5,
            "open": list(ouvertes),
        }
    ).encode()
    return {
        "version": 1,
        "interval": 600,
        "accept_max": 20,
        "last_check": t,
        "open": [],
        "subjects": [{"subject": "app/production/web", "kind": "app", "commit": COMMIT}],
        "reference": {"sha256": "ab" * 32, "origin": "initial", "created_at": t - 3600, "set_at": t - 60},
        "scanner": None,
        "state": b64(e),
        "signature": agent.signer(b"kantama/avis/v1", e),
    }


IMAGES = [
    {
        "subject": "app/production/web",
        "service": "web",
        "env": "production",
        "container": "kantama-web-1",
        "image": "kantama/cas-web:cccccccccccc",
        "image_id": "sha256:" + "1" * 64,
        "digests": [],
        "created": "2026-11-17T08:00:00Z",
        "os": {"id": "alpine", "version_id": "3.20.3", "pretty_name": "Alpine Linux v3.20"},
    }
]


def _cle(sujet: str, controle: str) -> str:
    return hashlib.sha256(f"{sujet}\x00{controle}".encode()).digest()[:8].hex()


def _avis(
    agent: AgentFactice,
    projet: str,
    sujet: str,
    controle: str,
    statut="open",
    gravite="alert",
    actual=None,
    expected=None,
    resolution=None,
    ordre=None,
    since=None,
    origin=None,
):
    actual = actual if actual is not None else {"image_id": "sha256:" + "2" * 64, "container": "kantama-web-1"}
    a = {
        "v": 1,
        "agent": agent.empreinte,
        "kind": "drift",
        "project": projet,
        "status": statut,
        "id": _cle(sujet, controle),
        "subject": sujet,
        "check": controle,
        "severity": gravite,
        "since": since or int(time.time()) - 30,
        "at": int(time.time()),
    }
    if origin:
        a["origin"] = origin
    if statut == "open":
        a.update(
            expected=expected if expected is not None else {"image_id": "sha256:" + "1" * 64, "commit": COMMIT, "container": "kantama-web-1"},
            actual=actual,
            observed=hashlib.sha256(json.dumps(actual, sort_keys=True, separators=(",", ":")).encode()).digest()[:8].hex(),
            detail=f"{sujet} : écart signé",
        )
    else:
        a["resolution"] = resolution or "observed"
        if ordre:
            a["order_id"] = ordre
    octets = json.dumps(a, ensure_ascii=False).encode()
    return {"type": "notice", "notice": b64(octets), "signature": agent.signer(b"kantama/avis/v1", octets)}


async def _projet(serveur, http, auth, projet: str, a: AgentFactice | None = None, avec_derive=True, backups=None):
    a = a or _enroler(http, auth)
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    inv = {"type": "inventory", "services": [], "manifest": _manifeste(projet, DECLS if avec_derive else DECLARATIONS)}
    if avec_derive:
        inv |= {"drift": _etat(a, projet), "images": IMAGES}
    if backups:
        inv["backups"] = backups
    await ws.send(json.dumps(inv))
    assert await _attendre(lambda: projet in [p["nom"] for p in http.get("/v1/projets", headers=auth).json()])
    return a, ws


def _alertes(http, auth) -> list:
    return [x for x in http.get("/v1/alertes?etat=actives", headers=auth).json()["alertes"] if x["regle"] == "derive"]


async def _rien_recu(ws, delai=0.6) -> bool:
    try:
        await asyncio.wait_for(ws.recv(), delai)
        return False
    except TimeoutError:
        return True


# ── Avis signés, alerte, reprise préparée ───────────────────────────────────
@pytest.mark.asyncio
async def test_derive_signee_alerte_et_reprise_preparee_non_transmise(serveur, http):
    pk, auth = inscrire(http, "derive-alerte")
    a, ws = await _projet(serveur, http, auth, "drv")
    vue = http.get("/v1/projets/drv/derive", headers=auth).json()
    assert vue["surveille"] and vue["agent_a_jour"] and vue["attestation"]["verifiee"] and vue["images"][0]["os"]["id"] == "alpine"
    # Un avis dont la signature ne tient pas : rien n'est gardé, le journal le dit.
    faux = _avis(a, "drv", "app/production/web", "image")
    faux["signature"] = AgentFactice().signer(b"kantama/avis/v1", de64(faux["notice"]))
    await ws.send(json.dumps(faux))
    assert await _attendre(lambda: "avis.signature_invalide" in [e["type"] for e in http.get("/v1/journal?derniers=50", headers=auth).json()])
    assert http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"] == []
    # Avis signé : dérive ouverte, au journal, alerte (ambre).
    await ws.send(json.dumps(_avis(a, "drv", "app/production/web", "image")))
    assert await _attendre(lambda: len(http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"]) == 1)
    (d,) = http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"]
    assert d["controle"] == "image" and d["reprise"] == {"action": "core.deploy", "env": "production", "params": {"service": "web", "commit": COMMIT}}
    (al,) = _alertes(http, auth)
    assert al["gravite"] == "alerte" and al["donnees"]["derive"] == d["id"] and "Dérive" in al["titre"]
    journal = http.get("/v1/journal?derniers=50", headers=auth).json()
    assert any(e["type"] == "derive.constatee" and e["data"]["avis_sha256"] for e in journal)
    # L'état observé change encore (nouvel avis) ; le même avis rejoué par la file d'envoi : ignoré.
    avis = _avis(a, "drv", "app/production/web", "image", actual={"image_id": "sha256:" + "3" * 64, "container": "kantama-web-1"})
    await ws.send(json.dumps(avis))
    await ws.send(json.dumps(avis))
    await asyncio.sleep(0.5)
    assert sql("SELECT count(*) FROM journal WHERE type = 'derive.constatee'")[0][0] == 2
    # Liste de confiance modifiée hors ordre : panne.
    await ws.send(json.dumps(_avis(a, "drv", "trust", "content", gravite="outage", actual={"sha256": "9" * 64, "added_keys": ["cle-glissee"]})))
    assert await _attendre(lambda: any(x["gravite"] == "panne" for x in _alertes(http, auth)))
    # Vue d'ensemble : les dérives ouvertes par projet.
    resume = http.get("/v1/derive", headers=auth).json()
    assert resume["ouvertes"] == 2 and resume["projets"][0]["pannes"] == 1
    vue_ens = http.get("/v1/vue-ensemble", headers=auth).json()
    assert vue_ens["derives_ouvertes"] == 2 and vue_ens["projets"][0]["derive"]["surveille"] is True

    # « Reprendre l'état signé » : un ordre PRÉPARÉ (brouillon), jamais transmis sans signature.
    r = http.post("/v1/projets/drv/derive/reprise", json={"derive": d["id"]}, headers=auth)
    assert r.status_code == 201, r.text
    o = r.json()
    octets = json.loads(de64(o["octets"]))
    assert o["statut"] == "draft" and o["action"] == "core.deploy" and octets["params"] == {"service": "web", "commit": COMMIT}
    assert await _rien_recu(ws), "le central a transmis un ordre que personne n'a signé"
    assert http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "draft"
    # Pas de reprise pour un fichier : 409.
    t = next(x for x in http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"] if x["sujet"] == "trust")
    assert http.post("/v1/projets/drv/derive/reprise", json={"derive": t["id"]}, headers=auth).status_code == 409
    # Fin de dérive signée (redéploiement signé) : close par l'ordre, alerte résolue.
    await ws.send(json.dumps(_avis(a, "drv", "app/production/web", "image", statut="resolved", resolution="order", ordre=o["id"])))
    assert await _attendre(lambda: not any(x["donnees"].get("derive") == d["id"] for x in _alertes(http, auth)))
    (close,) = [x for x in http.get("/v1/projets/drv/derive", headers=auth).json()["closes"] if x["id"] == d["id"]]
    assert close["resolution"] == "order" and close["ordre_id"] == o["id"]
    await ws.close()


@pytest.mark.asyncio
async def test_nouvelle_reference_par_ordre_signe(serveur, http):
    pk, auth = inscrire(http, "derive-accepte")
    second = _second_appareil(http, auth)
    a, ws = await _projet(serveur, http, auth, "drv")
    await ws.send(json.dumps(_avis(a, "drv", "compose-file/compose.yml", "content", actual={"sha256": "8" * 64, "file": "compose.yml"})))
    assert await _attendre(lambda: len(http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"]) == 1)
    (d,) = http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"]
    # La préparation générique refuse l'acceptation (elle se prépare depuis l'écran Dérive, avec l'état exact relu).
    r = http.post(
        "/v1/ordres/preparation",
        json={"projet": "drv", "env": "staging", "action": "core.drift.accept", "params": {"drifts": d["cle"], "observed": d["empreinte_observee"]}},
        headers=auth,
    )
    assert r.status_code == 422
    r = http.post("/v1/projets/drv/derive/acceptation", json={"derives": [d["id"]]}, headers=auth)
    assert r.status_code == 201, r.text
    o = r.json()
    octets = json.loads(de64(o["octets"]))
    assert o["niveau"] == "double" and octets["action"] == "core.drift.accept"
    assert octets["params"] == {"drifts": d["cle"], "observed": d["empreinte_observee"]}
    # Une passkey ne suffit pas : rien ne part ; la seconde, oui.
    _signer(http, auth, pk, o)
    assert await _rien_recu(ws)
    _signer(http, auth, second, o)
    m = json.loads(await asyncio.wait_for(ws.recv(), 10))
    assert m["type"] == "order"
    brut = de64(m["envelope"]["order"])
    await ws.send(json.dumps(a.recu(brut, "accepted")))
    await ws.send(json.dumps(_avis(a, "drv", "compose-file/compose.yml", "content", statut="resolved", resolution="accepted", ordre=o["id"])))
    await ws.send(json.dumps(_resultat(a, brut)))
    assert await _attendre(lambda: http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"] == [])
    (close,) = http.get("/v1/projets/drv/derive", headers=auth).json()["closes"]
    assert close["resolution"] == "accepted" and close["ordre_id"] == o["id"]
    assert _alertes(http, auth) == []
    assert any(e["type"] == "alerte.resolue" and e["data"]["cause"] == "acceptee" for e in http.get("/v1/journal?derniers=50", headers=auth).json())
    await ws.close()
    # Un agent d'avant le lot K : ni surveillance ni acceptation (409), la console dit « agent à mettre à jour ».
    _, ws2 = await _projet(serveur, http, auth, "ancien", avec_derive=False)
    v = http.get("/v1/projets/ancien/derive", headers=auth).json()
    assert v["surveille"] is False and v["agent_a_jour"] is False
    assert http.post("/v1/projets/ancien/derive/verification", headers=auth).status_code == 409
    await ws2.close()


def _verifier(doc: dict | str, dossier, suffixe=".json") -> subprocess.CompletedProcess:
    f = dossier / f"rapport-{secrets.token_hex(4)}{suffixe}"
    f.write_text(doc if isinstance(doc, str) else json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    return subprocess.run(
        [sys.executable, "-I", "-X", "utf8", str(VERIFICATEUR), str(f)], capture_output=True, timeout=120, env={**os.environ, "PYTHONIOENCODING": "utf-8"}
    )


def _sceller(r: dict) -> dict:
    """Ce que ferait un faussaire soigneux : recalculer l'empreinte du rapport après l'avoir modifié."""
    r["empreinte"] = hashlib.sha256(
        json.dumps({k: v for k, v in r.items() if k != "empreinte"}, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    ).hexdigest()
    return r


@pytest.mark.asyncio
async def test_rapport_de_conformite_verifiable_hors_ligne_et_sans_secret(serveur, http, tmp_path):
    pk, auth = inscrire(http, "conformite")
    debut = int(time.time()) - 60
    assert http.post("/v1/conformite/rapports", json={"debut": debut, "fin": debut + 3600}, headers=auth).status_code == 402
    entreprise("conformite")
    second = _second_appareil(http, auth)
    # Des secrets dans l'espace : session, webhook, jeton SCIM.
    jeton_session = auth["Authorization"].split()[1]
    webhook = http.put("/v1/webhook", json={"url": "http://127.0.0.1:9/recepteur"}, headers=auth).json()["secret"]
    scim = _jeton(http, auth, pk, _espace_id(http, auth))
    backups = [{"name": "base", "kind": "postgres", "env": "production"}]
    a, ws = await _projet(serveur, http, auth, "drv", backups=backups)
    # Un ordre signé, reçu et exécuté.
    o = http.post(
        "/v1/ordres/preparation", json={"projet": "drv", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    o = _signer(http, auth, pk, o.json())
    brut = de64(json.loads(await asyncio.wait_for(ws.recv(), 10))["envelope"]["order"])
    await ws.send(json.dumps(a.recu(brut, "accepted")))
    await ws.send(json.dumps(_resultat(a, brut)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    # Une dérive (variables d'environnement : des noms seulement) ouverte puis acceptée ; une autre encore ouverte.
    await ws.send(json.dumps(_avis(a, "drv", "compose/api", "env", actual={"names": ["DATABASE_URL", "DEBUG"], "added": ["DEBUG"], "changed": ["DATABASE_URL"]})))
    await ws.send(json.dumps(_avis(a, "drv", "app/production/web", "restart", actual={"started_at": "2026-11-17T09:00:00Z", "restart_count": 0})))
    assert await _attendre(lambda: len(http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"]) == 2)
    d = next(x for x in http.get("/v1/projets/drv/derive", headers=auth).json()["ouvertes"] if x["sujet"] == "compose/api")
    acc = http.post("/v1/projets/drv/derive/acceptation", json={"derives": [d["id"]]}, headers=auth).json()
    _signer(http, auth, pk, acc)
    _signer(http, auth, second, acc)
    brut = de64(json.loads(await asyncio.wait_for(ws.recv(), 10))["envelope"]["order"])
    await ws.send(json.dumps(a.recu(brut, "accepted")))
    await ws.send(json.dumps(_avis(a, "drv", "compose/api", "env", statut="resolved", resolution="accepted", ordre=acc["id"])))
    await ws.send(json.dumps(_resultat(a, brut)))
    # Un essai de restauration fait par le planning de l'agent (avis signé).
    bilan = {"name": "base", "kind": "postgres", "trigger": "schedule", "test": {"at": int(time.time()), "status": "succeeded", "tables": 12, "rows": 340}}
    essai = json.dumps(
        {"v": 1, "agent": a.empreinte, "kind": "backup.test", "project": "drv", "env": "production", "status": "succeeded", "backup": bilan, "at": int(time.time())}
    ).encode()
    await ws.send(json.dumps({"type": "notice", "notice": b64(essai), "signature": a.signer(b"kantama/avis/v1", essai)}))
    assert await _attendre(lambda: sql("SELECT count(*) FROM sauvegardes WHERE preuve IS NOT NULL")[0][0] == 1)
    assert await _attendre(lambda: http.get(f"/v1/ordres/{acc['id']}", headers=auth).json()["statut"] == "succeeded")
    await ws.close()

    # Génération : l'empreinte est inscrite au journal chaîné ; l'historique la garde.
    r = http.post("/v1/conformite/rapports", json={"debut": debut, "fin": int(time.time()) + 5}, headers=auth)
    assert r.status_code == 201, r.text
    rapport = r.json()
    assert http.get("/v1/conformite", headers=auth).json()["rapports"][0]["id"] == rapport["id"]
    j = http.get(f"/v1/conformite/rapports/{rapport['id']}?format=json", headers=auth)
    assert j.status_code == 200 and "attachment" in j.headers["content-disposition"] and j.headers["cache-control"] == "no-store"
    assert hashlib.sha256(j.content).hexdigest() == rapport["sha256"]
    (ev,) = [e for e in http.get("/v1/journal?derniers=100", headers=auth).json() if e["type"] == "conformite.rapport"]
    assert ev["data"]["sha256"] == rapport["sha256"]
    x = j.json()
    constats = {c["id"]: c for c in x["constats"]}
    assert constats["ordres"]["valeur"]["total"] == 2 and constats["derives"]["valeur"] == {
        "constatees": 2,
        "closes_par_ordre": 0,
        "acceptees": 1,
        "revenues": 0,
        "ouvertes": 1,
        "pannes": 0,
    }
    assert constats["restaurations"]["valeur"]["reussis"] == 1 and constats["restaurations"]["valeur"]["declarees_sans_essai_reussi"] == []
    assert constats["membres_deux_passkeys"]["valeur"] == {"actifs": 1, "avec_deux_passkeys": 1, "moins_de_deux": []}
    # Lot L : la revue des accès est versée au rapport (aucune campagne dans cet espace).
    assert constats["revue_acces"]["valeur"]["campagnes"] == 0 and "score" not in json.dumps(x)
    assert x["acces"]["scim"]["jeton_actif"] is True and [o_["approbations"][0]["nom"] for o_ in x["ordres"]][0] == "Ibrahima D."
    # Aucun secret, ni adresse e-mail, dans le JSON et dans la page imprimable.
    page = http.get(f"/v1/conformite/rapports/{rapport['id']}?format=html", headers=auth)
    assert page.status_code == 200 and page.headers["content-type"].startswith("text/html") and "Rapport de conformité" in page.text
    for s in (webhook, scim, jeton_session, webhook[6:], scim[6:], "conformite@exemple.com"):
        assert s not in j.text and s not in page.text

    # Le vérificateur publié, hors ligne : le JSON et la page imprimable.
    v = _verifier(x, tmp_path)
    assert v.returncode == 0, v.stdout.decode("utf-8") + v.stderr.decode("utf-8")
    assert "Rapport vérifié" in v.stdout.decode("utf-8")
    v = _verifier(page.text, tmp_path, ".html")
    assert v.returncode == 0, v.stdout.decode("utf-8")

    # Falsifications détectées.
    faux = json.loads(j.text)
    faux["constats"][0]["texte"] = "0 ordre"
    assert "rapport modifié" in _verifier(faux, tmp_path).stdout.decode("utf-8")
    faux = _sceller(json.loads(j.text))
    next(c for c in faux["constats"] if c["id"] == "derives")["valeur"]["ouvertes"] = 0
    faux = _sceller(faux)
    assert "constat « derives »" in _verifier(faux, tmp_path).stdout.decode("utf-8")
    faux = json.loads(j.text)
    d0 = next(d for d in faux["derives"]["liste"] if d["etat"] == "close")
    d0["avis"] = d0["avis"][:1]  # l'avis de fin retiré : une dérive « close » que l'agent n'a pas dite close
    sortie = _verifier(_sceller(faux), tmp_path).stdout.decode("utf-8")
    assert "close sans avis de fin signé" in sortie, sortie
    faux = json.loads(j.text)
    contenu = json.loads(de64(faux["derives"]["liste"][0]["avis"][0]["octets"]))
    contenu["detail"] = "rien à signaler"
    faux["derives"]["liste"][0]["avis"][0]["octets"] = b64(json.dumps(contenu).encode())
    assert "avis non signé par l'agent" in _verifier(_sceller(faux), tmp_path).stdout.decode("utf-8")
    faux = json.loads(j.text)
    faux["journal"]["evenements"][1]["data"]["par"] = "quelqu'un d'autre"
    assert "journal rompu" in _verifier(_sceller(faux), tmp_path).stdout.decode("utf-8")
    faux = json.loads(j.text)
    contenu = json.loads(de64(faux["sauvegardes"]["essais"][0]["preuve"]["octets"]))
    contenu["status"] = "failed"
    faux["sauvegardes"]["essais"][0]["preuve"]["octets"] = b64(json.dumps(contenu).encode())
    assert "preuve non signée" in _verifier(_sceller(faux), tmp_path).stdout.decode("utf-8")
    # Un retour à Solo ne retire rien : le rapport généré se relit toujours ; un nouveau rapport, non.
    entreprise("conformite", "solo")
    assert http.get(f"/v1/conformite/rapports/{rapport['id']}?format=json", headers=auth).status_code == 200
    assert http.post("/v1/conformite/rapports", json={"debut": debut, "fin": debut + 60}, headers=auth).status_code == 402


# ── Reconnaissance des déploiements (§66) ────────────────────────────────────
@pytest.mark.asyncio
async def test_deploiement_reconnu_une_alerte_pour_ses_ecarts(serveur, http):
    pk, auth = inscrire(http, "derive-deploiement")
    a, ws = await _projet(serveur, http, auth, "dep")
    git = {
        "kind": "git",
        "project": "dep",
        "dir": "/opt/dep",
        "commit": "d" * 40,
        "branch": "origin/main",
        "title": "Paiement : relance des commandes impayées",
        "committed_at": int(time.time()) - 600,
        "injecte": "ignoré",
    }
    for sujet, controle in (("compose/api", "image"), ("compose/api", "container"), ("compose/worker", "image")):
        await ws.send(json.dumps(_avis(a, "dep", sujet, controle, origin=git)))
    assert await _attendre(lambda: len(http.get("/v1/projets/dep/derive", headers=auth).json()["ouvertes"]) == 3)
    # Une seule alerte pour les trois écarts du commit, titre et compte à jour.
    assert await _attendre(lambda: len(_alertes(http, auth)) == 1 and "3 écart(s)" in _alertes(http, auth)[0]["detail"])
    (al,) = _alertes(http, auth)
    assert al["titre"] == "Déploiement reconnu · dep · ddddddd sur origin/main" and "api, worker" in al["detail"] and "relance des commandes" in al["detail"]
    vue = http.get("/v1/projets/dep/derive", headers=auth).json()
    (dep,) = vue["deploiements"]
    assert dep["reconnu"] and dep["groupe"] == "git:" + "d" * 40 and dep["services"] == ["api", "worker"] and len(dep["derives"]) == 3
    assert "injecte" not in dep["origine"] and all(d["deploiement"] == dep["groupe"] for d in vue["ouvertes"])
    # Un écart hors déploiement (fichier de confiance) garde son alerte à lui.
    await ws.send(json.dumps(_avis(a, "dep", "trust", "content", gravite="outage", actual={"sha256": "9" * 64})))
    assert await _attendre(lambda: len(_alertes(http, auth)) == 2)
    # Origine non vérifiable : « kind: git » avec une réserve est ramené à « compose », groupé par projet compose.
    reserve = {**git, "commit": "e" * 40, "reason": "2 fichier(s) suivi(s) modifié(s) sur le serveur"}
    await ws.send(json.dumps(_avis(a, "dep", "compose/web", "image", origin=reserve)))
    assert await _attendre(lambda: len(http.get("/v1/projets/dep/derive", headers=auth).json()["deploiements"]) == 2)
    vue = http.get("/v1/projets/dep/derive", headers=auth).json()
    assert [x["groupe"] for x in vue["deploiements"]] == ["git:" + "d" * 40, "compose:dep"] and vue["deploiements"][1]["reconnu"] is False
    assert any(x["titre"].startswith("Redéploiement hors Kantama · dep") and "modifié" in x["detail"] for x in _alertes(http, auth))
    # Service non reconstruit au dernier déploiement : commit précédent retrouvé (reflog), groupe à part, reconnu.
    precedent = {**git, "commit": "f" * 40, "earlier": True, "title": "Version précédente"}
    await ws.send(json.dumps(_avis(a, "dep", "compose/admin", "image", origin=precedent)))
    assert await _attendre(lambda: any(x["titre"].endswith("ffffff sur origin/main (déploiement précédent)") for x in _alertes(http, auth)))
    vue = http.get("/v1/projets/dep/derive", headers=auth).json()
    groupes = [x["groupe"] for x in vue["deploiements"]]
    assert sorted(groupes[:2]) == ["git:" + "d" * 40, "git:" + "f" * 40] and groupes[2] == "compose:dep"
    assert next(x for x in vue["deploiements"] if x["groupe"] == "git:" + "f" * 40)["origine"]["earlier"] is True
    vue["deploiements"] = [x for x in vue["deploiements"] if x["groupe"] != "git:" + "f" * 40]
    # Acceptation du déploiement : l'ordre désigne ses trois écarts (deux appareils).
    r = http.post("/v1/projets/dep/derive/acceptation", json={"derives": vue["deploiements"][0]["derives"]}, headers=auth)
    assert r.status_code == 201, r.text
    assert len(json.loads(de64(r.json()["octets"]))["params"]["drifts"].split(",")) == 3
    # Fermetures signées : l'alerte du déploiement reste jusqu'au dernier écart, puis se résout.
    for sujet, controle in (("compose/api", "image"), ("compose/api", "container")):
        await ws.send(json.dumps(_avis(a, "dep", sujet, controle, statut="resolved", resolution="accepted", ordre=r.json()["id"])))
    assert await _attendre(lambda: any("1 écart(s)" in x["detail"] for x in _alertes(http, auth) if x["titre"].startswith("Déploiement reconnu · dep · ddddddd")))
    await ws.send(json.dumps(_avis(a, "dep", "compose/worker", "image", statut="resolved", resolution="accepted", ordre=r.json()["id"])))
    assert await _attendre(lambda: not any(x["titre"].startswith("Déploiement reconnu · dep · ddddddd") for x in _alertes(http, auth)))
    await ws.close()
