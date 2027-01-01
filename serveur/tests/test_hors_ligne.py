"""Agent hors ligne (lot G, docs/protocole-central-agent.md §45) : ordres signés « en différé » (Entreprise),
fichier `.kantama-ordre`, rapports signés remontés par l'agent à sa reconnexion.

Vrai central, vraie base ; agents factices Ed25519. Ce que l'AGENT garantit (validité signée appliquée par lui,
rejeu refusé même après redémarrage, par fichier comme par la connexion, vérifications de `appliquer`) est essayé
sur le vrai code de l'agent (Go : internal/ordre/differe_test.go, internal/central/horsligne_test.go)."""

import asyncio
import hashlib
import json
import pathlib
import time

import pytest
from conftest import inscrire
from test_connexion import _attendre, _ouvrir
from test_cycle import _enroler, _manifeste, _types, _verification, sql
from test_domaine import entreprise
from test_ordres import DECLARATIONS

from kantama_central import hors_ligne
from outils import AgentFactice, Passkey, b64, de64

VECTEURS = pathlib.Path(__file__).resolve().parents[2] / "spec" / "vecteurs" / "ordre-differe-v1.json"
H = 3600
TRUST = {
    "id": "core.trust.remove",
    "label": "Retirer une passkey",
    "level": "single",
    "environments": [],
    "params": [{"name": "credential_id", "type": "string", "required": True}],
}
DECLS = [*DECLARATIONS, TRUST]


def _defi(octets: bytes) -> bytes:
    return hashlib.sha256(b"kantama/ordre/v1\x00" + octets).digest()


def test_vecteurs_ordre_differe():
    """Mêmes vecteurs que l'agent Go et l'app mobile : défi recalculé, validité lue par le central."""
    v = json.loads(VECTEURS.read_text(encoding="utf-8"))
    assert v["plafond_s"] == hors_ligne.PLAFOND_S == 72 * H
    noms = {c["nom"] for c in v["cas"]}
    assert {"differe_72h", "validite_modifiee", "trop_long", "sans_champ_1h", "deferred_false"} <= noms
    for c in v["cas"]:
        octets = de64(c["octets"])
        assert b64(_defi(octets)) == c["defi"], c["nom"]
        assert c["enveloppe"]["order"] == c["octets"]

        class OrdreLu:  # ce que le central lit d'un ordre : ses octets
            pass

        o = OrdreLu()
        o.octets = c["octets"]
        val = hors_ligne.validite(o)
        assert (val is not None) == c["differe"], c["nom"]
        contenu = json.loads(octets)
        if val:
            assert val["duree_s"] == contenu["expires_at"] - contenu["issued_at"]


async def _agent_entreprise(serveur, http, slug: str, deferred_max: int | None = 72 * H, formule: str = "entreprise"):
    pk, auth = inscrire(http, slug)
    entreprise(slug, formule)
    a = _enroler(http, auth)
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    inv = {"type": "inventory", "services": [], "manifest": _manifeste("kaloum-shop", DECLS)}
    if deferred_max:
        inv["deferred_max"] = deferred_max
    await ws.send(json.dumps(inv))
    assert await _attendre(lambda: "kaloum-shop" in [p["nom"] for p in http.get("/v1/projets", headers=auth).json()])
    return pk, auth, a, ws


def _preparer(http, auth, differe_s: int | None = None, action: str = "core.service.restart", params: dict | None = None):
    corps = {"projet": "kaloum-shop", "env": "production", "action": action, "params": params or {"service": "api_core"}}
    if differe_s is not None:
        corps["differe_s"] = differe_s
    return http.post("/v1/ordres/preparation", json=corps, headers=auth)


def _signer(http, auth, pk: Passkey, o: dict) -> dict:
    r = http.post(f"/v1/ordres/{o['id']}/approbations", json={"credential": pk.signer(de64(o["defi"]))}, headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


@pytest.mark.asyncio
async def test_preparation_refusee_hors_entreprise(serveur, http):
    """Solo et Équipe : 402 à la préparation ET au passage « en différé » ; Entreprise : la validité est dans les
    octets signés ; 5 minutes par défaut ; actions jamais différables ; agent ancien signalé."""
    for formule in ("solo", "equipe"):
        pk, auth, a, ws = await _agent_entreprise(serveur, http, f"hl-{formule}", formule=formule)
        r = _preparer(http, auth, 24 * H)
        assert r.status_code == 402 and r.json()["detail"]["ressource"] == "hors_ligne", r.text
        o = _preparer(http, auth).json()
        assert o["differe"] is None and o["expire_le"] - json.loads(de64(o["octets"]))["issued_at"] == 300
        r = http.post(f"/v1/ordres/{o['id']}/differe", json={"duree_s": 24 * H}, headers=auth)
        assert r.status_code == 402, r.text
        assert http.get("/v1/formule", headers=auth).json()["hors_ligne"]["droit"] is False
        await ws.close()

    pk, auth, a, ws = await _agent_entreprise(serveur, http, "hl-entreprise")
    # Par défaut : 5 minutes, sans le champ.
    o = _preparer(http, auth).json()
    assert "deferred" not in json.loads(de64(o["octets"])) and o["differe"] is None
    # En différé : le champ et la validité sont DANS les octets que chacun signe.
    o = _preparer(http, auth, 24 * H).json()
    c = json.loads(de64(o["octets"]))
    assert c["deferred"] is True and c["expires_at"] - c["issued_at"] == 24 * H
    assert o["differe"] == {"duree_s": 24 * H, "expire_le": c["expires_at"]} and o["expire_le"] == c["expires_at"]
    assert b64(_defi(de64(o["octets"]))) == o["defi"]
    # Plafond : 72 h ; en dessous d'une heure, la connexion suffit.
    assert _preparer(http, auth, 72 * H + 1).status_code == 422
    assert _preparer(http, auth, 600).status_code == 422
    # Jamais différables : confiance des agents, actions irréversibles (déclaration de l'agent).
    r = _preparer(http, auth, 24 * H, "core.trust.remove", {"credential_id": "abc"})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "non_differable", r.text
    sql(
        "UPDATE projets SET actions = (SELECT jsonb_agg(CASE WHEN x->>'id' = 'payments.reconcile' THEN x || '{\"irreversible\": true}' ELSE x END) "
        "FROM jsonb_array_elements(actions) x) WHERE nom = 'kaloum-shop'"
    )
    r = _preparer(http, auth, 24 * H, "payments.reconcile", {"reference": "PAY-123456"})
    assert r.status_code == 422 and "irréversible" in r.json()["detail"]["message"], r.text
    # Passage en différé à la relecture, avant toute signature, puis retour à 5 minutes.
    o = _preparer(http, auth).json()
    d = http.post(f"/v1/ordres/{o['id']}/differe", json={"duree_s": 48 * H}, headers=auth)
    assert d.status_code == 200, d.text
    c = json.loads(de64(d.json()["octets"]))
    assert c["deferred"] is True and c["expires_at"] - c["issued_at"] == 48 * H and d.json()["defi"] != o["defi"]
    d = http.post(f"/v1/ordres/{o['id']}/differe", json={"duree_s": None}, headers=auth)
    assert "deferred" not in json.loads(de64(d.json()["octets"])) and d.json()["differe"] is None
    # Une fois signé, la validité ne change plus.
    _signer(http, auth, pk, d.json())
    assert http.post(f"/v1/ordres/{o['id']}/differe", json={"duree_s": 24 * H}, headers=auth).status_code == 409
    assert "ordre.differe" in _types(http, auth)
    await ws.close()

    # Agent antérieur au lot G (n'annonce pas deferred_max) : il refuserait l'ordre → 409, signalé.
    pk, auth, a, ws = await _agent_entreprise(serveur, http, "hl-ancien", deferred_max=None)
    r = _preparer(http, auth, 24 * H)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "agent_a_mettre_a_jour", r.text
    await ws.close()


@pytest.mark.asyncio
async def test_plafond_regle_par_l_espace(serveur, http):
    pk, auth, a, ws = await _agent_entreprise(serveur, http, "hl-plafond")
    v = http.get("/v1/espace/hors-ligne", headers=auth).json()
    assert v == {"droit": True, "plafond_s": 72 * H, "max_s": 72 * H, "choix_s": [H, 6 * H, 24 * H, 48 * H, 72 * H], "min_s": H}
    r = http.put("/v1/espace/hors-ligne", json={"max_s": 24 * H}, headers=auth)
    assert r.status_code == 200 and r.json()["choix_s"] == [H, 6 * H, 24 * H], r.text
    assert http.put("/v1/espace/hors-ligne", json={"max_s": 72 * H + 1}, headers=auth).status_code == 422
    assert _preparer(http, auth, 48 * H).status_code == 422
    assert _preparer(http, auth, 24 * H).status_code == 201
    assert http.get("/v1/formule", headers=auth).json()["hors_ligne"]["max_s"] == 24 * H
    assert "espace.hors_ligne" in _types(http, auth)
    entreprise("hl-plafond", "solo")
    assert http.put("/v1/espace/hors-ligne", json={"max_s": 6 * H}, headers=auth).status_code == 402
    await ws.close()


def _rapport(
    agent: AgentFactice,
    octets: bytes,
    statut: str = "accepted",
    raison: str | None = None,
    at: int | None = None,
    resultat: str | None = "succeeded",
    via="file",
    lignes=True,
):
    """Rapport tel que `kantama agent appliquer` le dépose : reçu et résultat signés « via: file »."""
    o = json.loads(octets)
    at = at or int(time.time())
    recu = {"v": 1, "order_id": o["id"], "order_sha256": hashlib.sha256(octets).hexdigest(), "agent": agent.empreinte, "status": statut, "at": at}
    if raison:
        recu["reason"] = raison
    if via:
        recu["via"] = via
    rb = json.dumps(recu, separators=(",", ":")).encode()
    rap = {"format": "kantama/recu-hors-ligne/v1", "order_id": o["id"], "receipt": b64(rb), "receipt_signature": agent.signer(b"kantama/recu/v1", rb)}
    if statut == "accepted" and resultat:
        res = {
            "v": 1,
            "order_id": o["id"],
            "order_sha256": hashlib.sha256(octets).hexdigest(),
            "agent": agent.empreinte,
            "action": o["action"],
            "status": resultat,
            "target": "compose api_core",
            "started_at": at,
            "finished_at": at + 2,
            "via": "file",
        }
        sb = json.dumps(res, separators=(",", ":")).encode()
        rap["result"], rap["result_signature"] = b64(sb), agent.signer(b"kantama/resultat/v1", sb)
    if lignes:
        rap["lines"] = [{"seq": 1, "at": at * 1000, "step": "debut", "line": "core.service.restart · production · api_core"}]
    return {"type": "offline", "report": rap}, hashlib.sha256(rb).hexdigest()


async def _jusqua_type(ws, type_: str, delai: float = 5) -> dict | None:
    """Lit le canal jusqu'au message `type_` (les ordres rejoués par le central passent avant) ; None au délai."""
    fin = time.monotonic() + delai
    while time.monotonic() < fin:
        try:
            m = json.loads(await asyncio.wait_for(ws.recv(), fin - time.monotonic()))
        except TimeoutError:
            return None
        if m.get("type") == type_:
            return m
    return None


@pytest.mark.asyncio
async def test_rapport_hors_ligne_dans_l_activite(serveur, http):
    """Ordre en différé signé pendant la coupure, téléchargé, appliqué par fichier ; à la reconnexion, le rapport
    signé entre à l'Activité et au journal chaîné avec sa vraie date ; le rejeu par la connexion ne change rien."""
    pk, auth, a, ws = await _agent_entreprise(serveur, http, "hl-rapport")
    await ws.close()  # coupure : le serveur ne joint plus le central
    o = _preparer(http, auth, 24 * H).json()
    assert http.get(f"/v1/ordres/{o['id']}/fichier", headers=auth).status_code == 409  # pas encore signé
    o = _signer(http, auth, pk, o)
    assert o["statut"] == "waiting" and o["telechargeable"] is True
    f = http.get(f"/v1/ordres/{o['id']}/fichier", headers=auth)
    assert f.status_code == 200 and "attachment" in f.headers["content-disposition"] and ".kantama-ordre" in f.headers["content-disposition"]
    fichier = f.json()
    assert fichier["format"] == "kantama/ordre-hors-ligne/v1" and fichier["envelope"]["order"] == o["octets"] and len(fichier["envelope"]["approvals"]) == 1
    assert set(fichier["envelope"]["approvals"][0]) == {"credential_id", "authenticator_data", "client_data_json", "signature"}
    assert "ordre.telecharge" in _types(http, auth)

    # Appliqué 2 h plus tôt, hors ligne ; reconnexion : le rapport remonte.
    octets = de64(o["octets"])
    applique = int(time.time()) - 2 * H
    msg, recu_sha = _rapport(a, octets, at=applique)
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    await ws.send(json.dumps(msg))
    ack = await _jusqua_type(ws, "offline_ack")
    assert ack == {"type": "offline_ack", "order_id": o["id"], "receipt_sha256": recu_sha}
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["statut"] == "succeeded" and d["recu"]["via"] == "fichier" and d["recu"]["at"] == applique
    assert d["hors_ligne"]["applique_le"] == applique and d["hors_ligne"]["accepte"] is True and d["telechargeable"] is False
    lignes = http.get(f"/v1/ordres/{o['id']}/execution", headers=auth).json()
    assert lignes and "api_core" in lignes[0]["texte"]
    journal = http.get("/v1/journal?derniers=200", headers=auth).json()
    recus = [e for e in journal if e["type"] == "ordre.recu_agent" and e["data"]["ordre"] == o["id"]]
    assert recus[-1]["data"]["via"] == "fichier" and recus[-1]["data"]["applique_le"] == applique and recus[-1]["data"]["recu_sha256"] == recu_sha
    execs = [e for e in journal if e["type"] == "ordre.execute" and e["data"]["ordre"] == o["id"]]
    assert execs and execs[-1]["data"]["via"] == "fichier" and execs[-1]["data"]["execute_le"] == applique + 2

    # Le central avait l'ordre « en attente » : il le rejoue par la connexion ; l'agent le refuse (déjà exécuté).
    await ws.send(json.dumps(a.recu(octets, "refused", "ordre déjà exécuté (appliqué hors ligne, par fichier, le …)")))
    assert await _attendre(lambda: sum(1 for e in http.get("/v1/journal?derniers=50", headers=auth).json() if e["type"] == "ordre.recu_agent") >= 2)
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["statut"] == "succeeded" and d["recu"]["via"] == "fichier", "le refus du rejeu ne doit pas effacer l'application hors ligne"

    # Rapport renvoyé (accusé perdu) : idempotent.
    n = len(http.get("/v1/journal?derniers=500", headers=auth).json())
    await ws.send(json.dumps(msg))
    assert (await _jusqua_type(ws, "offline_ack"))["receipt_sha256"] == recu_sha
    assert len(http.get("/v1/journal?derniers=500", headers=auth).json()) == n
    # Un second passage du fichier, refusé par l'agent, est inscrit sans changer l'issue.
    msg2, sha2 = _rapport(a, octets, "refused", "ordre déjà exécuté", resultat=None, lignes=False)
    await ws.send(json.dumps(msg2))
    assert (await _jusqua_type(ws, "offline_ack"))["receipt_sha256"] == sha2
    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["statut"] == "succeeded" and d["hors_ligne"]["refus"] == ["ordre déjà exécuté"]
    assert _verification(http, auth)["intact"]
    # L'export de l'Activité (Entreprise) porte le reçu hors ligne, vérifiable : il est au journal.
    x = http.get("/v1/activite/export?format=json", headers=auth).json()
    ox = next(z for z in x["ordres"] if z["id"] == o["id"])
    assert ox["recu"]["sha256"] == recu_sha
    await ws.close()


@pytest.mark.asyncio
async def test_rapport_falsifie_refuse(serveur, http):
    """Le central ne fabrique ni ne modifie un rapport : signature invalide → rien d'inscrit, pas d'accusé ; reçu
    d'un autre ordre, d'un autre agent, sans « via: file » → écarté (incohérent)."""
    pk, auth, a, ws = await _agent_entreprise(serveur, http, "hl-faux")
    await ws.close()
    o = _signer(http, auth, pk, _preparer(http, auth, 6 * H).json())
    octets = de64(o["octets"])
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"

    # Signé par une autre clé (le central, un intrus) : refusé, sans accusé.
    intrus = AgentFactice()
    intrus.empreinte = a.empreinte
    faux, _ = _rapport(intrus, octets)
    await ws.send(json.dumps(faux))
    assert await _jusqua_type(ws, "offline_ack", 1.5) is None
    # Reçu modifié après signature (statut, date) : même refus.
    vrai, _ = _rapport(a, octets)
    rb = json.loads(de64(vrai["report"]["receipt"]))
    rb["at"] -= 86400
    vrai["report"]["receipt"] = b64(json.dumps(rb, separators=(",", ":")).encode())
    await ws.send(json.dumps(vrai))
    assert await _jusqua_type(ws, "offline_ack", 1.5) is None
    # Bien signé, mais sans « via: file » (un reçu de la connexion présenté comme hors ligne) : écarté.
    sans_via, _ = _rapport(a, octets, via=None)
    await ws.send(json.dumps(sans_via))
    assert await _jusqua_type(ws, "offline_ack")
    # Bien signé, pour d'autres octets que ceux de l'ordre : écarté.
    autre = json.loads(octets)
    autre["params"] = {"service": "api_payment"}
    mauvais, _ = _rapport(a, json.dumps(autre, separators=(",", ":")).encode())
    await ws.send(json.dumps(mauvais))
    assert await _jusqua_type(ws, "offline_ack")

    d = http.get(f"/v1/ordres/{o['id']}", headers=auth).json()
    assert d["statut"] in ("waiting", "sent") and d["hors_ligne"] is None and d["recu"] is None
    types = _types(http, auth)
    assert types.count("recu.signature_invalide") == 2 and types.count("recu.incoherent") == 2
    assert _verification(http, auth)["intact"]
    await ws.close()


@pytest.mark.asyncio
async def test_retour_a_une_formule_inferieure(serveur, http):
    """Un ordre déjà préparé ou signé en différé reste valable jusqu'à son expiration signée ; seule la préparation
    d'un NOUVEL ordre en différé est refusée (402)."""
    pk, auth, a, ws = await _agent_entreprise(serveur, http, "hl-retour")
    await ws.close()
    signe = _signer(http, auth, pk, _preparer(http, auth, 24 * H).json())
    brouillon = _preparer(http, auth, 48 * H).json()
    entreprise("hl-retour", "solo")
    assert _preparer(http, auth, 24 * H).status_code == 402
    assert http.post(f"/v1/ordres/{_preparer(http, auth).json()['id']}/differe", json={"duree_s": 6 * H}, headers=auth).status_code == 402
    # Le brouillon en différé se signe encore ; les deux se téléchargent.
    signe2 = _signer(http, auth, pk, brouillon)
    assert signe2["statut"] == "waiting" and signe2["differe"]["duree_s"] == 48 * H
    for o in (signe, signe2):
        assert http.get(f"/v1/ordres/{o['id']}/fichier", headers=auth).status_code == 200
    # Et l'agent qui se reconnecte reçoit ces ordres (rien n'est bloqué par le central).
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    recus = set()
    for _ in range(2):
        m = await _jusqua_type(ws, "order")
        recus.add(json.loads(de64(m["envelope"]["order"]))["id"])
    assert recus == {signe["id"], signe2["id"]}
    await ws.close()
