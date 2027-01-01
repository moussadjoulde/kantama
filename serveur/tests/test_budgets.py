"""Budgets de coûts (lot M, docs/protocole-central-agent.md §51) : budget mensuel dans UNE devise (rien n'est converti, un
taux de change est refusé), seuils 50/80/100 % et leurs alertes (push, SMS seulement au dépassement si le gestionnaire l'a
choisi), projection de fin de mois exacte sur des relevés connus, anomalie d'un jour à l'autre, avertissement sans
blocage (un geste de secours n'est jamais concerné, rien n'entre dans les octets signés), suggestions d'économie
préparées mais jamais transmises sans signature, formule, rapport mensuel (JSON et CSV).

Vrai central, vraie base ; agents factices Ed25519, faux Expo, faux Nimba ; horloge injectée (`outils/espace.py budgets
--a`, fonctions pures), jamais d'attente d'un vrai jour."""

import asyncio
import calendar
import json
import time
from decimal import Decimal

import pytest
from conftest import inscrire
from test_connexion import _attendre, _ouvrir
from test_cycle import _cli, _enroler, _signer, sql
from test_domaine import entreprise
from test_mobile import _lier, expo  # noqa: F401  (fixture)
from test_politiques import _ordre_recu
from test_sms import _verifier_numero, nimba  # noqa: F401  (fixture)

from kantama_central import budgets, sms
from kantama_central.modeles import Budget
from outils import de64

J = 86400
SHA = "c" * 40
SERVICE = {"name": "service", "type": "choice", "required": True, "choices": ["web"]}
BRANCHE = {"name": "branch", "type": "string", "required": True, "pattern": "[A-Za-z0-9_/.-]{1,200}", "max_length": 200}
DECLS = [
    {
        "id": "core.preview.deploy",
        "label": "Prévisualiser une branche",
        "level": "single",
        "environments": ["preproduction"],
        "params": [SERVICE, BRANCHE, {"name": "commit", "type": "string", "required": True, "pattern": "[0-9a-f]{40}", "max_length": 40}],
    },
    {"id": "core.preview.remove", "label": "Retirer une prévisualisation", "level": "single", "environments": ["preproduction"], "params": [SERVICE, BRANCHE]},
    {"id": "core.rollback", "label": "Revenir à la version précédente", "level": "single", "environments": [], "params": [SERVICE]},
    {"id": "core.project.pause", "label": "Mettre le projet en pause", "level": "single", "environments": [], "params": []},
]
PREVISUS = [
    {
        "env": "preproduction",
        "service": "web",
        "production_branch": "main",
        "host": "{branch}.preview.demo.test",
        "max": 3,
        "ttl": 259200,
        "tls": False,
        "branches": [{"name": "feature/panier", "sha": SHA, "author": "Awa", "at": 3, "subject": "panier"}],
        "online": [{"branch": "feature/panier", "slug": "feature-panier", "host": "feature-panier.preview.demo.test", "commit": SHA, "at": 1, "expires_at": 2}],
    }
]


def _mois() -> str:
    return budgets.mois_de(int(time.time()))


def _connecteur(montant: float, devise: str = "USD") -> dict:
    return {
        "name": "front",
        "label": "Site",
        "provider": "vercel",
        "env": "preproduction",
        "token": "VERCEL_TOKEN",
        "token_set": True,
        "status": "ok",
        "costs_mode": "api",
        "sections": [],
        "costs": [{"month": _mois(), "amount": montant, "currency": devise, "source": "api", "detail": "lignes FOCUS du projet"}],
        "costs_at": int(time.time()),
    }


def _inventaire(cout: float | None = None) -> dict:
    return {
        "type": "inventory",
        "services": [],
        "previews": PREVISUS,
        "connectors": [_connecteur(cout)] if cout is not None else [],
        "manifest": {
            "project": "boutique",
            "label": "Boutique",
            "sha256": "ef" * 32,
            "environments": ["production", "preproduction"],
            "actions": [d["id"] for d in DECLS],
            "declarations": DECLS,
        },
    }


async def _projet(serveur, http, slug: str, formule: str | None = "equipe", cout: float | None = None):
    pk, auth = inscrire(http, slug)
    if formule:
        entreprise(slug, formule)
    a = _enroler(http, auth)
    ws = await _ouvrir(serveur, a)
    assert json.loads(await ws.recv())["type"] == "ready"
    await ws.send(json.dumps(_inventaire(cout)))
    assert await _attendre(lambda: "boutique" in [p["nom"] for p in http.get("/v1/projets", headers=auth).json()])
    return pk, auth, a, ws


def _saisir(http, auth, montant: str, devise: str = "USD", libelle: str = "VPS", plateforme: str = "serveur") -> str:
    r = http.post(
        "/v1/projets/boutique/couts", json={"plateforme": plateforme, "libelle": libelle, "montant": montant, "devise": devise, "depuis": _mois()}, headers=auth
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _vue(http, auth) -> dict:
    r = http.get("/v1/budgets", headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _alertes(http, auth, regle: str = "budget", etat: str = "actives") -> list[dict]:
    return [a for a in http.get(f"/v1/alertes?etat={etat}", headers=auth).json()["alertes"] if a["regle"] == regle]


def _types(http, auth) -> list[dict]:
    return [e for e in http.get("/v1/journal?derniers=500", headers=auth).json() if e["type"].startswith("budget.")]


def _b(**k) -> Budget:
    return Budget(
        id="bud_essai",
        espace_id="esp",
        projet=k.get("projet"),
        plateforme=k.get("plateforme"),
        libelle="Essai",
        montant=Decimal(k.get("montant", "100.00")),
        devise=k.get("devise", "USD"),
        seuils=[50, 80, 100],
        panne_au_depassement=False,
        etats={},
    )


def _ligne(montant: str, source: str = "api", devise: str = "USD", releve_le: int | None = None, projet: str = "boutique", plateforme: str = "vercel") -> dict:
    return {
        "projet": projet,
        "plateforme": plateforme,
        "connecteur": "front" if source == "api" else None,
        "libelle": "front" if source == "api" else "VPS",
        "source": source,
        "devise": devise,
        "montant": Decimal(montant),
        "releve_le": releve_le,
    }


# ── Fonctions pures : projection exacte, devise respectée ─────────────────────
def test_projection_exacte_et_devise_respectee():
    debut, fin = budgets.bornes_mois("2026-11")
    assert (fin - debut) == 30 * J
    lignes = [
        _ligne("30.00", releve_le=debut + 10 * J),  # 30 USD relevés après 10 jours sur 30 : 90,00 en fin de mois
        _ligne("12.50", source="saisi", plateforme="serveur"),  # coût fixe : 12,50
        _ligne("40.00", source="saisi", devise="EUR", plateforme="serveur"),  # autre devise : jamais comptée, listée à part
        _ligne("7.20", devise="", plateforme="github"),  # GitHub : devise non fournie, jamais supposée
        _ligne("99.00", projet="autre"),  # hors du périmètre du budget de projet
    ]
    t = debut + 12 * J
    et = budgets.etat_budget(_b(projet="boutique"), lignes, "2026-11", t)
    assert et["consomme"] == "42.50" and et["pct"] == "42.5" and et["franchis"] == [] and et["reste"] == "57.50"
    p = et["projection"]
    assert p["disponible"] and p["montant"] == "102.50" and p["fixes"] == "12.50" and p["pct"] == "102.5" and p["depasse"] is True
    assert p["lignes"] == [
        {"projet": "boutique", "libelle": "front", "montant": "30.00", "releve_le": debut + 10 * J, "jours_ecoules": "10.00", "jours_mois": 30, "projete": "90.00"}
    ]
    assert "linéaire" in p["methode"]
    assert et["hors_devise"] == [{"devise": "", "montant": "7.20", "libelle": "devise non fournie"}, {"devise": "EUR", "montant": "40.00", "libelle": "EUR"}]
    # Budget d'espace en EUR : seul l'EUR compte (40 sur 50 : 80 % franchis), l'USD est listé à part.
    eur = budgets.etat_budget(_b(montant="50", devise="EUR"), lignes, "2026-11", t)
    assert eur["consomme"] == "40.00" and eur["franchis"] == [50, 80] and {h["devise"] for h in eur["hors_devise"]} == {"", "USD"}
    # Budget d'une plateforme : seulement Vercel.
    assert budgets.etat_budget(_b(plateforme="vercel"), lignes, "2026-11", t)["consomme"] == "129.00"
    # Arrondi au centime, au demi supérieur : 10 USD après 7 jours sur 30 → 42,857… → 42,86.
    assert budgets.projection([_ligne("10.00", releve_le=debut + 7 * J)], "2026-11", t)["montant"] == "42.86"
    # Moins d'un jour couvert par un relevé : pas de projection (rien d'inventé).
    tot = budgets.projection([_ligne("3.00", releve_le=debut + 3600)], "2026-11", debut + 7200)
    assert tot["disponible"] is False and "moins d'un jour" in tot["raison"]
    # Seulement des coûts fixes : la projection est leur montant, dès le premier jour.
    assert budgets.projection([_ligne("12.50", source="saisi")], "2026-11", debut + 60)["montant"] == "12.50"
    # Mois terminé : montant constaté.
    fini = budgets.projection([_ligne("30.00", releve_le=debut + 10 * J)], "2026-11", fin + 5)
    assert fini["mois_termine"] and fini["montant"] == "30.00"
    # Février 2028 (29 jours) : la durée du mois compte.
    d2, _ = budgets.bornes_mois("2028-02")
    assert budgets.projection([_ligne("29.00", releve_le=d2 + 10 * J)], "2028-02", d2 + 11 * J)["montant"] == "84.10"


def test_anomalie_pure():
    jours = {f"2026-10-{d:02d}": Decimal(10 + 2 * (d - 4)) for d in range(4, 11)}  # +2 par jour du 5 au 10
    jours["2026-10-11"] = Decimal("40")  # +18 le 11
    a = budgets.anomalie(jours, "2026-10-11", Decimal("3"), 7)
    assert a == {"jour": "2026-10-11", "hausse": "18.00", "moyenne": "2.00", "jours_base": 6, "facteur": "9.0"}
    assert budgets.anomalie(jours, "2026-10-11", Decimal("10"), 7) is None  # seuil réglable : ×10 non atteint
    # Moins de 3 jours de comparaison connus : rien.
    assert budgets.anomalie({k: v for k, v in jours.items() if k >= "2026-10-08"}, "2026-10-11", Decimal("3"), 7) is None
    # Un jour manquant n'est pas interpolé : la hausse du 11 sans relevé du 10 est inconnue.
    assert budgets.anomalie({k: v for k, v in jours.items() if k != "2026-10-10"}, "2026-10-11", Decimal("3"), 7) is None
    # Le 1er du mois, le cumul part de zéro (pas de différence avec le mois précédent).
    assert budgets.hausses_par_jour({"2026-11-01": Decimal("5"), "2026-10-31": Decimal("80")}) == {"2026-11-01": Decimal("5")}


# ── Formule ──────────────────────────────────────────────────────────────────
@pytest.mark.asyncio
async def test_formule_figee_et_taux_refuse(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "bud-formule", formule=None)
    v = _vue(http, auth)
    assert v["droit"] is False and v["budgets"] == [] and v["seuils_defaut"] == [50, 80, 100]
    corps = {"libelle": "Tout l'espace", "montant": "100", "devise": "USD"}
    r = http.post("/v1/budgets", json=corps, headers=auth)
    assert r.status_code == 402 and r.json()["detail"]["ressource"] == "budgets_couts"
    assert http.put("/v1/budgets/reglages", json={"anomalie_facteur": "4"}, headers=auth).status_code == 402
    assert http.get("/v1/budgets/rapport", headers=auth).status_code == 200  # Solo lit ses coûts et son rapport
    entreprise("bud-formule", "equipe")
    # Une seule devise, jamais de conversion : un taux est refusé, une devise mal écrite aussi.
    assert http.post("/v1/budgets", json={**corps, "taux": "655.957"}, headers=auth).status_code == 422
    r = http.post("/v1/budgets", json={**corps, "devise": "usd"}, headers=auth)
    assert r.status_code == 422 and r.json()["detail"]["champ"] == "devise"
    assert http.post("/v1/budgets", json={**corps, "montant": "0"}, headers=auth).status_code == 422
    assert http.post("/v1/budgets", json={**corps, "seuils": [80, 80]}, headers=auth).status_code == 422
    assert http.post("/v1/budgets", json={**corps, "projet": "inconnu"}, headers=auth).status_code == 422
    r = http.post("/v1/budgets", json={**corps, "seuils": [100, 50, 90]}, headers=auth)
    assert r.status_code == 201, r.text
    bid = r.json()["id"]
    assert r.json()["budgets"][0]["seuils"] == [50, 90, 100]
    assert http.post("/v1/budgets", json=corps, headers=auth).status_code == 409  # même périmètre
    # Retour à Solo : le budget est figé — il avertit toujours, il ne se modifie plus, il se retire.
    entreprise("bud-formule", "solo")
    _saisir(http, auth, "60")
    assert [x["titre"] for x in _alertes(http, auth)] == ["Budget « Tout l'espace » : 50 % atteints"]
    assert http.put(f"/v1/budgets/{bid}", json={**corps, "montant": "1000"}, headers=auth).status_code == 402
    r = http.delete(f"/v1/budgets/{bid}", headers=auth)
    assert r.status_code == 200 and r.json()["budgets"] == []
    assert _alertes(http, auth) == [] and _alertes(http, auth, etat="resolues")[0]["cause"] == "budget_retire"
    assert [e["type"] for e in _types(http, auth)] == ["budget.cree", "budget.seuil", "budget.retire"]
    await ws.close()


# ── Seuils et alertes : coûts saisis et lus par API ─────────────────────────────
@pytest.mark.asyncio
async def test_seuils_alertes_push_et_sms_au_depassement(serveur, http, nimba, expo):  # noqa: F811
    pk, auth, a, ws = await _projet(serveur, http, "bud-seuils", cout=2.0)
    _verifier_numero(http, auth, nimba)
    assert http.put("/v1/moi/alertes", json={"sms": True, "push": True}, headers=auth).status_code == 200
    _tel, auth_tel, _ = _lier(http, auth, pk)
    assert http.put("/v1/notifications/appareil", json={"jeton": "ExponentPushToken[budget-0001]", "plateforme": "android"}, headers=auth_tel).status_code == 200
    expo.recus.clear()

    def sms_envoyes():
        return [x for x in nimba.envois if x["genre"] == "message"]

    corps = {"libelle": "Boutique", "projet": "boutique", "montant": "100", "devise": "USD", "panne_au_depassement": True}
    r = http.post("/v1/budgets", json=corps, headers=auth)
    assert r.status_code == 201, r.text
    b = r.json()["budgets"][0]
    assert b["etat"]["consomme"] == "2.00" and b["etat"]["franchis"] == [] and _alertes(http, auth) == []
    # Un coût en euros ne compte pas dans un budget en dollars : listé à part.
    _saisir(http, auth, "500", "EUR", "Hébergement en euros")
    b = _vue(http, auth)["budgets"][0]
    assert b["etat"]["consomme"] == "2.00" and b["etat"]["hors_devise"] == [{"devise": "EUR", "montant": "500.00", "libelle": "EUR"}]
    assert _alertes(http, auth) == []
    # 50 % : coût saisi.
    _saisir(http, auth, "50")
    (al,) = _alertes(http, auth)
    assert al["titre"] == "Budget « Boutique » : 50 % atteints" and al["gravite"] == "alerte" and al["projet"] == "boutique"
    assert al["donnees"] == {"budget": b["id"], "mois": _mois(), "seuil": 50, "pct": "52.0", "consomme": "52.00", "montant": "100.00", "devise": "USD"}
    assert "Rien n'est bloqué" in al["detail"]
    assert len([x for x in expo.attendre(1) if x["data"]["genre"] == "alerte"]) == 1
    # 80 % : coût lu par API (l'agent relève 30 USD) ; l'alerte des 50 % se ferme, une seule nouvelle part.
    await ws.send(json.dumps(_inventaire(30.0)))
    assert await _attendre(lambda: _vue(http, auth)["budgets"][0]["etat"]["consomme"] == "80.00")
    (al80,) = _alertes(http, auth)
    assert al80["donnees"]["seuil"] == 80 and al80["gravite"] == "alerte"
    assert _alertes(http, auth, etat="resolues")[0]["cause"] == "seuil_suivant"
    assert len([x for x in expo.attendre(2) if x["data"]["genre"] == "alerte"]) == 2
    await asyncio.sleep(0.5)
    assert sms_envoyes() == []  # aucun SMS avant le dépassement
    # 100 % : gravité « panne » choisie pour ce budget → SMS au texte fixe (sans montant ni nom), push.
    _saisir(http, auth, "25", libelle="Sauvegardes")
    (al100,) = _alertes(http, auth)
    assert al100["titre"] == "Budget « Boutique » dépassé" and al100["gravite"] == "panne" and al100["donnees"]["pct"] == "105.0"
    assert await _attendre(lambda: len(sms_envoyes()) == 1)
    assert sms_envoyes()[0]["message"] == sms.TEXTES["budget"] and sms.gsm7(sms.TEXTES["budget"])
    assert len([x for x in expo.attendre(3) if x["data"]["genre"] == "alerte"]) == 3
    # Un seuil n'est signalé qu'une fois dans le mois : un nouveau relevé ne rouvre rien.
    await ws.send(json.dumps(_inventaire(31.0)))
    assert await _attendre(lambda: _vue(http, auth)["budgets"][0]["etat"]["consomme"] == "106.00")
    assert len(_alertes(http, auth)) == 1 and len(sms_envoyes()) == 1
    seuils = [e["data"]["seuil"] for e in _types(http, auth) if e["type"] == "budget.seuil"]
    assert sorted(seuils) == [50, 80, 100]
    # Relever le budget rejuge le mois : l'alerte se ferme, et 80 % de 130 n'est pas encore atteint.
    r = http.put(f"/v1/budgets/{b['id']}", json={**corps, "montant": "200"}, headers=auth)
    assert r.status_code == 200 and r.json()["budgets"][0]["etat"]["franchis"] == [50]
    assert [x["donnees"]["seuil"] for x in _alertes(http, auth)] == [50]
    assert any(x["cause"] == "budget_modifie" for x in _alertes(http, auth, etat="resolues"))
    await ws.close()


# ── Avertissement : jamais de blocage, geste de secours jamais concerné ───────
@pytest.mark.asyncio
async def test_depassement_avertit_sans_jamais_bloquer(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "bud-secours")
    assert http.post("/v1/budgets", json={"libelle": "Boutique", "projet": "boutique", "montant": "10", "devise": "USD"}, headers=auth).status_code == 201
    _saisir(http, auth, "15")
    assert _vue(http, auth)["budgets"][0]["etat"]["franchis"] == [50, 80, 100]
    # Vue d'ensemble : jauge du budget du projet.
    (pv,) = http.get("/v1/vue-ensemble", headers=auth).json()["projets"]
    assert pv["budget"]["pct"] == "150.0" and pv["budget"]["franchis"] == [50, 80, 100] and pv["budget"]["devise"] == "USD"

    def preparer(action, env, params):
        r = http.post("/v1/ordres/preparation", json={"projet": "boutique", "env": env, "action": action, "params": params}, headers=auth)
        assert r.status_code == 201, r.text
        return r.json()

    # Geste de secours : ni avertissement, ni retard ; signé, il part tout de suite ; ses octets ignorent le budget.
    o = preparer("core.rollback", "production", {"service": "web"})
    assert o["budget"] is None
    assert _signer(http, auth, pk, o)["statut"] == "sent"
    m = await _ordre_recu(ws)
    assert json.loads(de64(m["envelope"]["order"]))["action"] == "core.rollback" and "budget" not in de64(m["envelope"]["order"]).decode()
    # Action qui coûte : avertie, jamais bloquée ; les octets signés n'en portent rien.
    o = preparer("core.preview.deploy", "preproduction", {"service": "web", "branch": "feature/panier", "commit": SHA})
    assert o["budget"]["libelle"] == "Boutique" and "rien n'est bloqué" in o["budget"]["message"]
    assert http.get(f"/v1/ordres/{o['id']}", headers=auth).json()["budget"]["budget"] == o["budget"]["budget"]
    assert _signer(http, auth, pk, o)["statut"] == "sent"
    m = await _ordre_recu(ws)
    assert "budget" not in de64(m["envelope"]["order"]).decode()
    # Suggestions d'économie : préparées comme brouillons, JAMAIS transmises sans signature.
    sug = _vue(http, auth)["budgets"][0]["suggestions"]
    assert [(x["genre"], x["action"], x["env"], x["params"]) for x in sug] == [
        ("previsualisation", "core.preview.remove", "preproduction", {"service": "web", "branch": "feature/panier"}),
        ("pause", "core.project.pause", "production", {}),
    ]
    brouillons = [preparer(x["action"], x["env"], x["params"]) for x in sug]
    assert all(x["statut"] == "draft" for x in brouillons)
    recus = []
    with pytest.raises(asyncio.TimeoutError):
        while True:
            recus.append(json.loads(await asyncio.wait_for(ws.recv(), 1.5)))
    assert not [x for x in recus if x.get("type") == "order"]
    assert all(http.get(f"/v1/ordres/{x['id']}", headers=auth).json()["statut"] == "draft" for x in brouillons)
    await ws.close()


# ── Anomalies (horloge injectée) ───────────────────────────────────────────────
@pytest.mark.asyncio
async def test_anomalie_d_un_jour_a_l_autre(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "bud-anomalie")
    eid = sql("SELECT id FROM espaces WHERE slug = 'bud-anomalie'")[0]["id"]
    for d in range(4, 12):
        cumul = 10 + 2 * (d - 4) if d < 11 else 40
        for cn, montant in (("front", cumul), ("depot", 10 + 2 * (d - 4) + (3 if d == 11 else 0))):
            sql(
                "INSERT INTO couts_jours (espace_id, projet, connecteur, fournisseur, devise, mois, jour, montant, releve_le) "
                "VALUES ($1, 'boutique', $2, 'vercel', 'USD', '2026-10', $3, $4, 0)",
                eid,
                cn,
                f"2026-10-{d:02d}",
                Decimal(montant),
            )
    t = calendar.timegm((2026, 10, 12, 6, 0, 0))
    faits = _cli("espace.py", "budgets", "--a", str(t), "--espace", "bud-anomalie")["faits"]
    assert [f["anomalie"]["connecteur"] for f in faits] == ["front"]  # « depot » : +5 contre +2 (×2,5 < ×3)
    (al,) = _alertes(http, auth, "anomalie_cout")
    assert al["titre"] == "Coût en forte hausse · boutique · front" and al["gravite"] == "alerte"
    assert "Le 2026-10-11 : +18.00 USD en un jour, contre 2.00 USD par jour en moyenne sur les 6 jours précédents (×9.0, seuil ×3)" in al["detail"]
    assert _vue(http, auth)["anomalies"][0]["id"] == al["id"]
    # Une seule fois, même résolue à la main.
    assert http.post(f"/v1/alertes/{al['id']}/resolution", headers=auth).status_code == 200
    assert _cli("espace.py", "budgets", "--a", str(t), "--espace", "bud-anomalie")["faits"] == []
    # Seuil réglable (gestionnaire) : ×2 signale aussi « depot » ; bornes vérifiées.
    assert http.put("/v1/budgets/reglages", json={"anomalie_facteur": "0,5"}, headers=auth).status_code == 422
    assert http.put("/v1/budgets/reglages", json={"anomalie_jours": 40}, headers=auth).status_code == 422
    r = http.put("/v1/budgets/reglages", json={"anomalie_facteur": "2", "anomalie_jours": 5}, headers=auth)
    assert r.status_code == 200 and r.json()["reglages"] == {"anomalie_facteur": "2", "anomalie_jours": 5}
    faits = _cli("espace.py", "budgets", "--a", str(t), "--espace", "bud-anomalie")["faits"]
    assert [f["anomalie"]["connecteur"] for f in faits] == ["depot"]
    # Le rapport d'octobre reprend l'anomalie.
    rp = http.get("/v1/budgets/rapport?mois=2026-10", headers=auth).json()
    assert {x["connecteur"] for x in rp["anomalies"]} == {"front", "depot"}
    await ws.close()


# ── Changement de mois (horloge injectée) ─────────────────────────────────────
@pytest.mark.asyncio
async def test_changement_de_mois_ferme_les_alertes(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "bud-mois")
    assert http.post("/v1/budgets", json={"libelle": "Espace", "montant": "10", "devise": "USD"}, headers=auth).status_code == 201
    _saisir(http, auth, "9")
    assert [x["donnees"]["seuil"] for x in _alertes(http, auth)] == [80]
    _, fin = budgets.bornes_mois(_mois())
    _cli("espace.py", "budgets", "--a", str(fin + 3600), "--espace", "bud-mois")
    # Le mois suivant : le coût fixe compte de nouveau (9 sur 10), l'alerte du mois passé est fermée, une nouvelle s'ouvre.
    actives = _alertes(http, auth)
    assert [x["donnees"]["mois"] for x in actives] == [budgets.mois_de(fin + 3600)]
    assert any(x["cause"] == "mois_termine" for x in _alertes(http, auth, etat="resolues"))
    await ws.close()


# ── Rapport mensuel ───────────────────────────────────────────────────────────
@pytest.mark.asyncio
async def test_rapport_mensuel_json_et_csv(serveur, http):
    pk, auth, a, ws = await _projet(serveur, http, "bud-rapport", cout=12.4)
    assert http.post("/v1/budgets", json={"libelle": "Vercel", "plateforme": "vercel", "montant": "20", "devise": "USD"}, headers=auth).status_code == 201
    _saisir(http, auth, "4,51", "EUR", "VPS Hetzner")
    rp = http.get("/v1/budgets/rapport", headers=auth)
    assert rp.status_code == 200
    rp = rp.json()
    assert rp["format"] == "kantama/couts-mois/v1" and rp["mois"] == _mois() and rp["espace"]["slug"] == "bud-rapport" and rp["mois_termine"] is False
    assert rp["totaux"] == {"EUR": "4.51", "USD": "12.40"}
    assert sorted((x["source"], x["devise"], x["montant"]) for x in rp["lignes"]) == [("api", "USD", "12.40"), ("saisi", "EUR", "4.51")]
    (b,) = rp["budgets"]
    assert b["consomme"] == "12.40" and b["pct"] == "62.0" and b["franchis"] == [50] and b["hors_devise"] == []
    assert "méthode" not in rp and "linéaire" in rp["methode"]
    c = http.get("/v1/budgets/rapport.csv", headers=auth)
    assert c.status_code == 200 and c.headers["content-type"].startswith("text/csv") and f"kantama-couts-bud-rapport-{_mois()}.csv" in c.headers["content-disposition"]
    lignes = c.content.decode("utf-8-sig").splitlines()
    assert lignes[0] == "type;mois;projet;plateforme;poste;source;devise;montant;budget;pourcentage;projection;seuils_franchis"
    assert f"budget;{_mois()};(tous);vercel;Vercel;;USD;12.40;20.00;62.0;" in "\n".join(lignes)
    assert any(x.startswith(f"total;{_mois()};;;;;EUR;4.51") for x in lignes)
    assert http.get("/v1/budgets/rapport?mois=2999-01", headers=auth).status_code == 422
    # Page imprimable : les mêmes chiffres, sans script.
    h = http.get("/v1/budgets/rapport?format=html", headers=auth)
    assert h.status_code == 200 and h.headers["content-type"].startswith("text/html") and "default-src 'none'" in h.headers["content-security-policy"]
    assert "Rapport mensuel des coûts" in h.text and "12.40 / 20.00 USD" in h.text and "<script" not in h.text
    # Historique mensuel dans la vue : 6 mois, le mois courant avec son budget.
    h = _vue(http, auth)["budgets"][0]["historique"]
    assert len(h) == 6 and h[-1] == {"mois": _mois(), "consomme": "12.40", "montant": "20.00", "pct": "62.0", "franchis": [50]} and h[0]["montant"] is None
    # Un autre espace ne voit rien.
    _, autre = inscrire(http, "bud-rapport-autre")
    assert http.get("/v1/budgets/rapport", headers=autre).json()["lignes"] == []
    assert http.delete(f"/v1/budgets/{b['id']}", headers=autre).status_code == 404
    await ws.close()
