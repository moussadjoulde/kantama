"""Essai de bout en bout du lot 3 : vrai central + vrai agent (Go) + vrai Git + vrai Docker/kamal-proxy.

    python outils/deploiement_bout_en_bout.py CHEMIN/VERS/kantama(.exe)

Crée un dépôt Git local (petite application busybox : /up et /version), un espace, enrôle et connecte
l'agent avec un manifeste « app », puis, par des ordres signés :
  1. déploie v1 ;
  2. déploie v2 SOUS UN TIR DE REQUÊTES CONTINU : aucune requête ne doit échouer ;
  3. tente un commit qui n'est pas sur la branche déclarée : l'agent refuse, v2 continue de servir ;
  4. revient à N-1 (v1) sous tir continu, sans reconstruire ;
et vérifie le déroulé reçu, les résultats signés et le journal chaîné.

Refuse de démarrer si un « kantama-proxy » existe déjà sur la machine (ce serait un vrai) ;
retire à la fin le proxy, le réseau, le volume, les conteneurs et les images de l'essai.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import pathlib
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time

import httpx

ICI = pathlib.Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ICI), str(ICI / "tests")]
from outils import Passkey  # noqa: E402  (tests/outils.py)

AGENT = pathlib.Path(sys.argv[1]).resolve()
SUFFIXE = os.environ.get("KANTAMA_ESSAI", "")  # essais en parallèle : base, proxy et réseau propres à chacun
BASE = "kantama_e2e3" + (f"_{SUFFIXE}" if SUFFIXE else "")
PROXY = "kantama-proxy" + (f"-{SUFFIXE}" if SUFFIXE else "")
RESEAU = "kantama" + (f"-{SUFFIXE}" if SUFFIXE else "")
URL_BASE = f"postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/{BASE}"
PROJET = "demo-" + secrets.token_hex(3)
HOTE = f"{PROJET}.kantama.test"
resultats: list[bool] = []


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


def sh(*args, cwd=None, verifier_code=True) -> str:
    r = subprocess.run(args, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if verifier_code and r.returncode != 0:
        raise SystemExit(f"commande en échec : {' '.join(map(str, args))}\n{r.stdout}{r.stderr}")
    return r.stdout.strip()


def docker_existe(*args) -> bool:
    return subprocess.run(["docker", *args], capture_output=True).returncode == 0


async def preparer_base():
    import asyncpg

    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute(f"DROP DATABASE IF EXISTS {BASE} WITH (FORCE)")
    await a.execute(f"CREATE DATABASE {BASE}")
    await a.close()


def depot_git(dossier: pathlib.Path) -> dict:
    g = ["git", "-C", str(dossier), "-c", "user.name=Ibrahima D.", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false"]
    sh("git", "init", "--quiet", "--initial-branch", "main", str(dossier))
    (dossier / "app" / "www").mkdir(parents=True)
    (dossier / "app" / "Dockerfile").write_text('FROM busybox:1.36\nCOPY www /www\nCMD ["httpd", "-f", "-p", "8080", "-h", "/www"]\n', encoding="utf-8")
    (dossier / "app" / "www" / "up").write_text("ok\n", encoding="utf-8")
    versions = {}
    for v in ("v1", "v2"):
        (dossier / "app" / "www" / "version").write_text(v + "\n", encoding="utf-8")
        sh(*g, "add", ".")
        sh(*g, "commit", "--quiet", "-m", f"version {v}")
        versions[v] = sh(*g, "rev-parse", "HEAD")
    sh(*g, "checkout", "--quiet", "-b", "experimentale")
    (dossier / "app" / "www" / "version").write_text("hors-branche\n", encoding="utf-8")
    sh(*g, "commit", "--quiet", "-am", "essai non validé")
    versions["hors"] = sh(*g, "rev-parse", "HEAD")
    sh(*g, "checkout", "--quiet", "main")
    return versions


def nettoyer():
    for filtre in (f"label=kantama.projet={PROJET}",):
        for cid in sh("docker", "ps", "-aq", "--filter", filtre, verifier_code=False).split():
            subprocess.run(["docker", "rm", "-f", cid], capture_output=True)
        for iid in sh("docker", "images", "-q", "--filter", filtre, verifier_code=False).split():
            subprocess.run(["docker", "image", "rm", "-f", iid], capture_output=True)
    for args in (["rm", "-f", PROXY], ["network", "rm", RESEAU], ["volume", "rm", PROXY + "-config"]):
        subprocess.run(["docker", *args], capture_output=True)


def main():
    if docker_existe("inspect", PROXY):
        raise SystemExit(f"Un conteneur « {PROXY} » existe déjà sur cette machine : essai annulé pour ne pas y toucher.")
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
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="kantama-e2e3-"))
    dossier_agent, depot = tmp / "agent", tmp / "depot"
    connexion = None
    port_proxy = port_libre()
    try:
        http = httpx.Client(base_url=central, timeout=10)
        for _ in range(100):
            try:
                if http.get("/v1/sante").status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.1)

        etape("Dépôt Git local : v1 et v2 sur main, un commit sur une autre branche")
        versions = depot_git(depot)
        print(f"  v1 {versions['v1'][:12]} · v2 {versions['v2'][:12]} · hors branche {versions['hors'][:12]}")
        manifeste = tmp / "kantama.yaml"
        manifeste.write_text(
            f"version: 1\nproject: {{name: {PROJET}, label: Démo}}\nenvironments: [production]\nservices:\n"
            f"  - name: web\n    kind: app\n    deploy:\n      repo: {json.dumps(depot.as_posix())}\n      branch: main\n      context: app\n"
            f"      port: 8080\n      health: /up\n      hosts: {{production: [{HOTE}]}}\n",
            encoding="utf-8",
        )

        etape("Espace, passkey, enrôlement et connexion de l'agent")
        pc = Passkey()
        o = http.post("/v1/comptes/inscription/options", json={"espace": "deploie", "nom": "Ibrahima D.", "email": "deploie@exemple.com", "libelle": "PC HP"}).json()
        jeton = http.post("/v1/comptes/inscription/verifier", json={"defi_id": o["defi_id"], "credential": pc.creer(o["options"])}).json()["jeton"]
        auth = {"Authorization": f"Bearer {jeton}"}
        code = http.post("/v1/agents/codes", headers=auth).json()["code"]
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
            [
                str(AGENT),
                "agent",
                "connecter",
                "--central",
                central,
                "--manifeste",
                str(manifeste),
                "--dossier",
                str(dossier_agent),
                "--port-http",
                str(port_proxy),
                "--port-https",
                "0",
                "--proxy-nom",
                PROXY,
                "--reseau",
                RESEAU,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        sortie_agent: list[str] = []
        threading.Thread(target=lambda: [sortie_agent.append(ligne) for ligne in connexion.stdout], daemon=True).start()

        def projet():
            r = http.get(f"/v1/projets/{PROJET}", headers=auth)
            return r.json() if r.status_code == 200 else None

        fin = time.time() + 60
        while time.time() < fin and not ((p := projet()) and p["deploiements"] and p["deploiements"][0]["commits"]):
            time.sleep(0.3)
        p = projet()
        verifier(
            p and [c["sha"] for c in p["deploiements"][0]["commits"]] == [versions["v2"], versions["v1"]],
            "l'agent annonce les commits de main (le commit hors branche n'y figure pas)",
        )
        verifier({d["id"] for d in p["actions"]} >= {"core.deploy", "core.rollback"}, "core.deploy et core.rollback dans la liste fermée")
        time.sleep(1.1)  # l'agent refuse les ordres émis dans la seconde de son démarrage

        def ordre(action, params):
            o = http.post("/v1/ordres/preparation", json={"projet": PROJET, "env": "production", "action": action, "params": params}, headers=auth)
            assert o.status_code == 201, o.text
            o = o.json()
            defi = base64.urlsafe_b64decode(o["defi"] + "=" * (-len(o["defi"]) % 4))
            r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pc.signer(defi)}, headers=auth)
            assert r.status_code == 200, r.text
            fin = time.time() + 240
            while time.time() < fin:
                d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
                if d["statut"] in ("succeeded", "failed", "refused"):
                    return d
                time.sleep(0.3)
            raise SystemExit(f"pas de résultat pour {action} :\n" + "".join(sortie_agent[-30:]))

        def lire():
            r = httpx.get(f"http://127.0.0.1:{port_proxy}/version", headers={"Host": HOTE}, timeout=3)
            return r.status_code, r.text.strip()

        def sous_charge(f):
            stats = {"total": 0, "erreurs": 0, "vues": set()}
            arret = threading.Event()

            def tir():
                while not arret.is_set():
                    try:
                        code, corps = lire()
                        ok = code == 200
                    except httpx.HTTPError:
                        ok, corps = False, ""
                    stats["total"] += 1
                    if ok:
                        stats["vues"].add(corps)
                    else:
                        stats["erreurs"] += 1
                    time.sleep(0.02)

            fils = [threading.Thread(target=tir, daemon=True) for _ in range(4)]
            for t in fils:
                t.start()
            res = f()
            time.sleep(0.5)
            arret.set()
            for t in fils:
                t.join()
            return res, stats

        etape("Ordre 1 : déployer v1 (build sur le serveur, kamal-proxy démarré par l'agent)")
        d = ordre("core.deploy", {"service": "web", "commit": versions["v1"]})
        raison = (d["resultat"] or {}).get("reason") or ""
        verifier(d["statut"] == "succeeded" and d["resultat"]["commit"] == versions["v1"], f"résultat signé : {d['statut']} {raison}")
        verifier(lire() == (200, "v1"), "le proxy sert v1")
        lignes = http.get(f"/v1/ordres/{d['id']}/execution", headers=auth).json()
        etapes = []
        for x in lignes:
            if x["etape"] not in etapes:
                etapes.append(x["etape"])
        verifier({"source", "build", "demarrage", "bascule", "fin"} <= set(etapes), f"déroulé reçu en direct : {len(lignes)} lignes, étapes {' → '.join(etapes)}")

        etape("Ordre 2 : déployer v2 sous un tir de requêtes continu")
        d, st = sous_charge(lambda: ordre("core.deploy", {"service": "web", "commit": versions["v2"]}))
        verifier(d["statut"] == "succeeded", "résultat signé : succeeded")
        vues = sorted(st["vues"])
        verifier(st["erreurs"] == 0 and st["total"] > 20, f"{st['total']} requêtes pendant le build et la bascule, {st['erreurs']} erreur(s), versions vues {vues}")
        verifier(lire() == (200, "v2"), "le proxy sert v2")

        etape("Ordre 3 : un commit hors de la branche main")
        d = ordre("core.deploy", {"service": "web", "commit": versions["hors"]})
        verifier(d["statut"] == "failed" and "branche" in (d["resultat"]["reason"] or ""), f"refusé par l'agent : {d['resultat']['reason']}")
        verifier(lire() == (200, "v2"), "v2 continue de servir")

        etape("Ordre 4 : revenir à N-1 sous tir continu, sans reconstruire")
        d, st = sous_charge(lambda: ordre("core.rollback", {"service": "web"}))
        verifier(d["statut"] == "succeeded" and d["resultat"]["commit"] == versions["v1"], "résultat signé : succeeded, commit v1")
        verifier(st["erreurs"] == 0, f"{st['total']} requêtes, {st['erreurs']} erreur(s)")
        verifier(lire() == (200, "v1"), "le proxy sert de nouveau v1")
        p = projet()
        dep = p["deploiements"][0]
        verifier(dep["current"]["commit"] == versions["v1"] and dep["previous"]["commit"] == versions["v2"], "état annoncé : actuel v1, précédent v2")

        etape("Journal chaîné")
        types = [e["type"] for e in http.get("/v1/journal?limite=500", headers=auth).json()]
        verifier(types.count("ordre.execute") == 4, f"{types.count('ordre.execute')} résultats d'exécution inscrits au journal")
        v = http.get("/v1/journal/verification", headers=auth).json()
        verifier(v["intact"], f"{v['evenements']} événements · chaîne {'intacte' if v['intact'] else 'ROMPUE'}")
    finally:
        if connexion:
            connexion.terminate()
        srv.terminate()
        nettoyer()
    print(f"\n{'RÉUSSI' if resultats and all(resultats) else 'ÉCHEC'} : {sum(resultats)}/{len(resultats)} vérifications")
    sys.exit(0 if resultats and all(resultats) else 1)


if __name__ == "__main__":
    main()
