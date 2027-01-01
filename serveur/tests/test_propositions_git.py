"""Déploiement préparé à partir de Git — ce que fait le CENTRAL : message « git_update » nettoyé par liste blanche, proposition
gardée et présentée, remplacée par un commit plus récent, close au déploiement ; CI en échec : pas de proposition à signer
et alerte « ci » (résolue au commit suivant qui passe) ; « Relire et signer » prépare MAINTENANT l'ordre de la procédure,
pré-rempli, par le chemin d'une procédure (rien n'est préparé d'office) ; message « à signer » des canaux ; cloisonnement.
Ce que l'AGENT garantit (jeton gardé, CI lue, services déduits, une annonce par état) est essayé en Go
(internal/surveillancegit)."""

import json

import pytest
from conftest import inscrire
from test_connexion import _attendre
from test_domaine import entreprise
from test_procedures import _agent
from test_surveillance import _alertes, _types

from kantama_central import canaux, propositions_git
from outils import de64

A, B, C = "a" * 40, "b" * 40, "c" * 40
DEPLOYE = "0" * 40
DECLS = [
    {
        "id": "core.compose.deploy",
        "label": "Déployer un commit (compose)",
        "level": "single",
        "environments": ["production"],
        "params": [
            {"name": "commit", "type": "string", "required": True, "pattern": "[0-9a-f]{40}", "max_length": 40},
            {"name": "services", "type": "string", "required": True, "pattern": "[a-z][a-z0-9_-]*(?:,[a-z][a-z0-9_-]*)*", "max_length": 4096},
            {"name": "after_deploy", "type": "choice", "required": True, "choices": ["nginx.reload"]},
        ],
    },
    {
        "id": "core.procedure.run",
        "label": "Exécuter une procédure",
        "level": "single",
        "environments": [],
        "params": [
            {"name": "procedure", "type": "choice", "required": True, "choices": ["mise-en-production"]},
            {"name": "procedure_sha256", "type": "string", "required": True, "pattern": "[0-9a-f]{64}", "max_length": 64},
        ],
    },
]
PROCS = [
    {
        "id": "mise-en-production",
        "label": "Mettre en production",
        "environments": ["production"],
        "sha256": "cd" * 32,
        "steps": [{"action": "core.compose.deploy", "params": {}}],
    }
]


def _maj(commit, etat="success", services=("api_core",), **plus):
    return {
        "type": "git_update",
        "branch": "develop",
        "commit": commit,
        "previous": DEPLOYE,
        "title": f"fix: commit {commit[0]}",
        "author": "Ibrahima",
        "url": f"https://github.com/o/r/commit/{commit}",
        "ci": {"state": etat, "url": "https://github.com/o/r/actions/runs/1", "details": "1 en échec : backend" if etat == "failure" else "ok"},
        "services": list(services),
        "reason": "1 fichier(s) modifié(s)",
        "procedure": "mise-en-production",
        "env": "production",
        "after_deploy": "nginx.reload",
        **plus,
    }


def test_propre_liste_blanche():
    x = propositions_git.propre({**_maj(A), "token": "ghp_SECRET", "url": "javascript:alert(1)", "services": ["api_core", "../x", 3]})
    assert "ghp_SECRET" not in json.dumps(x) and x["url"] is None and x["services"] == ["api_core"]
    assert propositions_git.propre({**_maj(A), "commit": "pas-un-sha"}) is None
    assert propositions_git.propre({**_maj(A), "ci": {"state": "inventé"}}) is None
    assert propositions_git.propre({"type": "git_update", "branch": "develop", "commit": A, "deployed": True}) == {"commit": A, "branche": "develop", "deploye": True}


def test_texte_des_canaux():
    t = canaux.texte("deploiement.pret", {"titre": "Prêt à signer · kaloum-shop · aaaaaaa fix", "projet": "kaloum-shop", "gravite": "alerte"})
    assert t.startswith("[à signer] Prêt à signer · kaloum-shop") and "/projets/kaloum-shop/procedures" in t


@pytest.mark.asyncio
async def test_proposition_preparee_au_clic(serveur, http):
    pk, auth = inscrire(http, "git-prop")
    entreprise("git-prop", "equipe")
    a, ws = await _agent(serveur, http, auth, "kaloum-shop", procs=PROCS, decls=DECLS)
    url = "/v1/projets/kaloum-shop/propositions-git"
    assert http.get(url, headers=auth).json()["prochaine"] is None

    def prochaine():
        return http.get(url, headers=auth).json()["prochaine"]

    # CI réussie : proposition à signer ; AUCUN ordre n'est préparé d'office.
    await ws.send(json.dumps(_maj(A)))
    assert await _attendre(lambda: (prochaine() or {}).get("commit") == A)
    p = prochaine()
    assert p["statut"] == "en_attente" and p["ci"]["verifiee"] is True and p["services"] == ["api_core"]
    assert "ordre.prepare" not in _types(http, auth)

    # « Relire et signer » : l'ordre de la procédure, pré-rempli (commit, services, gestes après déploiement).
    r = http.post(f"{url}/{p['id']}/preparation", headers=auth)
    assert r.status_code == 201, r.text
    contenu = json.loads(de64(r.json()["octets"]))
    assert contenu["action"] == "core.procedure.run" and contenu["params"]["procedure"] == "mise-en-production"
    assert contenu["steps"] == [{"action": "core.compose.deploy", "params": {"commit": A, "services": "api_core", "after_deploy": "nginx.reload"}}]
    assert "git.ordre_prepare" in _types(http, auth)

    # CI en échec sur un commit plus récent : A remplacé, B non signable, alerte « ci ».
    await ws.send(json.dumps(_maj(B, "failure")))
    assert await _attendre(lambda: (prochaine() or {}).get("commit") == B)
    assert prochaine()["statut"] == "ci_en_echec"
    hist = {x["commit"]: x["statut"] for x in http.get(url, headers=auth).json()["historique"]}
    assert hist[A] == "depassee"
    assert await _attendre(lambda: any(x["regle"] == "ci" for x in _alertes(http, auth)))
    r = http.post(f"{url}/{prochaine()['id']}/preparation", headers=auth)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "proposition_close"

    # Commit suivant sans CI (ou facturation bloquée) : à signer, marqué non vérifié ; l'alerte « ci » se résout.
    await ws.send(json.dumps(_maj(C, "blocked")))
    assert await _attendre(lambda: (prochaine() or {}).get("commit") == C)
    assert prochaine()["statut"] == "en_attente" and prochaine()["ci"]["verifiee"] is False
    assert await _attendre(lambda: not any(x["regle"] == "ci" for x in _alertes(http, auth)))

    # Rien à reconstruire (documentation seule) : la préparation le dit, rien n'est préparé.
    await ws.send(json.dumps(_maj("d" * 40, services=())))
    assert await _attendre(lambda: (prochaine() or {}).get("commit") == "d" * 40)
    r = http.post(f"{url}/{prochaine()['id']}/preparation", headers=auth)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "rien_a_reconstruire"

    # Le commit tourne : proposition close.
    await ws.send(json.dumps({"type": "git_update", "branch": "develop", "commit": "d" * 40, "deployed": True}))
    assert await _attendre(lambda: prochaine() is None)
    hist = {x["commit"]: x["statut"] for x in http.get(url, headers=auth).json()["historique"]}
    assert hist["d" * 40] == "deployee" and hist[C] == "depassee"

    # Cloisonnement : un autre espace ne voit ni le projet ni la proposition.
    _, auth2 = inscrire(http, "git-prop-autre")
    assert http.get(url, headers=auth2).status_code == 404
    await ws.close()
