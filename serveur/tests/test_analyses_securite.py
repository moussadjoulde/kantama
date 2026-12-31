"""SecureCode (lot 1) — ce que fait le CENTRAL : rapport « security_report » nettoyé par liste blanche (aucune valeur de
secret ne peut y entrer, même si un agent fautif en envoyait), gardé et lu par projet, alertes `faille` ouvertes pour
une faille critique ou un secret nouveaux et résolues quand ils disparaissent, « Analyser maintenant » relayé à l'agent
(lecture seule) et refusé lisiblement quand l'agent n'annonce pas l'analyse. Ce que l'AGENT garantit (Trivy épinglé, sans
socket Docker, rapport sans valeur) est essayé sur son code Go (internal/securecode)."""

import json
import time

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

from kantama_central import analyses_securite


def _rapport(critique=True, secret=True):
    vulns = [
        {
            "id": "CVE-2026-0001",
            "package": "openssl",
            "installed": "3.0.1",
            "fixed": "3.0.9",
            "severity": "HIGH",
            "title": "Lecture hors limites",
            "url": "https://avd.aquasec.com/nvd/cve-2026-0001",
            "in": "alpine 3.20",
        }
    ]
    if critique:
        vulns.insert(
            0,
            {
                "id": "CVE-2026-9999",
                "package": "django",
                "installed": "2.2.0",
                "fixed": "4.2.1",
                "severity": "CRITICAL",
                "title": "Injection SQL",
                "url": "javascript:alert(1)",
                "in": "requirements.txt",
            },
        )
    secrets = (
        [
            {
                "file": "config.env",
                "line": 2,
                "rule": "github-pat",
                "category": "GitHub",
                "severity": "CRITICAL",
                "title": "GitHub Personal Access Token",
                "Match": "GITHUB_TOKEN=VALEUR-SECRETE",
                "Code": {"Lines": [{"Content": "VALEUR-SECRETE"}]},
            }
        ]
        if secret
        else []
    )
    return {
        "at": int(time.time()),
        "duration_ms": 45000,
        "tool": "trivy",
        "version": "0.76.2",
        "db_updated_at": "2026-11-24T07:08:30Z",
        "scanner_image": "aquasec/trivy:0.76.2@sha256:8f6b",
        "trigger": "request",
        "summary": {"CRITICAL": 99},
        "truncated": 0,
        "targets": [
            {
                "kind": "image",
                "name": "web",
                "ref": "boutique-web:1",
                "counts": {"CRITICAL": 1 if critique else 0, "HIGH": 1},
                "secrets_count": 0,
                "misconfigs_count": 0,
                "vulnerabilities": vulns,
                "secrets": [],
                "misconfigurations": [],
            },
            {
                "kind": "code",
                "name": "boutique",
                "ref": "/srv/boutique",
                "counts": {},
                "secrets_count": len(secrets),
                "misconfigs_count": 1,
                "vulnerabilities": [],
                "secrets": secrets,
                "misconfigurations": [{"file": "Dockerfile", "id": "DS-0002", "severity": "HIGH", "title": "Image user should not be 'root'"}],
                "valeur_inattendue": "VALEUR-SECRETE",
            },
        ],
    }


def test_propre_liste_blanche():
    x = analyses_securite.propre(_rapport())
    brut = json.dumps(x)
    assert "VALEUR-SECRETE" not in brut and "Match" not in brut and "valeur_inattendue" not in brut
    assert x["summary"]["CRITICAL"] == 1 and x["summary"]["HIGH"] == 1 and x["summary"]["secrets"] == 1 and x["summary"]["misconfigs"] == 1  # recalculé, pas cru
    v = x["targets"][0]["vulnerabilities"][0]
    assert v["url"] is None  # seulement http(s)
    assert x["targets"][1]["secrets"][0] == {
        "file": "config.env",
        "line": 2,
        "rule": "github-pat",
        "category": "GitHub",
        "severity": "CRITICAL",
        "title": "GitHub Personal Access Token",
    }
    assert len(analyses_securite.constats(x)) == 2
    assert analyses_securite.propre({"targets": "x"}) is None and analyses_securite.propre(None) is None


@pytest.mark.asyncio
async def test_rapport_alertes_et_demande(serveur, http):
    pk, auth, a = _agent_approuve(http, "secode")
    ws = await _ouvrir(serveur, a)
    await ws.recv()

    async def inventaire(etat):
        m = {
            "type": "inventory",
            "services": [],
            "manifest": {"project": "boutique", "label": "Boutique", "sha256": "cd" * 32, "environments": ["production"], "declarations": []},
        }
        if etat is not None:
            m["security_scan"] = etat
        await ws.send(json.dumps(m))

    await inventaire(None)
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    v = http.get("/v1/projets/boutique/analyses-securite", headers=auth).json()
    assert v["derniere"] is None and v["etat"]["annonce"] is False
    # Agent ancien ou analyse non déclarée : refus lisible, rien n'est envoyé.
    r = http.post("/v1/projets/boutique/analyses-securite", headers=auth)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "analyse_non_activee", r.text

    await inventaire({"enabled": True, "schedule": "daily", "running": False, "tool": "trivy", "version": "0.76.2"})
    assert await _attendre(lambda: http.get("/v1/projets/boutique/analyses-securite", headers=auth).json()["etat"]["active"])
    r = http.post("/v1/projets/boutique/analyses-securite", headers=auth)
    assert r.status_code == 202, r.text
    demande = json.loads(await ws.recv())
    assert demande == {"type": "security_scan"}  # lecture seule, sans signature
    assert http.get("/v1/projets/boutique/analyses-securite", headers=auth).json()["etat"]["en_cours"] is True
    assert http.post("/v1/projets/boutique/analyses-securite", headers=auth).json()["detail"]["code"] == "analyse_en_cours"

    # Rapport : gardé (sans valeur), deux alertes `faille` (faille critique + secret).
    await ws.send(json.dumps({"type": "security_report", "report": _rapport()}))
    assert await _attendre(lambda: http.get("/v1/projets/boutique/analyses-securite", headers=auth).json()["derniere"] is not None)
    v = http.get("/v1/projets/boutique/analyses-securite", headers=auth).json()
    assert v["derniere"]["resume"]["CRITICAL"] == 1 and v["etat"]["en_cours"] is False and "VALEUR-SECRETE" not in json.dumps(v)
    assert http.get(f"/v1/projets/boutique/analyses-securite/{v['derniere']['id']}", headers=auth).json()["rapport"]["targets"][1]["secrets"][0]["line"] == 2

    def failles():
        return sorted(x["titre"].split(" · ")[0] for x in http.get("/v1/alertes", headers=auth).json()["alertes"] if x["regle"] == "faille" and x["etat"] != "resolue")

    assert await _attendre(lambda: len(failles()) == 2)
    assert failles() == ["Faille critique CVE-2026-9999", "Secret exposé"]

    # Le même rapport : rien de nouveau. Puis la faille corrigée : son alerte se résout, le secret reste.
    await ws.send(json.dumps({"type": "security_report", "report": _rapport()}))
    await ws.send(json.dumps({"type": "security_report", "report": _rapport(critique=False)}))
    assert await _attendre(lambda: failles() == ["Secret exposé"])
    assert len(http.get("/v1/projets/boutique/analyses-securite", headers=auth).json()["historique"]) == 3

    # Un rapport en échec complet (docker absent) ne résout rien.
    await ws.send(json.dumps({"type": "security_report", "report": {"at": int(time.time()), "targets": [], "error": "docker introuvable sur ce serveur"}}))
    assert await _attendre(lambda: http.get("/v1/projets/boutique/analyses-securite", headers=auth).json()["derniere"]["erreur"] == "docker introuvable sur ce serveur")
    assert failles() == ["Secret exposé"]

    # Cloisonnement : un autre espace ne voit pas ce projet.
    _, auth2, _ = _agent_approuve(http, "secode-autre")
    assert http.get("/v1/projets/boutique/analyses-securite", headers=auth2).status_code == 404
    await ws.close()
