"""Essai de bout en bout (lots 1 et 2) : vrai serveur central + vrai binaire de l'agent (Go).

    python outils/bout_en_bout.py CHEMIN/VERS/kantama(.exe) CHEMIN/VERS/kantama.yaml

Crée une base neuve « kantama_e2e », lance le serveur, crée un espace avec deux passkeys
logicielles, enrôle l'agent (code + preuve), l'approuve par empreinte, le connecte, puis
relaie des ordres signés et vérifie les reçus que l'agent renvoie.

Lot 4 : l'agent EXÉCUTE désormais les actions acceptées. Les services de l'exemple KALOUM-SHOP pointent
vers un fichier compose qui n'existe pas sur la machine d'essai (chemin relatif au dossier du
manifeste) : chaque ordre accepté doit donc finir en « échec d'exécution » signé (fichier compose
introuvable), ce qui le distingue d'un ordre « refusé par l'agent ». Aucun conteneur n'est touché.
L'exécution réelle est essayée par outils/actions_bout_en_bout.py.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import pathlib
import re
import socket
import subprocess
import sys
import tempfile
import time

import httpx

ICI = pathlib.Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ICI), str(ICI / "tests")]
from outils import Passkey  # noqa: E402  (tests/outils.py)

AGENT, MANIFESTE = pathlib.Path(sys.argv[1]).resolve(), pathlib.Path(sys.argv[2]).resolve()
SUFFIXE = os.environ.get("KANTAMA_ESSAI", "")  # essais en parallèle : base propre à chacun
BASE = "kantama_e2e" + (f"_{SUFFIXE}" if SUFFIXE else "")
URL_BASE = f"postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/{BASE}"

MONTANT = 1250000  # séquestre : montant gardé (« unusual »), sous le seuil fixe, sans historique de moyenne
SEQ42 = {"delivery_id": 42, "amount": MONTANT, "reason": "livraison confirmée"}
SEQ43 = {"delivery_id": 43, "amount": MONTANT, "reason": "livraison confirmée"}


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


async def preparer_base():
    import asyncpg

    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute(f"DROP DATABASE IF EXISTS {BASE} WITH (FORCE)")
    await a.execute(f"CREATE DATABASE {BASE}")
    await a.close()


def port_libre() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def etape(texte):
    print(f"\n▸ {texte}", flush=True)


def ordre(empreinte, action, params, id_):
    t = int(time.time())
    return json.dumps(
        {
            "v": 1,
            "id": id_,
            "agent": empreinte,
            "project": "kaloum-shop",
            "env": "production",
            "action": action,
            "params": params,
            "issued_at": t,
            "expires_at": t + 120,
            "nonce": b64(os.urandom(16)),
        }
    ).encode()


def attendre_recu(http, auth, agent_id, ordre_id, delai=15):
    """Attend le reçu signé ; renvoie l'ordre avec « statut » = décision du reçu (accepted, refused).
    Un ordre accepté est ensuite exécuté (lot 4) : son statut final passe à succeeded / failed."""
    fin = time.time() + delai
    while time.time() < fin:
        for o in http.get(f"/v1/agents/{agent_id}/ordres", headers=auth).json():
            if o["id"] == ordre_id and o.get("recu"):
                return {**o, "statut": o["recu"]["status"]}
        time.sleep(0.3)
    raise SystemExit(f"ÉCHEC : pas de reçu pour {ordre_id}")


def attendre_resultat(http, auth, ordre_id, delai=20):
    fin = time.time() + delai
    while time.time() < fin:
        o = http.get(f"/v1/ordres/{ordre_id}", headers=auth).json()
        if o["statut"] in ("succeeded", "failed"):
            return o
        time.sleep(0.3)
    raise SystemExit(f"ÉCHEC : pas de résultat d'exécution pour {ordre_id}")


def verifier_execution(http, auth, res, resultats):
    """Lot 4 : un ordre accepté est exécuté ; ici, échec signé attendu (fichier compose absent)."""
    if res["statut"] != "accepted":
        return
    o = attendre_resultat(http, auth, res["id"])
    r = o["resultat"] or {}
    ok = o["statut"] == "failed" and "fichier compose introuvable" in (r.get("reason") or "")
    resultats.append(ok)
    print(f"  {'OK  ' if ok else 'ÉCHEC'} résultat signé : {o['statut']} — {r.get('reason')} (attendu : échec d'exécution, distinct d'un refus)")


def main():
    asyncio.run(preparer_base())
    env = {**os.environ, "KANTAMA_BASE_URL": URL_BASE, "PYTHONPATH": str(ICI)}
    subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], cwd=ICI, env=env, check=True, capture_output=True)
    port = port_libre()
    central = f"http://127.0.0.1:{port}"
    srv = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "kantama_central.app:app", "--host", "127.0.0.1", "--port", str(port), "--log-level", "warning", "--ws", "websockets-sansio"],
        cwd=ICI,
        env=env,
    )
    dossier = pathlib.Path(tempfile.mkdtemp(prefix="kantama-agent-"))
    connexion = None
    resultats = []
    try:
        http = httpx.Client(base_url=central, timeout=10)
        for _ in range(100):
            try:
                if http.get("/v1/sante").status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.1)

        etape("Espace « ibrahima » créé avec la passkey « PC HP », puis « iPhone » ajoutée")
        pc, iphone = Passkey(), Passkey()
        o = http.post("/v1/comptes/inscription/options", json={"espace": "ibrahima", "nom": "Ibrahima D.", "email": "ibrahima@exemple.com", "libelle": "PC HP"}).json()
        jeton = http.post("/v1/comptes/inscription/verifier", json={"defi_id": o["defi_id"], "credential": pc.creer(o["options"])}).json()["jeton"]
        auth = {"Authorization": f"Bearer {jeton}"}
        o = http.post("/v1/passkeys/options", json={"libelle": "iPhone"}, headers=auth).json()
        assert http.post("/v1/passkeys/verifier", json={"defi_id": o["defi_id"], "credential": iphone.creer(o["options"])}, headers=auth).status_code == 201

        etape("Code d'enrôlement, puis « kantama agent enroler » (le vrai binaire)")
        code = http.post("/v1/agents/codes", headers=auth).json()["code"]
        print(f"  code : {code}")
        enrol = subprocess.Popen(
            [str(AGENT), "agent", "enroler", "--central", central, "--code", code, "--dossier", str(dossier)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        agent = None
        for _ in range(100):
            agents = http.get("/v1/agents", headers=auth).json()
            if agents:
                agent = agents[0]
                break
            time.sleep(0.1)
        assert agent, "l'agent ne s'est pas enrôlé"
        print(f"  console : empreinte {agent['empreinte_groupee']} · {agent['hote']} · {agent['statut']}")

        etape("Approbation : on recopie l'empreinte affichée par l'agent")
        assert http.post(f"/v1/agents/{agent['id']}/approbation", json={"fingerprint": agent["empreinte_groupee"]}, headers=auth).status_code == 200
        sortie, _ = enrol.communicate(timeout=30)
        print("  " + "\n  ".join(ligne for ligne in sortie.strip().splitlines() if ligne.strip()))
        assert enrol.returncode == 0, "enrôlement échoué"
        assert re.search(agent["empreinte_groupee"], sortie), "l'agent n'affiche pas la même empreinte"

        etape("Une passkey ajoutée APRÈS l'enrôlement : elle n'est pas dans la liste de confiance de l'agent")
        tardive = Passkey()
        o = http.post("/v1/passkeys/options", json={"libelle": "MacBook (tardif)"}, headers=auth).json()
        http.post("/v1/passkeys/verifier", json={"defi_id": o["defi_id"], "credential": tardive.creer(o["options"])}, headers=auth)

        etape("« kantama agent connecter » : connexion sortante, inventaire")
        connexion = subprocess.Popen(
            # --sondes 0 : le manifeste d'exemple déclare les sondes de vrais domaines ; l'essai reste local.
            [str(AGENT), "agent", "connecter", "--central", central, "--manifeste", str(MANIFESTE), "--dossier", str(dossier), "--sondes", "0"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        for _ in range(100):
            if http.get(f"/v1/agents/{agent['id']}", headers=auth).json()["connecte"] and http.get(f"/v1/agents/{agent['id']}/projets", headers=auth).json():
                break
            time.sleep(0.1)
        projets = http.get(f"/v1/agents/{agent['id']}/projets", headers=auth).json()
        print(f"  inventaire : projet {projets[0]['nom']} · {len(projets[0]['actions'])} actions déclarées")
        # L'agent n'accepte que les ordres émis à une seconde strictement postérieure à son
        # démarrage (anti-rejeu qui survit au redémarrage, protocole des ordres signés §3).
        time.sleep(1.1)

        cas = [
            ("payments.reconcile signé par le PC", "payments.reconcile", {"reference": "PAY-1042"}, [pc], "accepted"),
            ("escrow.release avec UNE seule signature (niveau double)", "escrow.release", SEQ42, [pc], "refused"),
            ("escrow.release signé par le PC ET l'iPhone", "escrow.release", SEQ42, [pc, iphone], "accepted"),
            ("payments.reconcile signé par une passkey hors de la liste de confiance", "payments.reconcile", {"reference": "PAY-1043"}, [tardive], "refused"),
            ("payments.reconcile avec un paramètre hors du motif déclaré", "payments.reconcile", {"reference": "1042; rm -rf /"}, [pc], "refused"),
        ]
        for i, (titre, action, params, signataires, attendu) in enumerate(cas, 1):
            etape(f"Ordre {i} : {titre}")
            octets = ordre(agent["empreinte"], action, params, f"ord-e2e-{i:04d}-{os.urandom(4).hex()}")
            env_ = {"order": b64(octets), "approvals": [p.approbation(octets) for p in signataires]}
            r = http.post(f"/v1/agents/{agent['id']}/ordres", json={"envelope": env_}, headers=auth)
            assert r.status_code == 202, r.text
            try:
                res = attendre_recu(http, auth, agent["id"], json.loads(octets)["id"])
            except SystemExit:
                print("  journal :", [(e["type"], e["data"]) for e in http.get("/v1/journal", headers=auth).json()[-4:]])
                print("  ordre :", http.get(f"/v1/agents/{agent['id']}/ordres", headers=auth).json()[0])
                connexion.terminate()
                print("  sortie de l'agent :\n   ", connexion.communicate(timeout=10)[0].replace("\n", "\n    "))
                raise
            ok = res["statut"] == attendu
            resultats.append(ok)
            raison = res["recu"].get("reason") or ""
            print(f"  {'OK  ' if ok else 'ÉCHEC'} reçu signé de l'agent : {res['statut']}{' — ' + raison if raison else ''} (attendu : {attendu})")
            verifier_execution(http, auth, res, resultats)

        # ── Lot 2 : c'est le central qui prépare les octets, la console ne fait que signer ──
        cas2 = [
            ("préparé par le central, signé par le PC", "payments.reconcile", {"reference": "PAY-2042"}, [pc], "accepted"),
            ("préparé (niveau double), signé par le PC puis l'iPhone", "escrow.release", SEQ43, [pc, iphone], "accepted"),
            ("préparé, signé par une passkey de l'espace mais HORS liste de confiance", "payments.reconcile", {"reference": "PAY-2043"}, [tardive], "refused"),
        ]
        for i, (titre, action, params, signataires, attendu) in enumerate(cas2, len(cas) + 1):
            etape(f"Ordre {i} : {titre}")
            r = http.post("/v1/ordres/preparation", json={"projet": "kaloum-shop", "env": "production", "action": action, "params": params}, headers=auth)
            assert r.status_code == 201, r.text
            prep = r.json()
            defi = base64.urlsafe_b64decode(prep["defi"] + "=" * (-len(prep["defi"]) % 4))
            for p in signataires:
                r = http.post(f"/v1/ordres/{prep['id']}/approbations", json={"credential": p.signer(defi)}, headers=auth)
                assert r.status_code == 200, r.text
            print(f"  central : {r.json()['signees']}/{r.json()['requises']} signature(s) · {r.json()['statut']}")
            res = attendre_recu(http, auth, agent["id"], prep["id"])
            ok = res["statut"] == attendu
            resultats.append(ok)
            raison = res["recu"].get("reason") or ""
            print(f"  {'OK  ' if ok else 'ÉCHEC'} reçu signé de l'agent : {res['statut']}{' — ' + raison if raison else ''} (attendu : {attendu})")
            verifier_execution(http, auth, res, resultats)

        etape("Journal chaîné de l'espace")
        v = http.get("/v1/journal/verification", headers=auth).json()
        print(f"  {v['evenements']} événements · chaîne {'intacte' if v['intact'] else 'ROMPUE'} · tête {str(v.get('tete'))[:16]}…")
        resultats.append(v["intact"])
    finally:
        if connexion:
            connexion.terminate()
        srv.terminate()
    print(f"\n{'RÉUSSI' if all(resultats) else 'ÉCHEC'} : {sum(resultats)}/{len(resultats)} vérifications")
    sys.exit(0 if all(resultats) else 1)


if __name__ == "__main__":
    main()
