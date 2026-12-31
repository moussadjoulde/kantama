"""Essai de bout en bout du lot 4 : vrai central + vrai agent (Go) + vrai Docker compose.

    python outils/actions_bout_en_bout.py CHEMIN/VERS/kantama(.exe)

Crée son PROPRE projet compose « kantama-essai-<KANTAMA_ESSAI>-actions » (busybox) et un manifeste
d'essai à côté de lui, enrôle et connecte l'agent, puis, par des ordres préparés par le central et
signés par passkey :
  1. une action qui réussit avec une sortie (code 0, lignes en direct) ;
  2. une action qui échoue (code ≠ 0, ligne d'erreur) ;
  3. une action qui dépasse son délai (arrêt propre, plus aucun processus dans le conteneur) ;
  4. la même action lancée deux fois de suite : la seconde est refusée (déjà en cours) ;
  5. un paramètre « ; rm -rf / $(id) » qui reste UN argument littéral ;
  6. une sortie contenant un mot de passe, masqué avant de quitter le serveur ;
  7. core.service.restart du service compose ;
et vérifie résultats signés, déroulé et journal chaîné. Retire tout ce qu'il a créé.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time

import httpx

ICI = pathlib.Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ICI), str(ICI / "tests")]
from outils import Passkey  # noqa: E402  (tests/outils.py)

AGENT = pathlib.Path(sys.argv[1]).resolve()
SUFFIXE = os.environ.get("KANTAMA_ESSAI", "")
BASE = "kantama_e2e4" + (f"_{SUFFIXE}" if SUFFIXE else "")
URL_BASE = f"postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/{BASE}"
PROJET_COMPOSE = f"kantama-essai-{SUFFIXE or 'py'}-actions"
IMAGE = "busybox:1.37.0"
INJECTION = "x; rm -rf / $(id) `whoami` && echo PWNED"
resultats: list[bool] = []

MANIFESTE = """version: 1
project: {name: essai-actions, label: Essai des actions}
environments: [production]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: outil.lister
    label: Lister la configuration
    level: single
    run: {service: outil, command: [ls, -1, /etc]}
  - id: outil.echouer
    label: Lire un fichier absent
    level: single
    run: {service: outil, command: [ls, /nexistepas]}
  - id: outil.attendre
    label: Attendre
    level: single
    params: [{name: secondes, type: int, required: true, min: 1, max: 600}]
    run: {service: outil, command: [sleep, "{secondes}"], timeout: 3s}
  - id: outil.repeter
    label: Répéter un texte
    level: single
    params: [{name: texte, type: string, required: true, max_length: 200}]
    run: {service: outil, command: [printf, "[%s]\\n", "{texte}"]}
"""


def etape(t):
    print(f"\n▸ {t}", flush=True)


def verifier(ok, texte):
    resultats.append(bool(ok))
    print(f"  {'OK  ' if ok else 'ÉCHEC'} {texte}", flush=True)
    return ok


def port_libre() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def sh(*args, verifier_code=True) -> str:
    r = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if verifier_code and r.returncode != 0:
        raise SystemExit(f"commande en échec : {' '.join(map(str, args))}\n{r.stdout}{r.stderr}")
    return r.stdout.strip()


def de64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


async def preparer_base():
    import asyncpg

    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute(f"DROP DATABASE IF EXISTS {BASE} WITH (FORCE)")
    await a.execute(f"CREATE DATABASE {BASE}")
    await a.close()


def main():
    if sh("docker", "ps", "-aq", "--filter", f"label=com.docker.compose.project={PROJET_COMPOSE}", verifier_code=False):
        raise SystemExit(f"Le projet compose « {PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher.")
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="kantama-e2e4-"))
    compose = tmp / "compose.yml"
    compose.write_text(f'name: {PROJET_COMPOSE}\nservices:\n  outil:\n    image: {IMAGE}\n    command: [sleep, "86400"]\n', encoding="utf-8")
    manifeste = tmp / "kantama.yaml"
    manifeste.write_text(MANIFESTE, encoding="utf-8")

    asyncio.run(preparer_base())
    env = {**os.environ, "KANTAMA_BASE_URL": URL_BASE, "PYTHONPATH": str(ICI)}
    subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], cwd=ICI, env=env, check=True, capture_output=True)
    port = port_libre()
    central = f"http://127.0.0.1:{port}"
    srv = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "kantama_central.app:app", "--host", "127.0.0.1", "--port", str(port), "--log-level", "warning", "--ws", "websockets-sansio"],
        cwd=ICI,
        env={**env, "KANTAMA_URL_PUBLIQUE": central},
    )
    connexion = None
    try:
        etape(f"Projet compose d'essai « {PROJET_COMPOSE} » (busybox), manifeste à côté")
        sh("docker", "compose", "-f", str(compose), "up", "-d", "--quiet-pull")
        print(f"  {tmp}")

        http = httpx.Client(base_url=central, timeout=10)
        for _ in range(100):
            try:
                if http.get("/v1/sante").status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.1)

        etape("Espace, passkey, enrôlement et connexion de l'agent")
        pc = Passkey()
        o = http.post("/v1/comptes/inscription/options", json={"espace": "actions", "nom": "Ibrahima D.", "email": "actions@exemple.com", "libelle": "PC HP"}).json()
        jeton = http.post("/v1/comptes/inscription/verifier", json={"defi_id": o["defi_id"], "credential": pc.creer(o["options"])}).json()["jeton"]
        auth = {"Authorization": f"Bearer {jeton}"}
        code = http.post("/v1/agents/codes", headers=auth).json()["code"]
        dossier_agent = tmp / "agent"
        enrol = subprocess.Popen(
            [str(AGENT), "agent", "enroler", "--central", central, "--code", code, "--dossier", str(dossier_agent)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        agent = None
        for _ in range(100):
            if agents := http.get("/v1/agents", headers=auth).json():
                agent = agents[0]
                break
            time.sleep(0.1)
        assert http.post(f"/v1/agents/{agent['id']}/approbation", json={"fingerprint": agent["empreinte_groupee"]}, headers=auth).status_code == 200
        enrol.communicate(timeout=30)
        connexion = subprocess.Popen(
            [str(AGENT), "agent", "connecter", "--central", central, "--manifeste", str(manifeste), "--dossier", str(dossier_agent)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        for _ in range(150):
            if http.get("/v1/projets", headers=auth).json():
                break
            time.sleep(0.1)
        verifier(http.get("/v1/projets", headers=auth).json(), "l'agent a annoncé le projet « essai-actions »")
        time.sleep(1.1)  # anti-rejeu : un ordre doit être émis après le démarrage de l'agent

        def signer(action, params):
            r = http.post("/v1/ordres/preparation", json={"projet": "essai-actions", "env": "production", "action": action, "params": params}, headers=auth)
            assert r.status_code == 201, r.text
            prep = r.json()
            r = http.post(f"/v1/ordres/{prep['id']}/approbations", json={"credential": pc.signer(de64(prep["defi"]))}, headers=auth)
            assert r.status_code == 200, r.text
            return prep["id"]

        def fin(ordre_id, delai=40):
            limite = time.time() + delai
            while time.time() < limite:
                o = http.get(f"/v1/ordres/{ordre_id}", headers=auth).json()
                if o["statut"] in ("succeeded", "failed", "refused"):
                    lignes = http.get(f"/v1/ordres/{ordre_id}/execution", headers=auth).json()
                    signe = json.loads(de64(o["resultat"]["octets"])) if o.get("resultat") else {}
                    return o, lignes, signe
                time.sleep(0.3)
            raise SystemExit(f"ÉCHEC : ordre {ordre_id} sans fin")

        def texte(lignes, *etapes):
            return [x["texte"] for x in lignes if x["etape"] in etapes]

        etape("1. outil.lister : réussite avec sortie")
        o, lignes, r = fin(signer("outil.lister", {}))
        bilan = f"code {r.get('exit_code')}, {r.get('lines')} lignes, {r.get('duration_ms')} ms"
        verifier(o["statut"] == "succeeded" and r.get("exit_code") == 0, f"résultat signé : {o['statut']}, {bilan}")
        verifier("passwd" in texte(lignes, "sortie"), f"sortie en direct reçue par le central ({len(texte(lignes, 'sortie'))} lignes)")
        quoi = f"{r.get('target')} · {r.get('command')}"
        verifier(r.get("target") == "compose outil" and r.get("command") == ["ls", "-1", "/etc"], f"cible et commande dans le résultat signé : {quoi}")

        etape("2. outil.echouer : code de sortie non nul")
        o, lignes, r = fin(signer("outil.echouer", {}))
        verifier(o["statut"] == "failed" and o["recu"]["status"] == "accepted", f"accepté puis échec d'exécution : {o['resultat']['reason']}")
        erreurs = texte(lignes, "erreur")
        verifier(r.get("exit_code") == 1 and any("nexistepas" in t for t in erreurs), f"code {r.get('exit_code')}, sortie d'erreur : {erreurs}")

        etape("3 et 4. outil.attendre (délai 3 s) puis la même action aussitôt : refusée")
        premier = signer("outil.attendre", {"secondes": 41})
        time.sleep(0.8)
        second = signer("outil.attendre", {"secondes": 42})
        o2, _, _ = fin(second)
        verifier(o2["statut"] == "refused" and "déjà en cours" in (o2["recu"]["reason"] or ""), f"second ordre : {o2['statut']} — {o2['recu']['reason']}")
        o, lignes, r = fin(premier)
        raison = f"{r.get('reason')}, code {r.get('exit_code')}"
        verifier(o["statut"] == "failed" and "délai d'exécution dépassé" in (r.get("reason") or ""), f"premier ordre : {o['statut']} — {raison}")
        verifier(any("SIGTERM envoyé à 1 processus" in t for t in texte(lignes, "arret")), f"arrêt rapporté : {texte(lignes, 'arret')}")
        ps = sh("docker", "compose", "-f", str(compose), "exec", "-T", "outil", "ps", "-o", "pid,args")
        verifier("sleep 41" not in ps, "plus aucun « sleep 41 » dans le conteneur")

        etape("5. outil.repeter avec une tentative d'injection")
        o, lignes, r = fin(signer("outil.repeter", {"texte": INJECTION}))
        verifier(o["statut"] == "succeeded" and texte(lignes, "sortie") == [f"[{INJECTION}]"], f"un seul argument littéral : {texte(lignes, 'sortie')}")
        verifier(r.get("command", [])[-1] == INJECTION, "le résultat signé porte le paramètre tel quel, en un élément")
        sh("docker", "compose", "-f", str(compose), "exec", "-T", "outil", "ls", "/bin/sh", "/etc/passwd")
        verifier(True, "rien n'a été effacé dans le conteneur")

        etape("6. sortie contenant un secret : masquée avant de quitter le serveur")
        o, lignes, r = fin(signer("outil.repeter", {"texte": "password=hunter2"}))
        # Le paramètre lui-même est dans l'ordre signé (donc dans « command » et la ligne « $ … ») : seule la SORTIE est masquée.
        tout = json.dumps([texte(lignes, "sortie", "erreur"), r.get("tail")], ensure_ascii=False)
        verifier("hunter2" not in tout and "[password=••••]" in texte(lignes, "sortie"), f"déroulé : {texte(lignes, 'sortie')} · fin du résultat : {r.get('tail')}")

        etape("7. core.service.restart outil")
        avant = sh("docker", "compose", "-f", str(compose), "ps", "-q", "outil")
        debut_avant = sh("docker", "inspect", "-f", "{{.State.StartedAt}}", avant)
        o, lignes, r = fin(signer("core.service.restart", {"service": "outil"}))
        apres = sh("docker", "inspect", "-f", "{{.State.StartedAt}}", avant)
        verifier(o["statut"] == "succeeded" and r.get("exit_code") == 0 and apres != debut_avant, f"redémarré : {debut_avant[:19]} → {apres[:19]}")

        etape("Journal chaîné")
        ev = [e for e in http.get("/v1/journal?limite=500", headers=auth).json() if e["type"] == "ordre.execute"]
        verifier(len(ev) == 6 and all("exit_code" in e["data"] for e in ev), f"{len(ev)} exécutions inscrites (ordre.execute, code de sortie compris)")
        v = http.get("/v1/journal/verification", headers=auth).json()
        verifier(v["intact"], f"{v['evenements']} événements · chaîne {'intacte' if v['intact'] else 'ROMPUE'}")
    finally:
        if connexion:
            connexion.terminate()
            try:
                sortie = connexion.communicate(timeout=10)[0]
            except subprocess.TimeoutExpired:
                connexion.kill()
                sortie = ""
            if not all(resultats):
                print("  sortie de l'agent :\n   ", sortie.replace("\n", "\n    "))
        srv.terminate()
        subprocess.run(["docker", "compose", "-f", str(compose), "down", "-t", "0", "--remove-orphans"], capture_output=True)
        reste = sh("docker", "ps", "-aq", "--filter", f"label=com.docker.compose.project={PROJET_COMPOSE}", verifier_code=False)
        verifier(not reste, f"projet compose « {PROJET_COMPOSE} » retiré")
    print(f"\n{'RÉUSSI' if all(resultats) else 'ÉCHEC'} : {sum(resultats)}/{len(resultats)} vérifications")
    sys.exit(0 if all(resultats) else 1)


if __name__ == "__main__":
    main()
