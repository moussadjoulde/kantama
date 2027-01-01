"""Formules et droits (docs/protocole-central-agent.md §36) : limites, essai Équipe et son échéance, retour à Solo
sans perte, commande d'administration, et la règle absolue : une limite ne bloque JAMAIS un ordre."""

import asyncio
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import time

import asyncpg
import pytest
from conftest import BASE_TEST, inscrire
from test_connexion import _attendre, _ouvrir
from test_mobile import expo  # noqa: F401  (fixture : serveur Expo factice)
from test_ordres import DECLARATIONS

from kantama_central.formules import DROITS, LimiteAtteinte
from outils import AgentFactice, b64, de64, ordre

ICI = pathlib.Path(__file__).resolve().parent.parent
JOUR = 86400


async def _sql(requete: str, *args):
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    try:
        return await c.fetch(requete, *args)
    finally:
        await c.close()


def _cli(*args: str, env: dict | None = None) -> dict:
    """Commande d'administration, lancée comme l'exploitant la lance (processus à part, même base)."""
    e = {**os.environ, "KANTAMA_BASE_URL": os.environ["KANTAMA_BASE_URL"], "PYTHONIOENCODING": "utf-8", **(env or {})}
    r = subprocess.run([sys.executable, str(ICI / "outils" / "formule.py"), *args], capture_output=True, env=e, timeout=60)
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")
    return json.loads(r.stdout.decode("utf-8"))


def _manifeste(projet: str) -> dict:
    return {"project": projet, "sha256": "ab" * 32, "environments": ["staging", "production"], "actions": [d["id"] for d in DECLARATIONS], "declarations": DECLARATIONS}


def _enroler(http, auth, code: str | None = None) -> tuple[AgentFactice, int, dict]:
    a = AgentFactice()
    if code is None:
        r = http.post("/v1/agents/codes", headers=auth)
        if r.status_code != 201:
            return a, r.status_code, r.json()
        code = r.json()["code"]
    r = http.post("/v1/agents/enrolement", json=a.enrolement(code))
    if r.status_code == 201:
        a.id = r.json()["agent_id"]
    return a, r.status_code, r.json()


def _approuver(http, auth, a):
    assert http.post(f"/v1/agents/{a.id}/approbation", json={"fingerprint": a.empreinte}, headers=auth).status_code == 200


async def _annoncer(ws, projet: str):
    await ws.send(json.dumps({"type": "inventory", "services": [], "manifest": _manifeste(projet)}))


def _formule(http, auth) -> dict:
    r = http.get("/v1/formule", headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _types(http, auth) -> list[str]:
    return [e["type"] for e in http.get("/v1/journal?derniers=500", headers=auth).json()]


def _signer_et_relayer(http, auth, pk, projet: str) -> dict:
    """Prépare puis signe un ordre (une passkey) : le parcours ordinaire de la console."""
    r = http.post(
        "/v1/ordres/preparation", json={"projet": projet, "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth
    )
    assert r.status_code == 201, r.text
    o = r.json()
    r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


# ── Table des droits : la seule source, alignée sur ce que promet le site ─────
def test_table_des_droits_alignee_sur_le_site():
    assert (DROITS["solo"].membres, DROITS["solo"].projets, DROITS["solo"].agents) == (1, 3, 2)
    for f in ("equipe", "entreprise"):
        assert (DROITS[f].membres, DROITS[f].projets, DROITS[f].agents) == (None, None, None)
    assert [DROITS[f].retention_journaux_j for f in DROITS] == [7, 30, 365]
    assert [DROITS[f].restaurations for f in DROITS] == ["manuelle", "hebdomadaire", "quotidienne"]
    # Le comparatif de la page /tarifs (docs/ecrans/site/tarifs.py) dit la même chose, ligne par ligne.
    site = ICI.parent / "docs" / "ecrans" / "site"
    if not (site / "tarifs.py").exists():
        pytest.skip("maquette du site absente (dépôt public) : la page générée seule est publiée")
    sys.path.insert(0, str(site))
    try:
        spec = importlib.util.spec_from_file_location("tarifs_site", site / "tarifs.py")
        tarifs = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tarifs)
    finally:
        sys.path.remove(str(site))
    lignes = {n: (a, b, c) for _, _, ls in tarifs.COMPARATIF for n, a, b, c in ls}

    def cellule(v):
        return "illimités" if v is None else str(v)

    for ligne, champ in (("Projets", "projets"), ("Agents", "agents"), ("Membres", "membres")):
        assert lignes[ligne] == tuple(cellule(getattr(DROITS[f], champ)) for f in DROITS), ligne
    assert lignes["Export de l'Activité"] == tuple("o" if DROITS[f].export_activite else "" for f in DROITS)
    # Lot D : la rétention porte sur l'Activité ; Solo garde les essais que planifie test_every (rien de retiré).
    assert lignes["Rétention de l'Activité"] == tuple("1 an" if DROITS[f].retention_journaux_j == 365 else f"{DROITS[f].retention_journaux_j} jours" for f in DROITS)
    assert lignes["Essais de restauration automatiques"] == ("selon kantama.yaml", "chaque semaine", "chaque jour")
    assert lignes["Rôles par environnement"] == tuple("o" if DROITS[f].roles_par_environnement else "" for f in DROITS)
    assert lignes["Signataires multiples par action"] == tuple("o" if DROITS[f].signataires_multiples else "" for f in DROITS)
    assert lignes["Authentification unique (SSO)"] == tuple("o" if DROITS[f].sso else "" for f in DROITS)
    assert lignes["Domaine et marque personnalisés"] == tuple("o" if DROITS[f].domaine_personnalise else "" for f in DROITS)
    assert lignes["Mode hors ligne (ordres signés en différé)"] == tuple("o" if DROITS[f].hors_ligne else "" for f in DROITS)
    # Lot I : politiques signées — gel partout, plages en Équipe, règles par action en Entreprise.
    rang = {"gel": 0, "plages": 1, "completes": 2}
    assert lignes["Gel de production signé, appliqué par l'agent"] == ("o", "o", "o")
    assert lignes["Plages horaires signées"] == tuple("o" if rang[DROITS[f].politiques] >= 1 else "" for f in DROITS)
    assert lignes["Règles par environnement et par action"] == tuple("o" if rang[DROITS[f].politiques] >= 2 else "" for f in DROITS)
    # Lot K : dérive dans toutes les formules, rapport de conformité en Entreprise.
    assert lignes["Dérive constatée et signée par l'agent"] == tuple("o" if DROITS[f].derive else "" for f in DROITS)
    assert lignes["Rapport de conformité vérifiable hors ligne"] == tuple("o" if DROITS[f].conformite else "" for f in DROITS)


def test_refus_de_limite_explicite():
    e = LimiteAtteinte("membres", DROITS["solo"], 1)
    assert e.status_code == 402 and e.detail["code"] == "limite_formule" and e.detail["ressource"] == "membres" and e.detail["limite"] == 1
    assert "1 membre au plus" in e.detail["message"] and "Rien d'existant n'est bloqué" in e.detail["message"]


def test_solo_par_defaut(http):
    _, auth = inscrire(http, "formule-defaut")
    f = _formule(http, auth)
    assert f["formule"] == "solo" and f["origine"] == "defaut" and f["essai_possible"] is True and f["essai"] is None and f["essai_duree_j"] == 14
    assert f["usage"] == {"membres": 1, "agents": 0, "projets": 0} and f["depassements"] == []
    assert (f["droits"]["projets"], f["droits"]["agents"], f["droits"]["membres"]) == (3, 2, 1)
    assert [x["nom"] for x in f["formules"]] == ["solo", "equipe", "entreprise"]


# ── Agents ──────────────────────────────────────────────────────────────────
def test_limite_des_agents(http):
    _, auth = inscrire(http, "formule-agents")
    # Trois codes émis tant qu'aucun agent n'existe : l'émission n'est refusée qu'une fois la formule pleine.
    codes = [http.post("/v1/agents/codes", headers=auth).json()["code"] for _ in range(3)]
    a1, s1, _ = _enroler(http, auth, codes[0])
    a2, s2, _ = _enroler(http, auth, codes[1])
    assert (s1, s2) == (201, 201)
    # Un agent en attente d'approbation compte : la formule est pleine.
    _, statut, corps = _enroler(http, auth)
    assert statut == 402 and corps["detail"]["code"] == "limite_formule" and corps["detail"]["ressource"] == "agents"
    assert "La formule Solo compte 2 agents au plus" in corps["detail"]["message"]
    # Un code émis plus tôt ne contourne pas la limite, et il n'est pas brûlé par ce refus.
    a3, statut, corps = _enroler(http, auth, codes[2])
    assert statut == 402 and corps["detail"]["ressource"] == "agents"
    # Une place libérée (agent refusé) : le même code sert encore.
    assert http.post(f"/v1/agents/{a2.id}/refus", headers=auth).status_code == 200
    a3, statut, _ = _enroler(http, auth, codes[2])
    assert statut == 201
    assert _formule(http, auth)["usage"]["agents"] == 2
    _approuver(http, auth, a1)
    _approuver(http, auth, a3)


# ── Projets, essai, retour à Solo, et la règle « jamais un ordre bloqué » ────
@pytest.mark.asyncio
async def test_projets_essai_et_retour_a_solo_sans_perte(serveur, http):
    pk, auth = inscrire(http, "formule-projets")
    a, statut, _ = _enroler(http, auth)
    assert statut == 201
    _approuver(http, auth, a)
    ws = await _ouvrir(serveur, a)
    await ws.recv()  # ready
    # Un agent peut annoncer plusieurs projets au fil du temps (manifeste renommé) : 3 tiennent dans Solo.
    for p in ("p1", "p2", "p3"):
        await _annoncer(ws, p)
        assert await _attendre(lambda p=p: p in [x["nom"] for x in http.get("/v1/projets", headers=auth).json()])
    # Le 4e est GARDÉ, en attente : il ne compte pas, n'apparaît pas dans la liste, ne prend pas d'ordre préparé.
    await _annoncer(ws, "p4")
    assert await _attendre(lambda: [x["nom"] for x in _formule(http, auth)["projets_en_attente"]] == ["p4"])
    assert [x["nom"] for x in http.get("/v1/projets", headers=auth).json()] == ["p1", "p2", "p3"]
    assert http.get("/v1/projets/p4", headers=auth).json()["environnements"] == ["staging", "production"]  # rien de perdu
    r = http.post("/v1/ordres/preparation", json={"projet": "p4", "env": "production", "action": "core.service.restart", "params": {"service": "api_core"}}, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["code"] == "limite_formule" and "p4 attend une place" in r.json()["detail"]["message"]
    assert "projet.en_attente" in _types(http, auth)
    # Ses inventaires suivants restent tenus.
    await _annoncer(ws, "p4")
    assert await _attendre(lambda: [x["nom"] for x in _formule(http, auth)["projets_en_attente"]] == ["p4"])

    # Essai Équipe : immédiat ; le projet en attente est admis tout de suite.
    r = http.post("/v1/formule/essai", headers=auth)
    assert r.status_code == 200, r.text
    f = r.json()
    assert f["formule"] == "equipe" and f["origine"] == "essai" and f["essai"]["actif"] is True and f["essai"]["jours_restants"] == 14
    assert f["essai_possible"] is False and f["projets_en_attente"] == [] and f["usage"]["projets"] == 4
    assert [x["nom"] for x in http.get("/v1/projets", headers=auth).json()] == ["p1", "p2", "p3", "p4"]
    assert http.post("/v1/formule/essai", headers=auth).status_code == 409  # une seule fois
    # En Équipe, un 3e agent s'ajoute.
    b, statut, _ = _enroler(http, auth)
    assert statut == 201
    _approuver(http, auth, b)

    # Retour à Solo : pas de période payée → tout de suite. RIEN n'est supprimé ni mis hors service.
    r = http.post("/v1/formule/retour-solo", headers=auth)
    assert r.status_code == 200, r.text
    f = r.json()
    assert f["formule"] == "solo" and f["programme"] is None and f["essai"]["actif"] is False and f["essai_possible"] is False
    assert f["usage"] == {"membres": 1, "agents": 2, "projets": 4} and f["depassements"] == ["projets"]
    assert [x["nom"] for x in http.get("/v1/projets", headers=auth).json()] == ["p1", "p2", "p3", "p4"]
    assert http.post("/v1/formule/essai", headers=auth).status_code == 409  # l'essai ne se reprend pas
    assert http.post("/v1/formule/retour-solo", headers=auth).status_code == 409
    # Ce qui dépasse n'ajoute plus rien : ni agent, ni projet nouveau.
    assert http.post("/v1/agents/codes", headers=auth).status_code == 402
    await _annoncer(ws, "p5")
    assert await _attendre(lambda: [x["nom"] for x in _formule(http, auth)["projets_en_attente"]] == ["p5"])

    # RÈGLE ABSOLUE : sur ce qui existe, la limite ne bloque jamais un ordre — ni la préparation, ni la
    # signature, ni le relais, ni le reçu — même au-delà de la formule (4 projets en Solo).
    o = _signer_et_relayer(http, auth, pk, "p4")
    assert o["statut"] == "sent"
    recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
    assert recu["type"] == "order"
    octets = de64(recu["envelope"]["order"])
    await ws.send(json.dumps(a.recu(octets, "accepted")))
    assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "accepted")
    # Une enveloppe déjà signée se relaie aussi telle quelle (chemin du lot 1).
    brut = ordre(a.empreinte)
    r = http.post(f"/v1/agents/{a.id}/ordres", json={"envelope": {"order": b64(brut), "approvals": [pk.approbation(brut)]}}, headers=auth)
    assert r.status_code == 202 and r.json()["statut"] == "sent"
    assert json.loads(await asyncio.wait_for(ws.recv(), 5))["type"] == "order"
    # La confiance des agents se gère toujours, même pour un projet en attente (core.trust.*, core.project.*).
    r = http.post("/v1/ordres/preparation", json={"projet": "p5", "env": "production", "action": "core.project.pause", "params": {}}, headers=auth)
    assert r.status_code == 422 and "liste fermée" in r.text  # passé la formule ; seule la déclaration manque ici
    await ws.close()

    types = _types(http, auth)
    for t in ("formule.essai_commence", "formule.changee", "projet.admis", "projet.en_attente"):
        assert t in types
    assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    changements = [e["data"] for e in http.get("/v1/journal?derniers=500", headers=auth).json() if e["type"] == "formule.changee"]
    assert [(x["de"], x["vers"], x["origine"]) for x in changements] == [("solo", "equipe", "essai"), ("equipe", "solo", "defaut")]


# ── Échéance de l'essai : horloge injectable, jamais d'attente réelle ─────────
def test_echeance_de_l_essai_par_la_commande(http, expo):  # noqa: F811
    _, auth = inscrire(http, "formule-echeance")
    assert http.put("/v1/notifications/appareil", json={"jeton": "ExponentPushToken[essai-formule-0001]", "plateforme": "ios"}, headers=auth).status_code == 200
    f = http.post("/v1/formule/essai", headers=auth).json()
    fin = f["essai"]["fin"]
    assert fin - f["essai"]["debut"] == 14 * JOUR
    # La veille de l'échéance : rien ne change.
    assert _cli("echeances", "--a", str(fin - 1), env={"KANTAMA_PUSH_URL": expo.url})["faits"] == []
    assert _formule(http, auth)["formule"] == "equipe"
    # À l'échéance (horloge du calcul avancée de 14 jours) : retour à Solo, avis dans la console, notification.
    faits = _cli("echeances", "--a", str(fin), env={"KANTAMA_PUSH_URL": expo.url})["faits"]
    assert {"espace": "formule-echeance", "evenement": "essai_termine"} in faits
    f = _formule(http, auth)
    assert f["formule"] == "solo" and f["essai"]["actif"] is False and f["essai_possible"] is False
    assert f["avis"]["genre"] == "essai_termine" and f["avis"]["de"] == "equipe"
    m = [x for x in expo.attendre(1) if x["to"] == "ExponentPushToken[essai-formule-0001]"]
    assert m and m[0]["data"] == {"genre": "formule", "id": m[0]["data"]["id"]} and "Rien n'est supprimé" in m[0]["body"]
    assert "formule.essai_termine" in _types(http, auth)
    # L'avis se ferme une fois lu ; l'essai ne se reprend pas.
    assert http.post("/v1/formule/avis/lu", headers=auth).json()["avis"] is None
    assert http.post("/v1/formule/essai", headers=auth).status_code == 409
    # Une seconde passe ne refait rien.
    assert _cli("echeances", "--a", str(fin + JOUR))["faits"] == []


@pytest.mark.asyncio
async def test_echeance_appliquee_par_le_central(http):
    """La boucle du central (KANTAMA_SURVEILLANCE_S=1 dans les essais) applique seule l'échéance."""
    _, auth = inscrire(http, "formule-boucle")
    http.post("/v1/formule/essai", headers=auth)
    await _sql("UPDATE espaces SET essai_fin_le = $1 WHERE slug = 'formule-boucle'", int(time.time()) - 1)  # date d'échéance passée
    assert await _attendre(lambda: _formule(http, auth)["formule"] == "solo", essais=60)
    assert _formule(http, auth)["avis"]["genre"] == "essai_termine"


# ── Commande d'administration et retour programmé ─────────────────────────────
def test_commande_d_administration_et_retour_programme(http):
    _, auth = inscrire(http, "formule-admin")
    # Le passage à Équipe sans essai ni paiement n'existe pas dans la console.
    assert http.post("/v1/formule/equipe", headers=auth).status_code in (404, 405)
    fin = int(time.time()) + 30 * JOUR
    r = _cli("changer", "formule-admin", "entreprise", "--raison", "accord signé", "--jusqua", str(fin))
    assert r["de"] == "solo" and r["vers"] == "entreprise"
    f = _formule(http, auth)
    assert f["formule"] == "entreprise" and f["origine"] == "administration" and f["periode_payee_jusqua"] == fin
    assert f["programme"] == {"formule": "solo", "le": fin} and f["essai_possible"] is False
    ev = [e["data"] for e in http.get("/v1/journal?derniers=50", headers=auth).json() if e["type"] == "formule.changee"]
    assert ev[-1]["par"] == "administration" and ev[-1]["raison"] == "accord signé"
    # « Revenir à Solo » pendant une période payée : programmé pour sa fin, pas tout de suite.
    assert http.delete("/v1/formule/programme", headers=auth).json()["programme"] is None
    f = http.post("/v1/formule/retour-solo", headers=auth).json()
    assert f["formule"] == "entreprise" and f["programme"] == {"formule": "solo", "le": fin}
    assert "formule.retour_programme" in _types(http, auth)
    # À la fin de la période : Solo.
    assert {"espace": "formule-admin", "evenement": "changement_programme"} in _cli("echeances", "--a", str(fin))["faits"]
    f = _formule(http, auth)
    assert f["formule"] == "solo" and f["programme"] is None and f["avis"]["genre"] == "changement_programme"
    assert _cli("voir", "formule-admin")["formule"] == "solo"
