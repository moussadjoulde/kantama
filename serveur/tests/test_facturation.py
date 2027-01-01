"""Facturation (lot C, docs/protocole-central-agent.md §41) contre de FAUX prestataires locaux
(outils/faux_prestataires.py) : jamais de vrai compte, de vraie clé ni d'appel aux vrais services.

Carte réussie et refusée, webhook mal signé refusé, revérification auprès du prestataire (un webhook « payé »
ne suffit pas), Djomy (succès, échec, piège SUCCESS / CAPTURED, montant net de frais), idempotence des
webhooks, prorata, échéance et prélèvement, impayé → grâce → retour à Solo sans perte et sans ordre bloqué,
règlement pendant la grâce, retour à Solo demandé, virement constaté par l'administration, facture
imprimable (émetteur non configuré), et aucun secret dans la base, le journal ni les traces."""

import asyncio
import importlib.util
import json
import logging
import os
import pathlib
import secrets
import subprocess
import sys
import time

import asyncpg
import pytest
from conftest import BASE_TEST, inscrire
from test_equipe import _agent, _membre, _preparer, _signer
from test_mobile import expo  # noqa: F401  (fixture : serveur Expo factice)

from kantama_central import facturation
from kantama_central.config import reglages
from outils import AgentFactice

ICI = pathlib.Path(__file__).resolve().parent.parent
# serveur/outils/faux_prestataires.py (« outils » désigne ici tests/outils.py : chargé par son chemin).
_spec = importlib.util.spec_from_file_location("faux_prestataires", ICI / "outils" / "faux_prestataires.py")
_faux = importlib.util.module_from_spec(_spec)
sys.modules["faux_prestataires"] = _faux
_spec.loader.exec_module(_faux)
FauxPrestataires = _faux.FauxPrestataires
JOUR = 86400
CLE = "sk_test_FAUX_" + secrets.token_hex(12)
WHSEC = "whsec_FAUX_" + secrets.token_hex(12)
DJOMY_ID = "djomy-essai-" + secrets.token_hex(4)
DJOMY_SECRET = "djomy_FAUX_" + secrets.token_hex(12)
SECRETS = (CLE, WHSEC, DJOMY_SECRET)
PRIX_GNF_MOIS, PRIX_GNF_AN = 250_000, 2_500_000


async def _sql(requete: str, *args):
    c = await asyncpg.connect(f"postgresql://kantama:kantama@127.0.0.1:5510/{BASE_TEST}")
    try:
        return await c.fetch(requete, *args)
    finally:
        await c.close()


def _reglages(faux: FauxPrestataires | None) -> dict:
    return {
        "stripe_cle_secrete": CLE if faux else "",
        "stripe_secret_webhook": WHSEC if faux else "",
        "stripe_url": faux.url_stripe if faux else "https://api.stripe.com",
        "djomy_client_id": DJOMY_ID if faux else "",
        "djomy_client_secret": DJOMY_SECRET if faux else "",
        "djomy_url": faux.url_djomy if faux else "https://api.djomy.africa",
        "prix_gnf_membre_mois": PRIX_GNF_MOIS if faux else 0,
        "prix_gnf_membre_an": PRIX_GNF_AN if faux else 0,
    }


def _appliquer(valeurs: dict) -> None:
    for k, v in valeurs.items():
        setattr(reglages(), k, v)


@pytest.fixture(scope="module")
def faux(serveur):
    f = FauxPrestataires(CLE, WHSEC, DJOMY_ID, DJOMY_SECRET, f"http://{serveur}/v1/facturation/webhooks/stripe", f"http://{serveur}/v1/facturation/webhooks/djomy")
    avant = {k: getattr(reglages(), k) for k in _reglages(f)}
    _appliquer(_reglages(f))
    yield f
    _appliquer(avant)
    f.arreter()


@pytest.fixture(autouse=True)
def _remise(request):
    if "faux" in request.fixturenames:
        f = request.getfixturevalue("faux")
        f.prelevement, f.webhooks_actifs = "ok", True
        _appliquer(_reglages(f))
    yield


def _env(faux: FauxPrestataires | None, push: str = "http://127.0.0.1:9/push-desactive-dans-les-essais") -> dict:
    e = {**os.environ, "PYTHONIOENCODING": "utf-8", "KANTAMA_PUSH_URL": push}
    for k, v in _reglages(faux).items():
        e[f"KANTAMA_{k.upper()}"] = str(v)
    return e


def _cli(*args: str, faux=None, push: str | None = None) -> dict:
    """Commande d'administration de la facturation, lancée comme l'exploitant (processus à part, même base)."""
    env = _env(faux, push) if push else _env(faux)
    r = subprocess.run([sys.executable, str(ICI / "outils" / "facturation.py"), *args], capture_output=True, env=env, timeout=120)
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")
    return json.loads(r.stdout.decode("utf-8"))


def _vue(http, auth) -> dict:
    r = http.get("/v1/facturation", headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _formule(http, auth) -> dict:
    return http.get("/v1/formule", headers=auth).json()


def _journal(http, auth) -> list[dict]:
    return http.get("/v1/journal?derniers=500", headers=auth).json()


def _ouvrir(http, auth, cycle="mois", moyen="carte") -> dict:
    r = http.post("/v1/facturation/passage", json={"cycle": cycle, "moyen": moyen}, headers=auth)
    assert r.status_code == 201, r.text
    return r.json()


def _verifier(http, auth, pid: str) -> dict:
    r = http.post(f"/v1/facturation/paiements/{pid}/verification", headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _attendre(cond, delai=10.0):
    fin = time.time() + delai
    while time.time() < fin:
        if cond():
            return True
        time.sleep(0.1)
    return False


def _payer_carte(http, auth, faux, cycle="mois", issue="ok") -> dict:
    o = _ouvrir(http, auth, cycle, "carte")
    assert o["url"].startswith(faux.url_stripe + "/payer/stripe/")
    faux.stripe_payer(o["url"].rsplit("/", 1)[-1], issue)
    return {**o, "verif": _verifier(http, auth, o["paiement"]["id"])}


# ── Prix, périodes, prorata : arithmétique ───────────────────────────────────
def test_prix_alignes_sur_le_site():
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
    equipe = next(f for f in tarifs.FORMULES if f[0] == "equipe")
    assert (equipe[3] * 100, equipe[4] * 100) == (facturation.prix("EUR", "mois"), facturation.prix("EUR", "an"))


def test_periodes_et_prorata():
    t = 1798675200  # 31 décembre 2026, 00:00 UTC
    assert facturation.date_fr(facturation.ajouter_cycle(t, "mois")) == "31 janvier 2027"
    jan31 = facturation.ajouter_cycle(t, "mois")
    assert facturation.date_fr(facturation.ajouter_cycle(jan31, "mois")) == "28 février 2027"  # ramené au dernier jour
    assert facturation.date_fr(facturation.ajouter_cycle(t, "an")) == "31 décembre 2027"
    assert facturation.prorata(1900, 15 * JOUR, 30 * JOUR) == 950
    assert facturation.prorata(1900, 10 * JOUR, 31 * JOUR) == 613  # 612,9… arrondi au centime
    assert facturation.prorata(1900, 0, 30 * JOUR) == 0 and facturation.prorata(1900, 40 * JOUR, 30 * JOUR) == 1900
    assert facturation.montant_fr(19000, "EUR") == "190,00 €" and facturation.montant_fr(2_500_000, "GNF") == "2 500 000 GNF"


# ── Disponibilité : sans clé, la carte est indisponible et la console le dit ──
def test_sans_cle_ni_prix_rien_n_est_propose(http):
    _, auth = inscrire(http, "fact-sans-cle")
    _appliquer(_reglages(None))
    v = _vue(http, auth)
    assert v["moyens"]["carte"]["disponible"] is False and "pas configuré" in v["moyens"]["carte"]["raison"]
    assert v["moyens"]["mobile_money"]["disponible"] is False
    r = http.post("/v1/facturation/passage", json={"cycle": "mois", "moyen": "carte"}, headers=auth)
    assert r.status_code == 409 and "carte" in r.json()["detail"]
    # Webhook d'un prestataire non configuré : inconnu.
    assert http.post("/v1/facturation/webhooks/stripe", content=b"{}").status_code == 404
    assert _formule(http, auth)["formule"] == "solo"


def test_djomy_configure_sans_prix_gnf(http, faux):
    _, auth = inscrire(http, "fact-sans-prix")
    reglages().prix_gnf_membre_mois = reglages().prix_gnf_membre_an = 0
    v = _vue(http, auth)
    assert v["moyens"]["mobile_money"]["disponible"] is False and "francs guinéens" in v["moyens"]["mobile_money"]["raison"]
    assert http.post("/v1/facturation/passage", json={"cycle": "an", "moyen": "mobile_money"}, headers=auth).status_code == 409
    reglages().prix_gnf_membre_mois = PRIX_GNF_MOIS  # mensuel seulement : l'annuel reste indisponible
    v = _vue(http, auth)
    assert v["moyens"]["mobile_money"]["cycles"] == {"mois": True, "an": False} and v["prix"]["GNF"] == {"mois": PRIX_GNF_MOIS, "an": None}


# ── Carte ──────────────────────────────────────────────────────────────────
def test_passage_par_carte_reussi(http, faux):
    _, auth = inscrire(http, "fact-carte")
    avant = time.time()
    p = _payer_carte(http, auth, faux)
    assert p["verif"]["etat"] == "valide" and p["paiement"]["montant"] == 1900 and p["paiement"]["devise"] == "EUR"
    f = _formule(http, auth)
    assert f["formule"] == "equipe" and f["origine"] == "paiement"
    debut = int(avant)
    assert facturation.ajouter_cycle(debut, "mois") - 5 <= f["periode_payee_jusqua"] <= facturation.ajouter_cycle(debut + 10, "mois")
    v = _vue(http, auth)
    assert v["abonnement"]["etat"] == "actif" and v["abonnement"]["cycle"] == "mois" and v["abonnement"]["carte_enregistree"] is True
    assert v["passage_possible"] is False
    (fac,) = v["factures"]
    assert fac["etat"] == "payee" and fac["numero"].startswith("F20") and fac["total"] == 1900
    assert fac["lignes"][0]["quantite"] == 1 and "1 membre actif" in fac["lignes"][0]["libelle"]
    # Le webhook (signé) arrive aussi : un seul paiement validé, une seule fois.
    assert _attendre(lambda: any(w["type"] == "checkout.session.completed" and w["statut"] == 200 for w in faux.webhooks_envoyes))
    valides = [e for e in _journal(http, auth) if e["type"] == "facturation.paiement_valide"]
    assert len(valides) == 1 and valides[0]["data"]["facture"] == fac["numero"]
    assert any(e["type"] == "formule.changee" and e["data"]["origine"] == "paiement" for e in _journal(http, auth))
    # Facture imprimable : numéro, lignes réelles, émetteur non configuré dit en clair.
    d = http.get(f"/v1/facturation/factures/{fac['id']}/document", headers=auth)
    assert d.status_code == 200 and d.headers["content-type"].startswith("text/html")
    assert fac["numero"] in d.text and "Émetteur non configuré" in d.text and "19,00" in d.text and "Payée le" in d.text
    # Une autre personne ne lit pas cette facture.
    _, autre = inscrire(http, "fact-carte-autre")
    assert http.get(f"/v1/facturation/factures/{fac['id']}/document", headers=autre).status_code == 404
    # Déjà en Équipe payée : pas de second passage.
    assert http.post("/v1/facturation/passage", json={"cycle": "an", "moyen": "carte"}, headers=auth).status_code == 409


def test_facture_avec_emetteur_configure(http, faux):
    _, auth = inscrire(http, "fact-emetteur")
    r = reglages()
    r.facture_emetteur_nom, r.facture_emetteur_adresse, r.facture_emetteur_numero_fiscal = "Société d'essai", "1 rue de l'Essai\nConakry", "NIF-ESSAI-0001"
    try:
        p = _payer_carte(http, auth, faux, cycle="an")
    finally:
        r.facture_emetteur_nom = r.facture_emetteur_adresse = r.facture_emetteur_numero_fiscal = ""
    fac = _vue(http, auth)["factures"][0]
    assert p["paiement"]["montant"] == 19000 and fac["cycle"] == "an"
    d = http.get(f"/v1/facturation/factures/{fac['id']}/document", headers=auth).text
    # Les mentions sont figées à l'émission : remises à vide ensuite, la facture les garde.
    assert "Société d&#x27;essai" in d and "NIF-ESSAI-0001" in d and "non configuré" not in d


def test_carte_refusee(http, faux):
    _, auth = inscrire(http, "fact-refus")
    p = _payer_carte(http, auth, faux, issue="refus")
    assert p["verif"]["etat"] == "echoue" and "declined" in p["verif"]["detail"]
    assert _formule(http, auth)["formule"] == "solo"
    v = _vue(http, auth)
    assert v["factures"] == [] and v["abonnement"] is None and v["paiements"][0]["etat"] == "echoue"
    assert any(e["type"] == "facturation.paiement_echoue" for e in _journal(http, auth))
    # Nouvelle tentative : la précédente est abandonnée, la nouvelle aboutit.
    assert _payer_carte(http, auth, faux)["verif"]["etat"] == "valide"
    assert _formule(http, auth)["formule"] == "equipe"


def test_abandon_ne_change_rien(http, faux):
    _, auth = inscrire(http, "fact-abandon")
    o = _ouvrir(http, auth)
    assert _verifier(http, auth, o["paiement"]["id"])["etat"] == "en_attente"
    assert _formule(http, auth)["formule"] == "solo" and _vue(http, auth)["factures"] == []


# ── Webhooks : signature, revérification, idempotence ───────────────────────
def test_webhook_mal_signe_refuse(http, faux):
    _, auth = inscrire(http, "fact-signature")
    o = _ouvrir(http, auth)
    sid = o["url"].rsplit("/", 1)[-1]
    s = faux.sessions[sid]
    objet = {**s, "status": "complete", "payment_status": "paid"}
    corps = faux.evenement_stripe("checkout.session.completed", objet)
    url = "/v1/facturation/webhooks/stripe"
    assert http.post(url, content=corps).status_code == 400  # sans signature
    assert http.post(url, content=corps, headers={"Stripe-Signature": faux.signer_stripe(corps, secret="whsec_autre")}).status_code == 400
    assert http.post(url, content=corps, headers={"Stripe-Signature": faux.signer_stripe(corps, t=int(time.time()) - 3600)}).status_code == 400  # rejeu ancien
    assert http.post(url, content=corps + b" ", headers={"Stripe-Signature": faux.signer_stripe(corps)}).status_code == 400  # corps modifié
    tx = {"transactionId": "x", "status": "SUCCESS", "currency": "GNF", "merchantPaymentReference": o["paiement"]["id"], "amount": 1}
    cd = faux.evenement_djomy("payment.success", tx)
    assert http.post("/v1/facturation/webhooks/djomy", content=cd).status_code == 400
    assert http.post("/v1/facturation/webhooks/djomy", content=cd, headers={"X-Webhook-Signature": faux.signer_djomy(cd, secret="autre")}).status_code == 400
    assert _formule(http, auth)["formule"] == "solo"


def test_webhook_bien_signe_mais_revérifié(http, faux):
    """Un webhook correctement signé qui dit « payé » ne suffit pas : le prestataire, relu, dit « non payé »."""
    _, auth = inscrire(http, "fact-reverif")
    o = _ouvrir(http, auth)
    s = faux.sessions[o["url"].rsplit("/", 1)[-1]]
    corps = faux.evenement_stripe("checkout.session.completed", {**s, "status": "complete", "payment_status": "paid"})
    r = http.post("/v1/facturation/webhooks/stripe", content=corps, headers={"Stripe-Signature": faux.signer_stripe(corps)})
    assert r.status_code == 200 and r.json() == {"recu": True}
    assert _formule(http, auth)["formule"] == "solo"
    assert _vue(http, auth)["paiements"][0]["etat"] == "en_attente" and _vue(http, auth)["factures"] == []


def test_webhook_idempotent(http, faux):
    _, auth = inscrire(http, "fact-idem")
    faux.webhooks_actifs = False  # on rejoue nous-mêmes le même événement
    o = _ouvrir(http, auth)
    sid = o["url"].rsplit("/", 1)[-1]
    faux.stripe_payer(sid, "ok")
    s = faux.sessions[sid]
    corps = faux.evenement_stripe("checkout.session.completed", {k: v for k, v in s.items() if k not in ("pi_metadata", "name")})
    sig = {"Stripe-Signature": faux.signer_stripe(corps)}
    premiere = http.post("/v1/facturation/webhooks/stripe", content=corps, headers=sig)
    seconde = http.post("/v1/facturation/webhooks/stripe", content=corps, headers=sig)
    assert premiere.json() == {"recu": True} and seconde.json() == {"recu": True, "deja_traite": True}
    assert _formule(http, auth)["formule"] == "equipe"
    # Le retour du navigateur, après coup, ne refait rien non plus.
    assert _verifier(http, auth, o["paiement"]["id"])["etat"] == "valide"
    j = _journal(http, auth)
    assert sum(e["type"] == "facturation.paiement_valide" for e in j) == 1
    assert sum(e["type"] == "formule.changee" for e in j) == 1


# ── Djomy (mobile money, GNF) ──────────────────────────────────────────────
def _payer_djomy(http, auth, faux, statut="SUCCESS", cycle="mois") -> dict:
    o = _ouvrir(http, auth, cycle, "mobile_money")
    assert o["url"].startswith(faux.url_djomy + "/payer/djomy/")
    tx = o["url"].rsplit("/", 1)[-1]
    faux.djomy_payer(tx, statut)
    return {**o, "tx": tx, "verif": _verifier(http, auth, o["paiement"]["id"])}


def test_djomy_succes(http, faux):
    _, auth = inscrire(http, "fact-djomy")
    p = _payer_djomy(http, auth, faux, cycle="an")
    assert p["paiement"]["devise"] == "GNF" and p["paiement"]["montant"] == PRIX_GNF_AN
    assert p["verif"]["etat"] == "valide" and p["verif"]["statut_prestataire"] == "SUCCESS"
    f = _formule(http, auth)
    assert f["formule"] == "equipe" and f["origine"] == "paiement"
    v = _vue(http, auth)
    assert v["abonnement"]["devise"] == "GNF" and v["abonnement"]["moyen"] == "mobile_money" and v["factures"][0]["total"] == PRIX_GNF_AN
    # Montant net de frais (receivedAmount) gardé à part : la facture reste au montant payé.
    recu = asyncio.run(_sql("SELECT recu, montant FROM paiements WHERE id = $1", p["paiement"]["id"]))[0]
    assert recu["recu"] == PRIX_GNF_AN - PRIX_GNF_AN * 2 // 100 and recu["montant"] == PRIX_GNF_AN
    d = http.get(f"/v1/facturation/factures/{v['factures'][0]['id']}/document", headers=auth).text
    assert "2 500 000 GNF" in d and "francs guinéens" in d


def test_djomy_echec(http, faux):
    _, auth = inscrire(http, "fact-djomy-echec")
    p = _payer_djomy(http, auth, faux, "FAILED")
    assert p["verif"]["etat"] == "echoue"
    assert _formule(http, auth)["formule"] == "solo"


def test_djomy_captured_n_est_pas_un_succes(http, faux):
    """Le webhook annonce « payment.success », la transaction relue dit CAPTURED : rien n'est validé."""
    _, auth = inscrire(http, "fact-djomy-captured")
    p = _payer_djomy(http, auth, faux, "CAPTURED")
    assert p["verif"]["etat"] == "en_attente" and p["verif"]["statut_prestataire"] == "CAPTURED"
    assert _attendre(lambda: any(w["prestataire"] == "djomy" and w["statut"] == 200 for w in faux.webhooks_envoyes))
    assert _formule(http, auth)["formule"] == "solo" and _vue(http, auth)["factures"] == []
    # Plus tard, SUCCESS : validé à la revérification suivante.
    faux.transactions[p["tx"]]["status"] = "SUCCESS"
    assert _verifier(http, auth, p["paiement"]["id"])["etat"] == "valide"
    assert _formule(http, auth)["formule"] == "equipe"


# ── Prorata et échéance (horloge injectée, prélèvement de la carte gardée) ───
@pytest.mark.asyncio
async def test_prorata_echeance_et_retrait(serveur, http, faux):
    pk, auth = inscrire(http, "fact-prorata")
    _payer_carte(http, auth, faux)
    ab = _vue(http, auth)["abonnement"]
    t0, fin = ab["periode_debut"], ab["periode_fin"]
    # Awa rejoint l'équipe 10 jours après le début de la période (date d'approbation posée par l'essai).
    _, _, awa, _ = _membre(http, auth, {}, "Awa", "awa@exemple.com", pk, auth)
    await _sql("UPDATE utilisateurs SET approuve_le = $1 WHERE id = $2", t0 + 10 * JOUR, awa)
    v = _vue(http, auth)
    attendu = facturation.prorata(1900, fin - (t0 + 10 * JOUR), fin - t0)
    assert v["prochaine_echeance"]["total"] == 2 * 1900 + attendu and v["membres_actifs"] == 2
    # Veille de l'échéance : rien.
    assert not [x for x in _cli("echeances", "--a", str(fin - 1), faux=faux)["faits"] if x.get("espace") == "fact-prorata"]
    # Échéance : facture des 2 membres actifs + prorata d'Awa, prélevée sur la carte gardée chez « Stripe ».
    faits = _cli("echeances", "--a", str(fin), faux=faux)["faits"]
    emise = next(x for x in faits if x.get("espace") == "fact-prorata" and x["evenement"] == "facture_emise")
    assert emise["total"] == 2 * 1900 + attendu
    v = _vue(http, auth)
    fac = next(f for f in v["factures"] if f["numero"] == emise["facture"])
    assert fac["etat"] == "payee" and fac["genre"] == "echeance"
    base, pro = fac["lignes"]
    assert base["quantite"] == 2 and base["montant"] == 3800 and "2 membres actifs" in base["libelle"]
    assert pro["genre"] == "prorata" and pro["montant"] == attendu and "Awa" in pro["libelle"] and pro["jours"] == facturation.jours(fin - t0 - 10 * JOUR)
    fin2 = facturation.ajouter_cycle(fin, "mois")
    assert v["abonnement"]["periode_debut"] == fin and v["abonnement"]["periode_fin"] == fin2 and v["abonnement"]["etat"] == "actif"
    assert _formule(http, auth)["periode_payee_jusqua"] == fin2
    # Awa est retirée pendant la période : pas de remboursement, elle ne compte plus à l'échéance suivante.
    await _sql("UPDATE utilisateurs SET retire_le = $1, etat = 'retire' WHERE id = $2", fin + 3 * JOUR, awa)
    faits = _cli("echeances", "--a", str(fin2), faux=faux)["faits"]
    emise2 = next(x for x in faits if x.get("espace") == "fact-prorata" and x["evenement"] == "facture_emise")
    fac2 = next(f for f in _vue(http, auth)["factures"] if f["numero"] == emise2["facture"])
    assert [x["genre"] for x in fac2["lignes"]] == ["base"] and fac2["lignes"][0]["quantite"] == 1 and fac2["total"] == 1900
    assert all(x["montant"] >= 0 for f in _vue(http, auth)["factures"] for x in f["lignes"])
    # Numéros continus par année civile (F2026-…, puis F2027-00001…) : toujours croissants.
    n1, n2 = (tuple(int(x) for x in e["facture"][1:].split("-")) for e in (emise, emise2))
    assert n2 > n1


def test_membre_ajoute_au_prorata_puis_annuel(http, faux):
    """Rythme annuel : le prorata se compte sur l'année (jours restants sur 365 ou 366)."""
    _, auth = inscrire(http, "fact-annuel")
    _payer_carte(http, auth, faux, cycle="an")
    ab = _vue(http, auth)["abonnement"]
    assert ab["cycle"] == "an" and facturation.ajouter_cycle(ab["periode_debut"], "an") == ab["periode_fin"]
    assert _vue(http, auth)["prochaine_echeance"]["total"] == 19000


# ── Impayé : grâce, avis, notification, retour programmé, rien de perdu ni bloqué ─
@pytest.mark.asyncio
async def test_impaye_grace_puis_retour_a_solo_sans_perte(serveur, http, faux, expo):  # noqa: F811
    pk, auth = inscrire(http, "fact-impaye")
    assert http.put("/v1/notifications/appareil", json={"jeton": "ExponentPushToken[essai-facture-0001]", "plateforme": "android"}, headers=auth).status_code == 200
    _payer_carte(http, auth, faux)
    # En Équipe : un agent (projet « boutique ») et deux agents de plus (au-delà de Solo).
    a, ws = await _agent(serveur, http, auth)
    for _ in range(2):
        b = AgentFactice()
        code = http.post("/v1/agents/codes", headers=auth).json()["code"]
        assert http.post("/v1/agents/enrolement", json=b.enrolement(code)).status_code == 201
    fin = _vue(http, auth)["abonnement"]["periode_fin"]
    # Échéance : la carte est refusée.
    faux.prelevement = "refus"
    faits = _cli("echeances", "--a", str(fin), faux=faux, push=expo.url)["faits"]
    imp = next(x for x in faits if x.get("espace") == "fact-impaye" and x["evenement"] == "impaye")
    assert imp["grace_jusqua"] == fin + 7 * JOUR
    v = _vue(http, auth)
    assert v["abonnement"]["etat"] == "impaye" and v["a_regler"]["numero"] == imp["facture"]
    f = _formule(http, auth)
    assert f["formule"] == "equipe" and f["avis"]["genre"] == "impaye" and f["programme"] == {"formule": "solo", "le": fin + 7 * JOUR}
    assert _attendre(lambda: any(x["data"]["genre"] == "facture" for x in expo.recus))
    m = [x for x in expo.recus if x["to"] == "ExponentPushToken[essai-facture-0001]" and x["data"]["genre"] == "facture"]
    assert m and "Rien n'est bloqué" in m[0]["body"] and "€" not in m[0]["body"]
    # Le retour programmé par l'impayé ne s'annule qu'en réglant.
    assert http.delete("/v1/formule/programme", headers=auth).status_code == 409
    # Pendant la grâce : un ordre se prépare et se signe comme avant.
    o = _preparer(http, auth)
    assert o.status_code == 201, o.text
    assert _signer(http, auth, pk, o.json()).status_code == 200
    # Fin de la grâce : retour à Solo, sans rien supprimer.
    faits = _cli("echeances", "--a", str(fin + 7 * JOUR), faux=faux, push=expo.url)["faits"]
    assert {"espace": "fact-impaye", "evenement": "changement_programme"} in faits
    f = _formule(http, auth)
    assert f["formule"] == "solo" and f["avis"]["genre"] == "impaye_solo" and f["depassements"] == ["agents"]
    assert len(http.get("/v1/agents", headers=auth).json()) == 3 and http.get("/v1/projets", headers=auth).json() != []
    v = _vue(http, auth)
    assert v["abonnement"]["etat"] == "termine" and v["a_regler"] is None
    assert next(x for x in v["factures"] if x["numero"] == imp["facture"])["etat"] == "annulee"
    o = _preparer(http, auth)
    assert o.status_code == 201, o.text
    assert _signer(http, auth, pk, o.json()).status_code == 200
    # On peut repayer Équipe ensuite.
    assert v["passage_possible"] is True
    await ws.close()
    del a


def test_impaye_puis_reglement_pendant_la_grace(http, faux):
    _, auth = inscrire(http, "fact-reglement")
    _payer_carte(http, auth, faux)
    fin = _vue(http, auth)["abonnement"]["periode_fin"]
    faux.prelevement = "refus"
    _cli("echeances", "--a", str(fin), faux=faux)
    v = _vue(http, auth)
    assert v["abonnement"]["etat"] == "impaye"
    fac = v["a_regler"]
    # Mauvaise monnaie : refusé ; carte : page du prestataire, paiement, tout revient.
    assert http.post(f"/v1/facturation/factures/{fac['id']}/reglement", json={"moyen": "mobile_money"}, headers=auth).status_code == 409
    r = http.post(f"/v1/facturation/factures/{fac['id']}/reglement", json={"moyen": "carte"}, headers=auth)
    assert r.status_code == 201, r.text
    faux.stripe_payer(r.json()["url"].rsplit("/", 1)[-1], "ok")
    assert _verifier(http, auth, r.json()["paiement"]["id"])["etat"] == "valide"
    v = _vue(http, auth)
    assert v["abonnement"]["etat"] == "actif" and v["a_regler"] is None and v["abonnement"]["periode_fin"] == facturation.ajouter_cycle(fin, "mois")
    f = _formule(http, auth)
    assert f["formule"] == "equipe" and f["programme"] is None and f["avis"] is None and f["periode_payee_jusqua"] == facturation.ajouter_cycle(fin, "mois")
    assert next(x for x in v["factures"] if x["id"] == fac["id"])["etat"] == "payee"


def test_retour_a_solo_demande_a_la_fin_de_la_periode(http, faux):
    _, auth = inscrire(http, "fact-retour")
    _payer_carte(http, auth, faux)
    fin = _vue(http, auth)["abonnement"]["periode_fin"]
    f = http.post("/v1/formule/retour-solo", headers=auth).json()
    assert f["formule"] == "equipe" and f["programme"] == {"formule": "solo", "le": fin}
    faits = [x for x in _cli("echeances", "--a", str(fin), faux=faux)["faits"] if x.get("espace") == "fact-retour"]
    assert {"espace": "fact-retour", "evenement": "abonnement_termine"} in faits and not any(x["evenement"] == "facture_emise" for x in faits)
    assert _formule(http, auth)["formule"] == "solo" and _vue(http, auth)["abonnement"]["etat"] == "termine"
    assert len(_vue(http, auth)["factures"]) == 1


# ── Virement : sur demande, constaté par l'administration ──────────────────
def test_virement_constate_par_l_administration(http, faux):
    _, auth = inscrire(http, "fact-virement")
    r = _cli("virement", "fact-virement", "--passage", "--cycle", "mois", "--reference", "VIR-ESSAI-0001", faux=faux)
    assert r["etat"] == "valide" and r["moyen"] == "virement" and r["devise"] == "GNF" and r["montant"] == PRIX_GNF_MOIS
    f = _formule(http, auth)
    assert f["formule"] == "equipe" and f["origine"] == "paiement"
    fac = _vue(http, auth)["factures"][0]
    assert fac["devise"] == "GNF" and fac["etat"] == "payee"
    assert "VIR-ESSAI-0001" in http.get(f"/v1/facturation/factures/{fac['id']}/document", headers=auth).text
    # Une facture déjà réglée ne se règle pas deux fois.
    r = subprocess.run(
        [sys.executable, str(ICI / "outils" / "facturation.py"), "virement", "fact-virement", "--facture", fac["numero"], "--reference", "X"],
        capture_output=True,
        env=_env(faux),
        timeout=60,
    )
    assert r.returncode != 0 and "pas à régler" in r.stderr.decode("utf-8", "replace")


# ── Membres et gestionnaires ───────────────────────────────────────────────
def test_seul_un_gestionnaire_paie(http, faux):
    pk, auth = inscrire(http, "fact-gestion")
    _payer_carte(http, auth, faux)  # Équipe : invitations ouvertes
    _, a_awa, _, _ = _membre(http, auth, {}, "Awa", "awa-g@exemple.com", pk, auth)
    v = http.get("/v1/facturation", headers=a_awa).json()
    assert v["gestionnaire"] is False
    fac = v["factures"][0]
    assert http.get(f"/v1/facturation/factures/{fac['id']}/document", headers=a_awa).status_code == 200
    assert http.post(f"/v1/facturation/factures/{fac['id']}/reglement", json={"moyen": "carte"}, headers=a_awa).status_code == 403


# ── Aucun secret : ni en base, ni au journal, ni dans les traces, ni dans les réponses ─
def test_aucun_secret_nulle_part(http, faux):
    traces: list[str] = []

    class Capteur(logging.Handler):
        def emit(self, record):
            traces.append(self.format(record))

    h = Capteur(level=logging.DEBUG)
    racine = logging.getLogger()
    ancien = racine.level
    racine.addHandler(h)
    racine.setLevel(logging.DEBUG)
    try:
        _, auth = inscrire(http, "fact-secrets")
        _payer_carte(http, auth, faux, issue="refus")
        _payer_djomy(http, auth, faux, "FAILED")
        corps = b'{"id":"evt_x","type":"x","data":{"object":{}}}'
        http.post("/v1/facturation/webhooks/stripe", content=corps, headers={"Stripe-Signature": "t=1,v1=00"})
        _payer_carte(http, auth, faux)
        reponses = [http.get("/v1/facturation", headers=auth).text, http.get("/v1/formule", headers=auth).text, json.dumps(_journal(http, auth))]
    finally:
        racine.removeHandler(h)
        racine.setLevel(ancien)

    async def base_entiere() -> str:
        tables = [r["table_name"] for r in await _sql("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")]
        morceaux = []
        for t in tables:
            morceaux += [r[0] for r in await _sql(f'SELECT t::text FROM "{t}" t')]
        return "\n".join(morceaux)

    tout = asyncio.run(base_entiere())
    assert "fact-secrets" in tout  # la base a bien été lue
    for s in (*SECRETS, facturation.DJOMY._api_key().split(":", 1)[1]):
        assert s not in tout, "secret en base"
        assert all(s not in t for t in traces), "secret dans les traces"
        assert all(s not in r for r in reponses), "secret dans une réponse"
    assert traces  # les traces ont bien été capturées
