"""Cycle de vie de l'espace (lot D, docs/protocole-central-agent.md §42) : rétention de l'Activité avec point de
reprise, durées selon la formule, minimum garanti des essais de restauration, export vérifiable hors ligne et sans
secret, résiliation (fermetures signées, lecture seule, suppression à J+30 par horloge injectée, factures gardées).

Vrai central, vraie base ; agents factices Ed25519. La garantie « l'agent refuse tout ordre après core.space.close »
est essayée sur le VRAI code de l'agent (Go : internal/central/espace_test.go)."""

import asyncio
import hashlib
import json
import os
import pathlib
import secrets
import subprocess
import sys
import time

import asyncpg
import pytest
from conftest import BASE_TEST, inscrire
from test_connexion import _attendre, _ouvrir
from test_equipe import _confirmer
from test_ordres import DECLARATIONS
from websockets.exceptions import ConnectionClosed

from outils import AgentFactice, b64, de64

ICI = pathlib.Path(__file__).resolve().parent.parent
VERIFICATEUR = ICI.parent / "docs" / "ecrans" / "site" / "verifier_export.py"
JOUR = 86400
FERMER = {"id": "core.space.close", "label": "Fermer l'espace sur cet agent (résiliation)", "level": "single", "environments": [], "params": []}
ROUVRIR = {"id": "core.space.reopen", "label": "Rouvrir l'espace sur cet agent", "level": "single", "environments": [], "params": []}
ESSAI = {
    "id": "core.backup.test",
    "label": "Essai de restauration",
    "level": "single",
    "environments": [],
    "params": [{"name": "backup", "type": "choice", "required": True, "choices": ["base"]}],
}


async def _sql(requete: str, *args):
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    try:
        return await c.fetch(requete, *args)
    finally:
        await c.close()


def sql(requete: str, *args):
    """Requête synchrone, utilisable aussi dans un essai asynchrone (exécutée dans un fil à part)."""
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(1) as f:
        return f.submit(asyncio.run, _sql(requete, *args)).result()


def _cli(outil: str, *args: str) -> dict:
    """Commande d'administration, lancée comme l'exploitant la lance (processus à part, même base)."""
    e = {**os.environ, "KANTAMA_BASE_URL": os.environ["KANTAMA_BASE_URL"], "PYTHONIOENCODING": "utf-8"}
    r = subprocess.run([sys.executable, str(ICI / "outils" / outil), *args], capture_output=True, env=e, timeout=120)
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")
    return json.loads(r.stdout.decode("utf-8"))


def _verification(http, auth) -> dict:
    r = http.get("/v1/journal/verification", headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _types(http, auth) -> list[str]:
    return [e["type"] for e in http.get("/v1/journal?derniers=500", headers=auth).json()]


def _manifeste(projet: str, declarations: list) -> dict:
    return {"project": projet, "sha256": "ab" * 32, "environments": ["staging", "production"], "actions": [d["id"] for d in declarations], "declarations": declarations}


def _enroler(http, auth) -> AgentFactice:
    a = AgentFactice()
    code = http.post("/v1/agents/codes", headers=auth).json()["code"]
    r = http.post("/v1/agents/enrolement", json=a.enrolement(code))
    assert r.status_code == 201, r.text
    a.id = r.json()["agent_id"]
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte}, headers=auth).status_code == 200
    return a


async def _agent(serveur, http, auth, projet: str, declarations: list, inventaire: dict | None = None):
    a = _enroler(http, auth)
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste(projet, declarations), **(inventaire or {})}))
    assert await _attendre(lambda: projet in [p["nom"] for p in http.get("/v1/projets", headers=auth).json()])
    return a, ws


def _signer(http, auth, pk, o: dict) -> dict:
    r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _resultat(agent: AgentFactice, octets: bytes, statut: str = "succeeded") -> dict:
    o = json.loads(octets)
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": statut,
            "target": "compose api_core",
            "started_at": int(time.time()) - 1,
            "finished_at": int(time.time()),
        }
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


def _verifier_hors_ligne(export: dict, dossier: pathlib.Path) -> subprocess.CompletedProcess:
    """Le vérificateur PUBLIÉ dans la documentation, lancé comme un client le lancerait (processus à part)."""
    f = dossier / f"export-{secrets.token_hex(4)}.json"
    f.write_text(json.dumps(export, ensure_ascii=False), encoding="utf-8")
    return subprocess.run(
        [sys.executable, "-I", "-X", "utf8", str(VERIFICATEUR), str(f)], capture_output=True, timeout=120, env={**os.environ, "PYTHONIOENCODING": "utf-8"}
    )


# ── Rétention : point de reprise, chaîne vérifiable, falsification détectée ─────────────────────────
@pytest.mark.asyncio
async def test_purge_avec_point_de_reprise(serveur, http):
    pk, auth = inscrire(http, "cycle-reprise")
    a, ws = await _agent(serveur, http, auth, "cy-reprise", DECLARATIONS)
    r = http.post(
        "/v1/ordres/preparation", json={"projet": "cy-reprise", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    assert r.status_code == 201, r.text
    o = _signer(http, auth, pk, r.json())
    octets = de64(json.loads(await asyncio.wait_for(ws.recv(), 10))["envelope"]["order"])
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    await ws.send(json.dumps({"type": "execution", "order_id": o["id"], "seq": 1, "at": int(time.time() * 1000), "step": "debut", "line": "redémarrage"}))
    await ws.send(json.dumps(_resultat(a, octets)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    await ws.close()
    avant = _verification(http, auth)
    assert avant["intact"] is True and avant["reprise"] is None and avant["retention"]["activite_j"] == 7
    n = avant["evenements"]

    # Solo : 7 jours. À J+8 (horloge injectée), tout ce qui précède est effacé, APRÈS le point de reprise.
    faits = _cli("espace.py", "retention", "--a", str(int(time.time()) + 8 * JOUR), "--espace", "cycle-reprise")["faits"]
    assert len(faits) == 1 and faits[0]["reprise"]["jusqua"] == n and faits[0]["ordres"] == 1 and faits[0]["retention_j"] == 7
    v = _verification(http, auth)
    # Il reste le point de reprise (et ce qui a pu arriver depuis : l'alerte « agent muet » après la déconnexion).
    assert v["intact"] is True and v["reprise"]["jusqua"] == n and v["reprise"]["seq"] == n + 1
    restants = v["evenements"]
    assert http.get("/v1/ordres", headers=auth).json() == []  # reçu, résultat et lignes partis avec l'ordre
    assert sql("SELECT count(*) FROM lignes_execution WHERE ordre_id = $1", o["id"])[0][0] == 0
    # La chaîne continue après le point de reprise.
    http.post("/v1/agents/codes", headers=auth)
    http.post("/v1/retours", json={"texte": "après la purge"}, headers=auth)
    v = _verification(http, auth)
    assert v["intact"] is True and v["evenements"] >= restants + 2 and v["tete"]
    # Rejouée le même jour, la purge n'efface rien de plus récent que la rétention.
    assert _cli("espace.py", "retention", "--espace", "cycle-reprise")["faits"] == []

    espace = sql("SELECT id FROM espaces WHERE slug = 'cycle-reprise'")[0][0]
    # 1. Falsification APRÈS le point de reprise : détectée.
    ligne = sql("SELECT seq, donnees::text FROM journal WHERE espace_id = $1 AND type = 'retour.envoye'", espace)[0]
    sql("UPDATE journal SET donnees = jsonb_set(donnees, '{texte}', '\"autre chose\"') WHERE espace_id = $1 AND seq = $2", espace, ligne[0])
    v = _verification(http, auth)
    assert v["intact"] is False and v["rupture"] == {"seq": ligne[0], "raison": "contenu modifié"}
    sql("UPDATE journal SET donnees = $3::jsonb WHERE espace_id = $1 AND seq = $2", espace, ligne[0], ligne[1])
    assert _verification(http, auth)["intact"] is True
    # 2. Point de reprise modifié (autre empreinte d'ancrage) : détecté.
    sql("UPDATE journal SET donnees = jsonb_set(donnees, '{empreinte}', to_jsonb(repeat('0', 64))) WHERE espace_id = $1 AND type = 'journal.reprise'", espace)
    v = _verification(http, auth)
    assert v["intact"] is False and v["rupture"]["seq"] == n + 1
    sql(
        "UPDATE journal SET donnees = jsonb_set(donnees, '{empreinte}', to_jsonb($2::text)) WHERE espace_id = $1 AND type = 'journal.reprise'",
        espace,
        faits[0]["reprise"]["empreinte"],
    )
    assert _verification(http, auth)["intact"] is True
    # 3. Début effacé SANS point de reprise (quelqu'un efface aussi le point) : détecté.
    sql("DELETE FROM journal WHERE espace_id = $1 AND seq = $2", espace, n + 1)
    v = _verification(http, auth)
    assert v["intact"] is False and v["rupture"]["raison"] == "début effacé sans point de reprise"


# ── Durées selon la formule ─────────────────────────────────────────────────────────────────────────
def test_durees_selon_la_formule(http):
    _, solo = inscrire(http, "cycle-solo")
    _, equipe = inscrire(http, "cycle-equipe")
    _, entreprise = inscrire(http, "cycle-entreprise")
    _, retour = inscrire(http, "cycle-retour")
    for auth in (equipe, retour):
        assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    _cli("formule.py", "changer", "cycle-entreprise", "entreprise", "--raison", "essai du lot D")
    vues = {n: http.get("/v1/formule", headers=a).json()["retention"] for n, a in (("solo", solo), ("equipe", equipe), ("entreprise", entreprise))}
    assert {n: v["activite_j"] for n, v in vues.items()} == {"solo": 7, "equipe": 30, "entreprise": 365}
    # Les occurrences d'erreurs ne sont jamais gardées MOINS longtemps qu'avant (30 et 90 jours) : la formule allonge.
    assert {n: (v["occurrences_erreurs_j"], v["erreurs_j"]) for n, v in vues.items()} == {"solo": (30, 90), "equipe": (30, 90), "entreprise": (365, 365)}
    # Retour à Solo : rien n'est effacé tout de suite ; la purge SUIVANTE applique la nouvelle durée.
    assert http.post("/v1/formule/retour-solo", headers=retour).status_code == 200
    assert _verification(http, retour)["reprise"] is None
    espaces = ["--espace", "cycle-solo", "--espace", "cycle-equipe", "--espace", "cycle-entreprise", "--espace", "cycle-retour"]

    def purges(jours: int) -> set[str]:
        return {f["espace"] for f in _cli("espace.py", "retention", "--a", str(int(time.time()) + jours * JOUR), *espaces)["faits"] if f["reprise"]}

    assert purges(8) == {"cycle-solo", "cycle-retour"}
    assert purges(31) == {"cycle-solo", "cycle-retour", "cycle-equipe"}
    assert purges(366) == {"cycle-solo", "cycle-retour", "cycle-equipe", "cycle-entreprise"}
    for auth in (solo, equipe, entreprise, retour):
        v = _verification(http, auth)
        assert v["intact"] is True and v["reprise"] is not None


# ── Minimum garanti des essais de restauration ──────────────────────────────────────────────────────
@pytest.mark.asyncio
async def test_minimum_garanti_des_restaurations(serveur, http):
    t = int(time.time())
    copie = {"id": "20261113T040000Z-0a1b2c3d", "at": t - 3600, "size": 1000, "sha256": "ab" * 32, "duration_ms": 900, "trigger": "schedule"}
    backup = {"name": "base", "kind": "postgres", "env": "production", "every": 86400, "test_every": 0, "next_at": t + 3600, "running": False, "copies": [copie]}
    decl = [*DECLARATIONS, ESSAI]
    alertes = {}
    for slug, formule in (("cycle-rest-solo", None), ("cycle-rest-equipe", "essai"), ("cycle-rest-entreprise", "entreprise")):
        pk, auth = inscrire(http, slug)
        if formule == "essai":
            http.post("/v1/formule/essai", headers=auth)
        elif formule:
            _cli("formule.py", "changer", slug, formule, "--raison", "essai du lot D")
        a, ws = await _agent(serveur, http, auth, slug, decl, {"backups": [backup]})
        alertes[slug] = (pk, auth, a, ws)

    def en_retard(auth) -> list[dict]:
        return [x for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if (x.get("donnees") or {}).get("essai_garanti") and x["etat"] != "resolue"]

    def passe(jours: float):
        _cli("espace.py", "essais", "--a", str(int(time.time() + jours * JOUR)), *sum((["--espace", s] for s in alertes), []))

    passe(0)  # la copie a une heure : personne n'est en retard
    assert all(en_retard(x[1]) == [] for x in alertes.values())
    passe(2)  # Entreprise : un essai réussi chaque jour → en retard ; Équipe (7 jours) non ; Solo jamais
    assert en_retard(alertes["cycle-rest-solo"][1]) == [] and en_retard(alertes["cycle-rest-equipe"][1]) == []
    (al,) = en_retard(alertes["cycle-rest-entreprise"][1])
    assert al["titre"].endswith("essai de restauration en retard") and "test_every: 24h" in al["detail"] and "sans signature" in al["detail"]
    passe(8)
    (al,) = en_retard(alertes["cycle-rest-equipe"][1])
    assert al["donnees"]["preparer"] == {"projet": "cycle-rest-equipe", "env": "production", "action": "core.backup.test", "params": {"backup": "base"}}
    assert en_retard(alertes["cycle-rest-solo"][1]) == []  # Solo garde ce que déclare kantama.yaml (rien n'est imposé, rien n'est retiré)

    # « Préparer l'essai » : la proposition devient un ordre à relire et SIGNER ; rien n'est lancé sans passkey.
    pk, auth, a, ws = alertes["cycle-rest-equipe"]
    r = http.post("/v1/ordres/preparation", json=al["donnees"]["preparer"], headers=auth)
    assert r.status_code == 201 and r.json()["statut"] == "draft" and r.json()["action"] == "core.backup.test"
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(ws.recv(), 0.5)  # non signé : rien n'est parti vers l'agent
    # Un essai réussi (avis signé du planning de l'agent) résout l'alerte.
    bilan = {
        "name": "base",
        "kind": "postgres",
        "trigger": "schedule",
        "test": {"at": int(time.time()), "status": "succeeded", "backup_id": copie["id"], "duration_ms": 5000},
    }
    avis = json.dumps(
        {
            "v": 1,
            "agent": a.empreinte,
            "kind": "backup.test",
            "project": "cycle-rest-equipe",
            "env": "production",
            "status": "succeeded",
            "backup": bilan,
            "at": int(time.time()),
        }
    ).encode()
    await ws.send(json.dumps({"type": "notice", "notice": b64(avis), "signature": a.signer(b"kantama/avis/v1", avis)}))
    assert await _attendre(lambda: en_retard(auth) == [])
    for x in alertes.values():
        await x[3].close()


# ── Export : vérifiable hors ligne, sans secret ─────────────────────────────────────────────────────
@pytest.mark.asyncio
async def test_export_verifiable_sans_secret(serveur, http, tmp_path):
    pk, auth = inscrire(http, "cycle-export")
    jeton_session = auth["Authorization"].split()[1]
    r = http.get("/v1/activite/export", headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "export"  # Solo : pas d'export
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200
    # Des secrets dans l'espace : webhook, jeton d'assistant, jeton de tâche, session.
    webhook = http.put("/v1/webhook", json={"url": "http://127.0.0.1:9/recepteur"}, headers=auth).json()["secret"]
    mcp = http.post("/v1/assistants", json={"nom": "Claude", "portee": "lecture", "duree_j": 7}, headers=auth)
    assert mcp.status_code == 201, mcp.text
    jeton_mcp = mcp.json()["jeton"]
    a, ws = await _agent(serveur, http, auth, "cy-export", DECLARATIONS)
    r = http.post(
        "/v1/ordres/preparation", json={"projet": "cy-export", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    o = _signer(http, auth, pk, r.json())
    octets = de64(json.loads(await asyncio.wait_for(ws.recv(), 10))["envelope"]["order"])
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    await ws.send(json.dumps({"type": "execution", "order_id": o["id"], "seq": 1, "at": int(time.time() * 1000), "step": "sortie", "line": "api_core redémarré"}))
    await ws.send(json.dumps(_resultat(a, octets)))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")
    assert await _attendre(lambda: sql("SELECT count(*) FROM lignes_execution WHERE ordre_id = $1", o["id"])[0][0] == 1)
    await ws.close()

    r = http.get("/v1/activite/export?format=json", headers=auth)
    assert r.status_code == 200 and "attachment" in r.headers["content-disposition"] and r.headers["cache-control"] == "no-store"
    x = r.json()
    assert x["format"] == "kantama/export-activite/v1" and x["journal"]["intact"] is True and x["journal"]["reprise"] is None
    (eo,) = x["ordres"]
    assert eo["recu"] and eo["resultat"] and eo["lignes"][0]["texte"] == "api_core redémarré" and eo["approbations"][0]["nom"] == "Ibrahima D."
    v = _verifier_hors_ligne(x, tmp_path)
    assert v.returncode == 0, v.stdout.decode("utf-8") + v.stderr.decode("utf-8")
    assert "Export vérifié" in v.stdout.decode("utf-8")
    csv = http.get("/v1/activite/export?format=csv", headers=auth)
    assert csv.status_code == 200 and csv.headers["content-type"].startswith("text/csv")
    lignes = csv.text.lstrip("﻿").splitlines()
    assert lignes[0] == "seq,date_utc,type,par,details,empreinte" and len(lignes) == len(x["journal"]["evenements"]) + 1
    # Aucun secret, ni dans le JSON ni dans le CSV (seuls les débuts « pour reconnaître » sont gardés au central).
    for s in (webhook, jeton_mcp, jeton_session, webhook[6:], jeton_mcp[5:]):
        assert s not in r.text and s not in csv.text

    # Falsifications : le vérificateur les voit.
    faux = json.loads(r.text)
    faux["journal"]["evenements"][2]["data"]["par"] = "quelqu'un d'autre"
    assert _verifier_hors_ligne(faux, tmp_path).returncode == 1
    faux = json.loads(r.text)
    recu = json.loads(de64(faux["ordres"][0]["recu"]["octets"]))
    recu["status"] = "refused"
    faux["ordres"][0]["recu"]["octets"] = b64(json.dumps(recu).encode())
    sortie = _verifier_hors_ligne(faux, tmp_path)
    assert sortie.returncode == 1 and "non signé par l'agent" in sortie.stdout.decode("utf-8")
    faux = json.loads(r.text)
    faux["ordres"][0]["octets"] = b64(de64(faux["ordres"][0]["octets"]).replace(b"api_core", b"api_paym"))
    assert _verifier_hors_ligne(faux, tmp_path).returncode == 1

    # Après une purge (Équipe : 30 jours), l'export part du point de reprise et reste vérifiable.
    _cli("espace.py", "retention", "--a", str(int(time.time()) + 31 * JOUR), "--espace", "cycle-export")
    http.post("/v1/retours", json={"texte": "après la purge"}, headers=auth)
    x = http.get("/v1/activite/export", headers=auth).json()
    assert x["journal"]["reprise"]["jusqua"] > 0 and x["ordres"] == []
    v = _verifier_hors_ligne(x, tmp_path)
    assert v.returncode == 0 and "point de reprise" in v.stdout.decode("utf-8"), v.stdout.decode("utf-8")


# ── Résiliation ─────────────────────────────────────────────────────────────────────────────────────
def _facturation_en_cours(espace_id: str) -> tuple[str, str]:
    """Un abonnement actif, une facture réglée (et son paiement) et une facture à régler, posés en base."""
    t = int(time.time())
    rang = secrets.randbelow(10**6)
    payee, due = f"fac_{secrets.token_hex(6)}", f"fac_{secrets.token_hex(6)}"
    sql(
        "INSERT INTO abonnements (id, espace_id, formule, cycle, devise, moyen, etat, periode_debut, periode_fin, membres_factures, cree_le, maj_le) "
        "VALUES ($1, $2, 'equipe', 'mois', 'EUR', 'carte', 'actif', $3, $4, '[]'::jsonb, $3, $3)",
        f"abo_{secrets.token_hex(6)}",
        espace_id,
        t - 10 * JOUR,
        t + 20 * JOUR,
    )
    for fid, etat, k in ((payee, "payee", 0), (due, "a_regler", 1)):
        sql(
            "INSERT INTO factures (id, espace_id, genre, numero, annee, rang, etat, formule, cycle, devise, total, lignes, membres, cree_le) "
            "VALUES ($1, $2, 'echeance', $3, 1999, $4, $5, 'equipe', 'mois', 'EUR', 1900, '[]'::jsonb, '[]'::jsonb, $6)",
            fid,
            espace_id,
            f"F1999-{rang + k:07d}",
            rang + k,
            etat,
            t,
        )
    sql(
        "INSERT INTO paiements (id, espace_id, facture_id, prestataire, moyen, etat, montant, devise, hors_session, cree_le, maj_le) "
        "VALUES ($1, $2, $3, 'virement', 'virement', 'valide', 1900, 'EUR', false, $4, $4)",
        f"pai_{secrets.token_hex(6)}",
        espace_id,
        payee,
        t,
    )
    return payee, due


@pytest.mark.asyncio
async def test_resiliation_lecture_seule_puis_suppression(serveur, http):
    pk, auth = inscrire(http, "cycle-resil", "cycle-resil@exemple.com")
    assert http.post("/v1/formule/essai", headers=auth).status_code == 200  # plus de deux agents
    espace_id = http.get("/v1/espace", headers=auth).json()["id"]
    capable = [*DECLARATIONS, FERMER, ROUVRIR]
    a, ws_a = await _agent(serveur, http, auth, "cy-a", capable)
    b, ws_b = await _agent(serveur, http, auth, "cy-b", capable)
    ancien, ws_c = await _agent(serveur, http, auth, "cy-ancien", DECLARATIONS)  # version d'avant le lot D
    await ws_b.close()  # B sera injoignable au moment de la résiliation
    brouillon = http.post(
        "/v1/ordres/preparation", json={"projet": "cy-a", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    ).json()
    payee, due = _facturation_en_cours(espace_id)

    # Sans fermetures signées, la résiliation est refusée : dès qu'elle a lieu, les agents doivent refuser tout ordre.
    # Un assistant branché avant la résiliation (jeton MCP en lecture).
    jeton = http.post("/v1/assistants", json={"nom": "Assistant", "portee": "lecture", "duree_j": 30}, headers=auth).json()
    conf = _confirmer(http, auth, pk, "espace.resiliation", espace_id)
    r = http.post("/v1/espace/resiliation", json={"nom": "cycle-resil", "confirmation": conf}, headers=auth)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "fermetures_a_signer" and len(r.json()["detail"]["agents"]) == 2
    prep = http.post("/v1/espace/resiliation/preparation", headers=auth).json()
    assert {o["agent_id"] for o in prep["ordres"]} == {a.id, b.id} and [x["id"] for x in prep["anciens"]] == [ancien.id]
    for o in prep["ordres"]:
        contenu = json.loads(de64(o["octets"]))
        assert contenu["action"] == "core.space.close" and 30 * JOUR <= contenu["expires_at"] - contenu["issued_at"] < 31 * JOUR
        assert _signer(http, auth, pk, o)["statut"] == "retenu"  # signé, mais RETENU jusqu'à la résiliation
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(ws_a.recv(), 0.5)
    # Une seconde préparation reprend les mêmes ordres (rien n'est à resigner).
    assert {o["id"] for o in http.post("/v1/espace/resiliation/preparation", headers=auth).json()["ordres"]} == {o["id"] for o in prep["ordres"]}

    conf = _confirmer(http, auth, pk, "espace.resiliation", espace_id)
    assert http.post("/v1/espace/resiliation", json={"nom": "Cycle", "confirmation": conf}, headers=auth).status_code == 422
    conf = _confirmer(http, auth, pk, "espace.resiliation", espace_id)
    r = http.post("/v1/espace/resiliation", json={"nom": "cycle-resil", "confirmation": conf}, headers=auth)
    assert r.status_code == 200, r.text
    vue = r.json()
    assert vue["resilie_le"] and vue["lecture_jusqua"] - vue["resilie_le"] == 30 * JOUR and [x["id"] for x in vue["anciens"]] == [ancien.id]
    assert {x["id"]: x["sait_fermer"] for x in vue["agents"]} == {a.id: True, b.id: True, ancien.id: False}  # l'agent ancien est SIGNALÉ
    # A, connecté, reçoit sa fermeture tout de suite.
    m = json.loads(await asyncio.wait_for(ws_a.recv(), 10))
    fa = de64(m["envelope"]["order"])
    assert json.loads(fa)["action"] == "core.space.close"
    await ws_a.send(json.dumps(a.recu(fa, "accepted")))
    await ws_a.send(
        json.dumps({"type": "inventory", "services": [], "manifest": _manifeste("cy-a", capable), "space_state": {"closed": True, "closed_at": int(time.time())}})
    )
    assert await _attendre(lambda: next(x for x in http.get("/v1/espace", headers=auth).json()["agents"] if x["id"] == a.id)["ferme"] is True)
    # B, injoignable, la reçoit à sa reconnexion.
    ws_b = await _ouvrir(serveur, b)
    assert json.loads(await ws_b.recv())["type"] == "ready"
    m = json.loads(await asyncio.wait_for(ws_b.recv(), 10))
    assert m["type"] == "order" and json.loads(de64(m["envelope"]["order"]))["action"] == "core.space.close"
    # Les ordres en cours sont abandonnés ; rien d'autre ne part.
    assert http.get(f"/v1/ordres/{brouillon['id']}", headers=auth).json()["statut"] == "abandoned"
    types = _types(http, auth)
    assert "espace.resilie" in types and "ordre.retenu" in types

    # Lecture seule : consultation et export (même sans le droit d'export), rien d'autre.
    moi = http.get("/v1/moi", headers=auth).json()
    assert moi["resiliation"]["lecture_jusqua"] == vue["lecture_jusqua"]
    for methode, chemin, corps in (
        ("POST", "/v1/agents/codes", None),
        ("POST", "/v1/ordres/preparation", {"projet": "cy-a", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}),
        ("POST", "/v1/formule/retour-solo", None),
        ("PUT", "/v1/webhook", {"url": "http://127.0.0.1:9/x"}),
        ("POST", "/v1/membres/invitations", {"nom": "Awa"}),
        ("POST", "/v1/retours", {"texte": "bonjour"}),
    ):
        r = http.request(methode, chemin, json=corps, headers=auth)
        assert r.status_code == 403 and r.json()["detail"]["code"] == "espace_resilie", (chemin, r.text)
    for chemin in ("/v1/projets", "/v1/ordres", "/v1/journal?derniers=10", "/v1/formule", "/v1/facturation", "/v1/espace"):
        assert http.get(chemin, headers=auth).status_code == 200, chemin
    # Révision de D151 (2026-11-17) : couper un accès reste permis pendant la lecture seule (D197 : une limite ne doit jamais
    # empêcher de couper un accès). Avant : 403, et un jeton d'assistant volé lisait l'espace 30 jours sans révocation.
    assert http.post(f"/v1/assistants/{jeton['id']}/revocation", headers=auth).status_code == 200
    assert http.get("/v1/assistants", headers=auth).json()["jetons"][0]["etat"] != "actif"
    x = http.get("/v1/activite/export", headers=auth)
    assert x.status_code == 200 and x.json()["espace"]["resilie_le"] == vue["resilie_le"]
    # L'abonnement s'arrête, sans remboursement ; plus rien n'est dû.
    assert sql("SELECT etat, fin_motif FROM abonnements WHERE espace_id = $1", espace_id)[0][0] == "termine"
    assert {r_[0]: r_[1] for r_ in sql("SELECT id, etat FROM factures WHERE espace_id = $1", espace_id)} == {payee: "payee", due: "annulee"}
    # Rien n'est purgé pendant la lecture seule : tout reste exportable.
    assert _cli("espace.py", "retention", "--a", str(int(time.time()) + 20 * JOUR), "--espace", "cycle-resil")["faits"] == []

    # Suppression définitive par la boucle (horloge injectée) : pas avant 30 jours.
    assert _cli("espace.py", "suppressions", "--a", str(int(time.time()) + 29 * JOUR), "--espace", "cycle-resil")["faits"] == []
    (fait,) = _cli("espace.py", "suppressions", "--a", str(int(time.time()) + 31 * JOUR), "--espace", "cycle-resil")["faits"]
    assert fait["espace"] == "cycle-resil" and sorted(fait["factures_gardees"]) == sorted(
        r_[0] for r_ in sql("SELECT numero FROM factures WHERE espace_id = $1", espace_id)
    )
    for table in ("journal", "ordres", "agents", "utilisateurs", "projets", "webhooks", "abonnements", "alertes", "sessions"):
        col = "espace_id" if table != "sessions" else "utilisateur_id"
        if table == "sessions":
            assert sql("SELECT count(*) FROM sessions s JOIN utilisateurs u ON u.id = s.utilisateur_id WHERE u.espace_id = $1", espace_id)[0][0] == 0
        else:
            assert sql(f"SELECT count(*) FROM {table} WHERE {col} = $1", espace_id)[0][0] == 0, table
    # Les factures (et leurs règlements) restent : obligation légale. L'espace n'est plus qu'une ligne anonyme.
    assert len(sql("SELECT id FROM factures WHERE espace_id = $1", espace_id)) == 2 and len(sql("SELECT id FROM paiements WHERE espace_id = $1", espace_id)) == 1
    e = sql("SELECT slug, nom, supprime_le FROM espaces WHERE id = $1", espace_id)[0]
    assert e[0] != "cycle-resil" and e[1] == "Espace supprimé" and e[2]
    assert http.get("/v1/moi", headers=auth).status_code == 401
    # L'adresse et l'e-mail sont libérés ; les agents de l'espace n'ont plus d'identité au central.
    inscrire(http, "cycle-resil", "cycle-resil@exemple.com")
    for ws in (ws_b, ws_c):  # au battement suivant, le canal est fermé (4403)
        await ws.send(json.dumps({"type": "heartbeat", "at": int(time.time())}))
        with pytest.raises(ConnectionClosed):
            for _ in range(20):
                await asyncio.wait_for(ws.recv(), 5)


@pytest.mark.asyncio
async def test_reouverture_pendant_la_lecture_seule(serveur, http):
    pk, auth = inscrire(http, "cycle-rouvrir")
    espace_id = http.get("/v1/espace", headers=auth).json()["id"]
    a, ws = await _agent(serveur, http, auth, "cy-rouvrir", [*DECLARATIONS, FERMER, ROUVRIR])
    (o,) = http.post("/v1/espace/resiliation/preparation", headers=auth).json()["ordres"]
    _signer(http, auth, pk, o)
    r = http.post("/v1/espace/resiliation", json={"nom": "cycle-rouvrir", "confirmation": _confirmer(http, auth, pk, "espace.resiliation", espace_id)}, headers=auth)
    assert r.status_code == 200, r.text
    fa = de64(json.loads(await asyncio.wait_for(ws.recv(), 10))["envelope"]["order"])
    await ws.send(json.dumps(a.recu(fa, "accepted")))
    # Pendant la lecture seule, la réouverture se prépare (et se signe) chez l'agent : le seul autre ordre permis.
    assert (
        http.post("/v1/ordres/preparation", json={"projet": "cy-rouvrir", "env": "staging", "action": "core.space.reopen", "params": {}}, headers=auth).status_code == 201
    )
    # Réouverture (passkey) : l'espace revient, en Solo ; les écritures reprennent.
    r = http.post("/v1/espace/reouverture", json={"confirmation": _confirmer(http, auth, pk, "espace.reouverture", espace_id)}, headers=auth)
    assert r.status_code == 200 and r.json()["resilie_le"] is None
    assert http.post("/v1/agents/codes", headers=auth).status_code == 201
    assert "espace.rouvert" in _types(http, auth)
    # Hors des 30 jours : trop tard.
    r = http.post("/v1/espace/resiliation/preparation", headers=auth).json()
    for o in r["ordres"]:
        _signer(http, auth, pk, o)
    assert (
        http.post(
            "/v1/espace/resiliation", json={"nom": "cycle-rouvrir", "confirmation": _confirmer(http, auth, pk, "espace.resiliation", espace_id)}, headers=auth
        ).status_code
        == 200
    )
    sql("UPDATE espaces SET resilie_le = resilie_le - 31 * 86400 WHERE id = $1", espace_id)
    r = http.post("/v1/espace/reouverture", json={"confirmation": _confirmer(http, auth, pk, "espace.reouverture", espace_id)}, headers=auth)
    assert r.status_code == 410
    await ws.close()


def test_seul_un_gestionnaire_resilie(http):
    """Un lecteur ne résilie pas, ne prépare pas les fermetures."""
    _, auth = inscrire(http, "cycle-gestion")
    espace_id = http.get("/v1/espace", headers=auth).json()["id"]
    sql("UPDATE utilisateurs SET role_espace = 'membre' WHERE espace_id = $1", espace_id)
    assert http.post("/v1/espace/resiliation/preparation", headers=auth).status_code == 403
    assert http.post("/v1/espace/resiliation", json={"nom": "cycle-gestion", "confirmation": {"defi_id": "x", "credential": {}}}, headers=auth).status_code == 403
