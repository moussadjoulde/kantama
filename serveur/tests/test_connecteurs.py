"""Lot 6 : connecteurs de plateformes et coûts consolidés, côté central.

Vrai central (uvicorn), vraie base. Un agent factice annonce un connecteur Vercel ; la « console » de
l'essai scelle le JETON pour la clé de l'agent (comme lib/secrets.ts), le central relaie le lot ; l'agent
annonce ensuite l'état lu et les coûts lus par API, exécute un geste signé. On vérifie que le central :
- ne voit jamais le jeton (base entière, journaux, flux SSE, réponses) — ni en clair, ni encodé ;
- ne garde de l'inventaire que la forme attendue (lien non https, champ inconnu, gravité inventée : écartés) ;
- refuse un geste hors de l'environnement du connecteur ou sans jeton, et le jeton hors de son environnement ;
- consolide les coûts par projet, plateforme et mois, avec leur source, sans convertir les devises.
"""

import asyncio
import hashlib
import json
import logging
import time

import httpx
import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir
from test_variables import Capture, CleAgent, _contenu_de_la_base, _formes, aad, lot

from kantama_central.routes_couts import mois_courant, mois_precedents
from outils import b64, de64

JETON = "vcp_jeton-essai-0f6c1d2e8b7a45e1-ne-doit-jamais-sortir"
TEMOIN = "temoin-champ-inconnu-7d1a"  # glissé par un « agent » dans un champ inconnu : doit disparaître

SECRETS = {
    "id": "core.secrets.apply",
    "label": "Appliquer un lot de variables",
    "level": "single",
    "levels": {"production": "double", "preproduction": "single"},
    "environments": [],
    "params": [
        {"name": "service", "type": "choice", "required": True, "choices": ["front"]},
        {"name": "batch", "type": "string", "required": True, "pattern": "[0-9a-f]{64}", "max_length": 64},
    ],
}
REDEPLOY = {
    "id": "core.vercel.redeploy",
    "label": "Redéployer sur Vercel",
    "level": "single",
    "levels": {"preproduction": "single"},
    "environments": ["preproduction"],
    "params": [
        {"name": "connector", "type": "choice", "required": True, "choices": ["front"]},
        {"name": "deployment", "type": "string", "required": True, "pattern": "dpl_[A-Za-z0-9]{1,64}", "max_length": 68},
    ],
}
PURGE = {
    "id": "core.cloudflare.purge",
    "label": "Purger le cache Cloudflare",
    "level": "single",
    "environments": ["production"],
    "params": [
        {"name": "connector", "type": "choice", "required": True, "choices": ["dns"]},
        {"name": "zone", "type": "string", "required": True, "pattern": "[a-z.]{3,60}", "max_length": 253},
    ],
}


def _fichier(revision=0, variables=()):
    return {
        "env": "preproduction",
        "service": "front",
        "kind": "connector",
        "file": "/var/lib/kantama-agent/variables/preproduction/front.env",
        "revision": revision,
        "variables": list(variables),
        "provider": "vercel",
        "token": "VERCEL_TOKEN",
    }


def _connecteur(jeton_pose: bool, costs=()):
    mois = mois_precedents(mois_courant(), 2)
    base = {
        "name": "front",
        "label": "Site",
        "provider": "vercel",
        "env": "preproduction",
        "token": "VERCEL_TOKEN",
        "token_set": jeton_pose,
        "target": "prj_essai",
        "status": "" if not jeton_pose else "ok",
        "error": "" if jeton_pose else "jeton absent : saisissez la variable VERCEL_TOKEN du connecteur front (page Variables, preproduction)",
        "costs_mode": "api",
        "sections": [],
        "costs": list(costs),
    }
    if jeton_pose:
        base.update(
            {
                "summary": "production : READY",
                "read_at": int(time.time()),
                "costs_at": int(time.time()),
                "secret_inconnu": TEMOIN,
                "sections": [
                    {
                        "kind": "deployments",
                        "title": "Déploiements",
                        "total": 25,
                        "items": [
                            {
                                "id": "dpl_essai02",
                                "title": "site-essai-02.vercel.app",
                                "state": "ERROR",
                                "status": "panne",
                                "url": "https://vercel.com/essai/site-essai/dpl02",
                                "actions": [{"id": "core.vercel.redeploy", "label": "Redéployer", "params": {"connector": "front", "deployment": "dpl_essai02"}}],
                            },
                            {
                                "id": "dpl_essai03",
                                "title": "piégé",
                                "status": "catastrophe",  # gravité inventée : écartée
                                "url": "javascript:alert(1)",  # lien non https : écarté
                                "actions": [{"id": "core.vercel.delete", "label": "Supprimer", "params": {"x": "y"}}],  # hors liste fermée
                            },
                        ],
                    }
                ],
            }
        )
        if not costs:
            base["costs"] = [
                {"month": mois[1], "amount": 1.2, "currency": "USD", "source": "api", "detail": "1 ligne(s) FOCUS du projet"},
                {"month": mois[0], "amount": 7.75, "currency": "USD", "source": "api", "detail": "3 ligne(s) FOCUS du projet"},
                {"month": "2026-13", "amount": 99, "currency": "USD"},  # mois impossible : écarté
                {"month": mois[0], "amount": True, "currency": "EUR"},  # pas un montant : écarté
            ]
    return base


def _inventaire(jeton_pose=False, revision=0, variables=()):
    manifeste = {
        "project": "cas",
        "label": "Cas",
        "sha256": "9a" * 32,
        "environments": ["production", "preproduction"],
        "actions": [d["id"] for d in (SECRETS, REDEPLOY, PURGE)],
        "declarations": [SECRETS, REDEPLOY, PURGE],
    }
    dns = {"name": "dns", "provider": "cloudflare", "env": "production", "token": "CF_TOKEN", "token_set": False, "sections": [], "costs": []}
    return {"type": "inventory", "services": [], "manifest": manifeste, "variables": [_fichier(revision, variables)], "connectors": [_connecteur(jeton_pose), dns]}


def _resultat(agent, octets: bytes, **champs) -> dict:
    o = json.loads(octets)
    r = json.dumps(
        {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": "succeeded",
            "started_at": int(time.time()) - 1,
            "finished_at": int(time.time()),
            **champs,
        }
    ).encode()
    return {"type": "result", "result": b64(r), "signature": agent.signer(b"kantama/resultat/v1", r)}


async def _lire_flux(serveur: str, auth: dict, recu: list[str], fin: asyncio.Event) -> None:
    """Le flux SSE de l'espace (journal + déroulés), tel que la console le reçoit."""
    async with httpx.AsyncClient(base_url=f"http://{serveur}", headers=auth, timeout=None) as c, c.stream("GET", "/v1/flux", params={"apres": 0}) as r:
        async for morceau in r.aiter_text():
            recu.append(morceau)
            if fin.is_set():
                return


@pytest.mark.asyncio
async def test_connecteur_jeton_jamais_au_central_et_geste_signe(serveur, http):
    capture = Capture()
    racine = logging.getLogger()
    racine.addHandler(capture)
    niveaux = {n: logging.getLogger(n).level for n in ("sqlalchemy.engine", "uvicorn.access", "uvicorn.error", "kantama_central")}
    for n in niveaux:
        logging.getLogger(n).setLevel(logging.INFO)
    flux: list[str] = []
    fin = asyncio.Event()
    lecteur = None
    try:
        pk, auth, a = _agent_approuve(http, "connecteurs")
        lecteur = asyncio.create_task(_lire_flux(serveur, auth, flux, fin))
        ws = await _ouvrir(serveur, a)
        await ws.recv()
        cle = CleAgent(a)
        await ws.send(json.dumps(cle.message))
        await ws.send(json.dumps(_inventaire()))
        assert await _attendre(lambda: http.get("/v1/projets/cas", headers=auth).status_code == 200)
        assert await _attendre(lambda: http.get("/v1/projets/cas/variables", headers=auth).json()["cle"] is not None)

        p = http.get("/v1/projets/cas", headers=auth).json()
        front = next(c for c in p["connecteurs"] if c["name"] == "front")
        assert front["token_set"] is False and front["token"] == "VERCEL_TOKEN" and "jeton absent" in front["error"]

        # Sans jeton, le geste ne se prépare pas (l'agent le refuserait de toute façon).
        prep = {"projet": "cas", "env": "preproduction", "action": "core.vercel.redeploy", "params": {"connector": "front", "deployment": "dpl_essai02"}}
        r = http.post("/v1/ordres/preparation", json=prep, headers=auth)
        assert r.status_code == 422 and "jeton absent" in r.json()["detail"]["message"], r.text

        # Le jeton ne se règle que dans l'environnement du connecteur.
        hors = lot(a, cle, "production", "front", 0, {"VERCEL_TOKEN": JETON})
        r = http.post("/v1/projets/cas/variables/lots", json={"env": "production", "service": "front", "lot": b64(hors)}, headers=auth)
        assert r.status_code == 422 and "se règle en preproduction" in r.text

        # Jeton scellé dans le « navigateur » pour la clé de l'agent, relayé tel quel.
        octets_lot = lot(a, cle, "preproduction", "front", 0, {"VERCEL_TOKEN": JETON})
        r = http.post("/v1/projets/cas/variables/lots", json={"env": "preproduction", "service": "front", "lot": b64(octets_lot)}, headers=auth)
        assert r.status_code == 201, r.text
        o = r.json()
        assert o["requises"] == 1
        signe = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth).json()
        assert signe["statut"] == "sent"
        recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
        ch = json.loads(de64(recu["attachment"]))["changes"][0]
        assert cle.ouvrir(de64(ch["value"]), aad(a.empreinte, "cas", "preproduction", "front", "VERCEL_TOKEN")).decode() == JETON
        octets_ordre = de64(recu["envelope"]["order"])
        await ws.send(json.dumps(a.recu(octets_ordre, "accepted")))
        await ws.send(
            json.dumps(_resultat(a, octets_ordre, service="front", revision=1, set=["VERCEL_TOKEN"], unset=[], file=_fichier()["file"], effect="connector_reloaded"))
        )
        assert await _attendre(lambda: http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["statut"] == "succeeded")

        # L'agent relit la plateforme avec le jeton et annonce ce que l'API a rendu.
        await ws.send(json.dumps(_inventaire(True, 1, [{"name": "VERCEL_TOKEN", "version": 1, "at": int(time.time()), "order_id": o["id"]}])))
        assert await _attendre(lambda: next(c for c in http.get("/v1/projets/cas", headers=auth).json()["connecteurs"] if c["name"] == "front")["token_set"])
        front = next(c for c in http.get("/v1/projets/cas", headers=auth).json()["connecteurs"] if c["name"] == "front")
        assert front["status"] == "ok" and front["summary"] == "production : READY" and "secret_inconnu" not in front
        items = front["sections"][0]["items"]
        assert front["sections"][0]["total"] == 25
        assert items[0]["url"].startswith("https://") and items[0]["actions"][0]["id"] == "core.vercel.redeploy"
        assert items[1]["url"] == "" and items[1]["status"] == "" and items[1]["actions"] == []
        assert [x["month"] for x in front["costs"]] == mois_precedents(mois_courant(), 2)[::-1]

        # Le geste se signe dans l'environnement de son connecteur, pas ailleurs.
        r = http.post("/v1/ordres/preparation", json={**prep, "env": "production"}, headers=auth)
        assert r.status_code == 422
        # Gestes hors liste fermée ou paramètre hors motif : refusés avant toute signature.
        assert http.post("/v1/ordres/preparation", json={**prep, "action": "core.vercel.delete"}, headers=auth).status_code == 422
        assert http.post("/v1/ordres/preparation", json={**prep, "params": {"connector": "front", "deployment": "https://ailleurs"}}, headers=auth).status_code == 422
        # Un connecteur sans jeton reste bloqué même si son geste est déclaré.
        r = http.post(
            "/v1/ordres/preparation",
            json={"projet": "cas", "env": "production", "action": "core.cloudflare.purge", "params": {"connector": "dns", "zone": "exemple.com"}},
            headers=auth,
        )
        assert r.status_code == 422 and "CF_TOKEN" in r.text

        r = http.post("/v1/ordres/preparation", json=prep, headers=auth)
        assert r.status_code == 201, r.text
        g = r.json()
        assert json.loads(de64(g["octets"]))["params"] == {"connector": "front", "deployment": "dpl_essai02"}
        http.post(f"/v1/ordres/{g['id']}/approbations", json={"credential": pk.signer(de64(g["defi"]))}, headers=auth)
        recu = json.loads(await asyncio.wait_for(ws.recv(), 5))
        octets_g = de64(recu["envelope"]["order"])
        await ws.send(json.dumps(a.recu(octets_g, "accepted")))
        await ws.send(
            json.dumps({"type": "execution", "order_id": g["id"], "seq": 1, "step": "debut", "line": "core.vercel.redeploy · preproduction · connecteur front"})
        )
        bilan = {
            "connector": "front",
            "provider": "vercel",
            "target": "dpl_essai02",
            "http": 200,
            "ref": "dpl_nouveau01",
            "url": "https://site-essai-nouveau.vercel.app",
            "jeton": TEMOIN,
        }
        await ws.send(json.dumps(_resultat(a, octets_g, connector=bilan)))
        assert await _attendre(lambda: http.get(f"/v1/ordres/{g['id']}", headers=auth).json()["statut"] == "succeeded")
        res = http.get(f"/v1/ordres/{g['id']}", headers=auth).json()["resultat"]
        assert res["connector"] == {
            "connector": "front",
            "provider": "vercel",
            "target": "dpl_essai02",
            "ref": "dpl_nouveau01",
            "http": 200,
            "url": "https://site-essai-nouveau.vercel.app",
        }
        ev = [e for e in http.get("/v1/journal", headers=auth).json() if e["type"] == "ordre.execute"][-1]
        assert ev["data"]["connecteur"]["ref"] == "dpl_nouveau01" and ev["data"]["action"] == "core.vercel.redeploy"

        # Coûts lus par API : historique gardé par le central, source affichée, devise telle que fournie.
        v = http.get("/v1/projets/cas/couts", headers=auth).json()
        api = [x for x in v["lignes"] if x["source"] == "api"]
        m0, m1 = mois_precedents(mois_courant(), 2)
        assert len(api) == 1 and api[0]["plateforme"] == "vercel" and api[0]["connecteur"] == "front" and api[0]["devise"] == "USD"
        assert api[0]["montants"] == {m0: "7.75", m1: "1.20"} and api[0]["details"][m1] == "1 ligne(s) FOCUS du projet"
        assert v["totaux"][m1] == {"USD": "1.20"} and v["connecteurs"][0]["costs_mode"] == "api"

        await ws.close()
        fin.set()
        await asyncio.sleep(1)

        # Le jeton n'apparaît NULLE PART côté central : base entière, journaux, flux, réponses de l'API.
        base = await _contenu_de_la_base()
        journaux = "\n".join(capture.lignes)
        sse = "".join(flux)
        reponses = "\n".join(
            http.get(u, headers=auth).text for u in ("/v1/projets/cas", "/v1/projets/cas/variables", "/v1/ordres", "/v1/journal?derniers=500", "/v1/couts")
        )
        assert "ordre.execute" in sse and "variables.lot_prepare" in sse and "core.vercel.redeploy" in sse  # le flux a bien tout vu passer
        assert "INSERT" in journaux or "sqlalchemy" in journaux.lower()
        for forme in _formes(JETON):
            assert forme not in base, f"jeton trouvé en base ({forme!r})"
            assert forme not in journaux, "jeton trouvé dans les journaux du central"
            assert forme not in sse, "jeton trouvé dans le flux SSE"
            assert forme not in reponses, "jeton trouvé dans une réponse du central"
        assert TEMOIN not in base and TEMOIN not in reponses  # champs inconnus jamais gardés
        assert http.get("/v1/journal/verification", headers=auth).json()["intact"] is True
    finally:
        fin.set()
        if lecteur is not None:
            lecteur.cancel()
        racine.removeHandler(capture)
        for n, niv in niveaux.items():
            logging.getLogger(n).setLevel(niv)


@pytest.mark.asyncio
async def test_couts_saisis_et_consolides(serveur, http):
    pk, auth, a = _agent_approuve(http, "couts")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(json.dumps(_inventaire(True)))
    assert await _attendre(
        lambda: http.get("/v1/projets/cas/couts", headers=auth).status_code == 200 and http.get("/v1/projets/cas/couts", headers=auth).json()["lignes"]
    )
    courant_ = mois_courant()
    m = mois_precedents(courant_, 6)

    def saisir(**champs):
        corps = {"plateforme": "supabase", "libelle": "Supabase Pro", "montant": "25", "devise": "USD", "depuis": m[3], **champs}
        return http.post("/v1/projets/cas/couts", json=corps, headers=auth)

    # Refus explicites, champ par champ.
    for champs, champ in (
        ({"devise": "usd"}, "devise"),
        ({"devise": "€"}, "devise"),
        ({"montant": "douze"}, "montant"),
        ({"montant": "12.345"}, "montant"),
        ({"montant": "-3"}, "montant"),
        ({"depuis": "2026-13"}, "depuis"),
        ({"jusqua": m[0]}, "jusqua"),
        ({"plateforme": "aws"}, "plateforme"),
        ({"libelle": "   "}, "libelle"),
    ):
        r = saisir(**champs)
        assert r.status_code == 422 and r.json()["detail"]["champ"] == champ, (champs, r.text)

    sb = saisir(montant="25,00").json()["id"]
    vps = saisir(plateforme="serveur", libelle="VPS Hetzner CX22", montant="4.51", devise="EUR", depuis=m[0]).json()["id"]
    eas = saisir(plateforme="eas", libelle="EAS Production", montant="99", depuis=m[5]).json()["id"]
    v = http.get("/v1/projets/cas/couts", headers=auth).json()
    assert v["mois"] == m and v["mois_courant"] == courant_
    lignes = {x["libelle"]: x for x in v["lignes"]}
    assert lignes["Supabase Pro"]["source"] == "saisi" and lignes["Supabase Pro"]["saisi_par"] == "Ibrahima D."
    assert lignes["Supabase Pro"]["montants"] == {x: "25.00" for x in m[3:]}
    assert lignes["VPS Hetzner CX22"]["montants"] == {x: "4.51" for x in m}
    assert lignes["EAS Production"]["montants"] == {m[5]: "99.00"}
    # Totaux par devise, jamais convertis : USD (API + saisis) et EUR séparés.
    assert v["totaux"][m[5]] == {"EUR": "4.51", "USD": f"{25 + 99 + 1.2:.2f}"}
    assert v["totaux"][m[4]] == {"EUR": "4.51", "USD": f"{25 + 7.75:.2f}"}
    assert v["totaux"][m[0]] == {"EUR": "4.51"}

    # Terminé le mois dernier : plus rien ce mois-ci ; retiré : disparaît, au journal.
    assert http.post(f"/v1/projets/cas/couts/{sb}/fin", json={"jusqua": m[4]}, headers=auth).status_code == 200
    assert http.post(f"/v1/projets/cas/couts/{sb}/fin", json={"jusqua": m[0]}, headers=auth).status_code == 422
    assert http.delete(f"/v1/projets/cas/couts/{eas}", headers=auth).status_code == 200
    assert http.delete(f"/v1/projets/cas/couts/{eas}", headers=auth).status_code == 404
    v = http.get("/v1/projets/cas/couts", headers=auth).json()
    lignes = {x["libelle"]: x for x in v["lignes"]}
    assert "EAS Production" not in lignes and lignes["Supabase Pro"]["montants"] == {m[3]: "25.00", m[4]: "25.00"}
    types = [e["type"] for e in http.get("/v1/journal", headers=auth).json()]
    assert types.count("cout.saisi") == 3 and "cout.termine" in types and "cout.retire" in types

    # Vue de l'espace : même consolidation ; un autre espace ne voit rien.
    tout = http.get("/v1/couts", headers=auth).json()
    assert tout["projets"] == ["cas"] and {x["libelle"] for x in tout["lignes"]} == {"Site", "Supabase Pro", "VPS Hetzner CX22"}
    _, autre = __import__("conftest").inscrire(http, "couts-autre")
    assert http.get("/v1/projets/cas/couts", headers=autre).status_code == 404
    assert http.delete(f"/v1/projets/cas/couts/{vps}", headers=autre).status_code == 404
    assert http.get("/v1/couts", headers=autre).json()["lignes"] == []
    await ws.close()
