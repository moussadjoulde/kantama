"""Facturation des formules payantes (lot C, docs/protocole-central-agent.md §41, décisions D126 à D137).

Ce que promet la page Tarifs, et comment c'est tenu ici :
  - Équipe : 19 € par membre et par mois, ou 190 € par membre et par an (réglages KANTAMA_PRIX_EUR_*) ;
    en francs guinéens, le prix est un RÉGLAGE (KANTAMA_PRIX_GNF_MEMBRE_MOIS / _AN), jamais une conversion :
    sans réglage, le paiement en GNF est indisponible ;
  - facturée d'avance, au nombre de membres ACTIFS le jour de l'échéance ; un membre ajouté en cours de période
    est facturé au prorata des jours qui restaient, sur la facture suivante ; un membre retiré n'est pas
    remboursé et ne compte plus à l'échéance suivante ;
  - le passage à Équipe est immédiat, au paiement validé (origine « paiement », période payée posée) ;
  - le retour à Solo demandé prend effet à la fin de la période payée (lot A), sans perte ;
  - impayé : 7 jours de grâce (KANTAMA_FACTURE_GRACE_J), avis dans la console et notification, l'espace garde
    sa formule ; puis retour PROGRAMMÉ à Solo, sans rien supprimer ni bloquer (règle absolue du lot A).

Aucun ordre n'est jamais bloqué par la facturation. Aucun numéro de carte ne passe par Kantama. Un paiement
n'est validé qu'après revérification auprès du prestataire (prestataires.py).
"""

from __future__ import annotations

import calendar
import datetime
import html
import logging

from fastapi import HTTPException
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal, notifications, plateforme
from .config import reglages, url_console
from .crypto import identifiant, maintenant
from .db import fabrique
from .modeles import Abonnement, Espace, Facture, Paiement, Utilisateur
from .prestataires import DJOMY, PAR_MOYEN, PAR_NOM, STRIPE, ErreurPrestataire, Verification

log = logging.getLogger("kantama.facturation")

CYCLES = ("mois", "an")
MOYENS = ("carte", "mobile_money")
DEVISE_DU_MOYEN = {"carte": "EUR", "mobile_money": "GNF", "virement": "GNF"}
LIBELLES_MOYEN = {"carte": "carte", "mobile_money": "mobile money", "virement": "virement"}
LIBELLES_CYCLE = {"mois": "mensuel", "an": "annuel"}
JOUR = 86400
MOIS_FR = ("janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre")


# ── Prix, périodes, montants ───────────────────────────────────────────────
def prix(devise: str, cycle: str) -> int:
    """Prix d'un membre pour un rythme, en unités mineures (centimes d'euro, francs guinéens). 0 : indisponible."""
    # Back-office V2 : un prix posé par l'opérateur (réglages de la plateforme) l'emporte sur la configuration.
    cle = f"prix_{devise.lower()}_membre_{cycle}"
    pose = plateforme.courants().get(cle)
    if isinstance(pose, int) and not isinstance(pose, bool):
        return max(0, pose)
    r = reglages()
    if devise == "EUR":
        return r.prix_eur_membre_mois if cycle == "mois" else r.prix_eur_membre_an
    return max(0, r.prix_gnf_membre_mois if cycle == "mois" else r.prix_gnf_membre_an)


def ajouter_cycle(t: int, cycle: str) -> int:
    """Même jour du mois suivant (ou de l'année suivante), à la même heure UTC ; ramené au dernier jour du mois
    s'il n'existe pas (31 janvier → 28 ou 29 février)."""
    d = datetime.datetime.fromtimestamp(t, datetime.UTC)
    if cycle == "an":
        a, m = d.year + 1, d.month
    else:
        a, m = (d.year + (d.month // 12), d.month % 12 + 1)
    j = min(d.day, calendar.monthrange(a, m)[1])
    return int(d.replace(year=a, month=m, day=j).timestamp())


def prorata(montant_plein: int, restant_s: int, periode_s: int) -> int:
    """Arrondi à l'unité mineure la plus proche (demi vers le haut), en entiers : aucun flottant."""
    if periode_s <= 0 or restant_s <= 0:
        return 0
    restant_s = min(restant_s, periode_s)
    return (montant_plein * restant_s * 2 + periode_s) // (2 * periode_s)


def jours(secondes: int) -> int:
    return max(0, -(-secondes // JOUR))


def date_fr(t: int) -> str:
    d = datetime.datetime.fromtimestamp(t, datetime.UTC)
    return f"{d.day} {MOIS_FR[d.month - 1]} {d.year}"


def montant_fr(montant: int, devise: str) -> str:
    if devise == "EUR":
        e, c = divmod(montant, 100)
        return f"{e:,}".replace(",", " ") + f",{c:02d} €"
    return f"{montant:,}".replace(",", " ") + " GNF"


# ── Disponibilité des moyens ───────────────────────────────────────────────
def disponibilites() -> dict:
    """Ce que la console peut proposer, et pourquoi pas le reste (dit tel quel à l'écran)."""
    carte = STRIPE.disponible()
    mm = DJOMY.disponible()
    return {
        "carte": {
            "disponible": carte,
            "cycles": {c: carte and prix("EUR", c) > 0 for c in CYCLES},
            "raison": None if carte else "Le paiement par carte n'est pas configuré sur ce serveur central.",
        },
        "mobile_money": {
            "disponible": mm and any(prix("GNF", c) > 0 for c in CYCLES),
            "cycles": {c: mm and prix("GNF", c) > 0 for c in CYCLES},
            "raison": None
            if mm and any(prix("GNF", c) > 0 for c in CYCLES)
            else (
                "Le prix en francs guinéens n'est pas fixé sur ce serveur central." if mm else "Le paiement par mobile money n'est pas configuré sur ce serveur central."
            ),
        },
    }


def _exiger_moyen(moyen: str, cycle: str) -> None:
    if moyen not in MOYENS:
        raise HTTPException(422, "Moyen de paiement inconnu : carte ou mobile_money.")
    if cycle not in CYCLES:
        raise HTTPException(422, "Rythme inconnu : mois ou an.")
    d = disponibilites()[moyen]
    if not d["cycles"][cycle]:
        raise HTTPException(409, d["raison"] or f"Le paiement {LIBELLES_CYCLE[cycle]} par {LIBELLES_MOYEN[moyen]} n'est pas disponible.")


# ── Membres facturés ───────────────────────────────────────────────────────
def actif_depuis(u: Utilisateur) -> int | None:
    """Le propriétaire est actif depuis la création de son compte ; un membre, depuis son approbation."""
    return u.cree_le if u.role_espace == "proprietaire" else u.approuve_le


async def membres_actifs(s: AsyncSession, espace_id: str) -> list[Utilisateur]:
    q = select(Utilisateur).where(Utilisateur.espace_id == espace_id, Utilisateur.etat == "actif", Utilisateur.retire_le.is_(None))
    return list((await s.execute(q.order_by(Utilisateur.cree_le))).scalars().all())


def ligne_base(n: int, devise: str, cycle: str, debut: int | None, fin: int | None) -> dict:
    p = prix(devise, cycle)
    quand = f" · du {date_fr(debut)} au {date_fr(fin)}" if debut and fin else ""
    return {
        "genre": "base",
        "libelle": f"Formule Équipe, {LIBELLES_CYCLE[cycle]} · {n} membre{'s' if n > 1 else ''} actif{'s' if n > 1 else ''}{quand}",
        "quantite": n,
        "unitaire": p,
        "montant": n * p,
        "debut": debut,
        "fin": fin,
    }


async def lignes_prorata(s: AsyncSession, ab: Abonnement) -> list[dict]:
    """Membres devenus actifs PENDANT la période qui s'achève et qui n'y étaient pas comptés : prorata des jours
    qui restaient à leur arrivée (même s'ils ont été retirés depuis : un retrait n'est pas remboursé)."""
    deja = set(ab.membres_factures or [])
    periode = ab.periode_fin - ab.periode_debut
    plein = prix(ab.devise, ab.cycle)
    lignes = []
    for u in (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == ab.espace_id).order_by(Utilisateur.cree_le))).scalars():
        depuis = actif_depuis(u)
        if u.id in deja or depuis is None or depuis >= ab.periode_fin:
            continue
        depuis = max(depuis, ab.periode_debut)
        restant = ab.periode_fin - depuis
        lignes.append(
            {
                "genre": "prorata",
                "libelle": f"Prorata · {u.nom}, actif depuis le {date_fr(depuis)} · {jours(restant)} jour{'s' if jours(restant) > 1 else ''} sur {jours(periode)}",
                "quantite": 1,
                "unitaire": plein,
                "montant": prorata(plein, restant, periode),
                "membre": u.id,
                "debut": depuis,
                "fin": ab.periode_fin,
                "jours": jours(restant),
                "jours_periode": jours(periode),
            }
        )
    return lignes


# ── Factures ───────────────────────────────────────────────────────────────
def emetteur() -> dict:
    r = reglages()
    e = {
        "nom": r.facture_emetteur_nom.strip(),
        "adresse": r.facture_emetteur_adresse.strip(),
        "numero_fiscal": r.facture_emetteur_numero_fiscal.strip(),
        "contact": r.facture_emetteur_contact.strip(),
    }
    e["configure"] = bool(e["nom"] and e["adresse"] and e["numero_fiscal"])
    return e


async def _client(s: AsyncSession, e: Espace) -> dict:
    proprio = (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == e.id, Utilisateur.role_espace == "proprietaire").limit(1))).scalar_one_or_none()
    return {"espace": e.nom, "adresse": e.slug, "titulaire": proprio.nom if proprio else None, "email": proprio.email if proprio else None}


async def numeroter(s: AsyncSession, f: Facture, e: Espace, t: int) -> None:
    """Numéro continu par année civile (F2026-00001…), attribué sous verrou : jamais deux fois le même, jamais
    de trou (un brouillon abandonné n'a pas de numéro). Fige l'émetteur et le client."""
    if f.numero:
        return
    await s.execute(text("SELECT pg_advisory_xact_lock(hashtext('kantama/factures'))"))
    annee = datetime.datetime.fromtimestamp(t, datetime.UTC).year
    rang = ((await s.execute(select(func.max(Facture.rang)).where(Facture.annee == annee))).scalar_one_or_none() or 0) + 1
    f.annee, f.rang, f.numero = annee, rang, f"F{annee}-{rang:05d}"
    f.emise_le = t
    f.emetteur = emetteur()
    f.client = await _client(s, e)


def resume_facture(f: Facture) -> dict:
    return {
        "id": f.id,
        "numero": f.numero,
        "genre": f.genre,
        "etat": f.etat,
        "formule": f.formule,
        "cycle": f.cycle,
        "devise": f.devise,
        "total": f.total,
        "total_texte": montant_fr(f.total, f.devise),
        "periode_debut": f.periode_debut,
        "periode_fin": f.periode_fin,
        "emise_le": f.emise_le,
        "payee_le": f.payee_le,
        "annulee_le": f.annulee_le,
        "motif": f.motif,
        "lignes": f.lignes,
    }


def resume_paiement(p: Paiement) -> dict:
    return {
        "id": p.id,
        "facture": p.facture_id,
        "prestataire": p.prestataire,
        "moyen": p.moyen,
        "etat": p.etat,
        "montant": p.montant,
        "devise": p.devise,
        "montant_texte": montant_fr(p.montant, p.devise),
        "statut_prestataire": p.statut_prestataire,
        "detail": p.detail,
        "cree_le": p.cree_le,
        "verifie_le": p.verifie_le,
    }


async def _abonnement(s: AsyncSession, espace_id: str, verrou: bool = False) -> Abonnement | None:
    q = select(Abonnement).where(Abonnement.espace_id == espace_id)
    return (await s.execute(q.with_for_update() if verrou else q)).scalar_one_or_none()


# ── Passer à Équipe, régler une facture ────────────────────────────────────
def _retours(paiement_id: str) -> tuple[str, str]:
    base = url_console()
    return f"{base}/formule?paiement={paiement_id}", f"{base}/formule?paiement={paiement_id}&abandon=1"


async def _ouvrir_chez_le_prestataire(s: AsyncSession, e: Espace, f: Facture, p: Paiement, ab: Abonnement | None) -> str:
    prest = PAR_MOYEN[p.moyen]
    ok, abandon = _retours(p.id)
    libelle = f"Kantama · formule Équipe ({LIBELLES_CYCLE[f.cycle]}) · espace {e.slug}" + (f" · facture {f.numero}" if f.numero else "")
    try:
        client = ""
        if prest is STRIPE:
            client = (ab.stripe_client if ab and ab.stripe_client else None) or await STRIPE.client(e.id, e.nom)
        sess = await prest.creer(paiement_id=p.id, facture_id=f.id, espace_id=e.id, montant=f.total, libelle=libelle, retour_ok=ok, retour_abandon=abandon, client=client)
    except ErreurPrestataire as x:
        raise HTTPException(502, f"{x} Rien n'a été débité ; réessayez dans un moment.") from None
    p.reference = sess.reference
    return sess.url


async def ligne_remise(s: AsyncSession, code: str, formule: str, devise: str, montant: int, t: int) -> dict:
    """Ligne de remise d'un code promo (422/409 avec un message clair s'il ne s'applique pas)."""
    from .modeles import CodePromo

    c = await s.get(CodePromo, code.strip().upper())
    if c is None or c.archive_le is not None:
        raise HTTPException(422, {"champ": "code_promo", "message": "Code promo inconnu."})
    if (c.debut and t < c.debut) or (c.fin and t >= c.fin):
        raise HTTPException(409, {"champ": "code_promo", "message": "Ce code promo n'est pas valable aujourd'hui."})
    if c.usages_max is not None and c.usages >= c.usages_max:
        raise HTTPException(409, {"champ": "code_promo", "message": "Ce code promo a déjà servi autant de fois que prévu."})
    if c.formules and formule not in c.formules:
        raise HTTPException(409, {"champ": "code_promo", "message": "Ce code promo ne vaut pas pour cette formule."})
    if c.genre == "pourcentage":
        reduction = montant * c.valeur // 100
        libelle = f"Code {c.code} : −{c.valeur} %"
    else:
        if c.devise != devise:
            raise HTTPException(409, {"champ": "code_promo", "message": f"Ce code promo est en {c.devise} : choisissez un paiement dans cette devise."})
        reduction = min(c.valeur, montant)
        libelle = f"Code {c.code} : −{montant_fr(c.valeur, devise)}"
    return {"genre": "remise", "code": c.code, "libelle": libelle, "quantite": 1, "unitaire": -reduction, "montant": -reduction}


async def compter_code(s: AsyncSession, code: str | None) -> None:
    from .modeles import CodePromo

    if code:
        c = await s.get(CodePromo, code, with_for_update=True)
        if c is not None:
            c.usages += 1


async def preparer_passage(s: AsyncSession, e: Espace, u: Utilisateur, cycle: str, moyen: str, t: int | None = None, code_promo: str | None = None) -> dict:
    """Prépare le paiement du passage à Équipe : brouillon de facture (membres actifs maintenant), paiement en
    attente, page du prestataire. L'espace ne change qu'au paiement VALIDÉ (revérifié). Un code promo valide ajoute
    une ligne de remise (montant négatif) ; il n'est compté comme utilisé qu'au paiement validé."""
    await plateforme.lire(s)
    t = maintenant() if t is None else t
    if e.formule != "solo" and e.formule_origine != "essai":
        raise HTTPException(409, f"L'espace est déjà en formule {formules.droits(e).libelle} ({'payée' if e.formule_origine == 'paiement' else 'accordée'}).")
    _exiger_moyen(moyen, cycle)
    devise = DEVISE_DU_MOYEN[moyen]
    # Une tentative précédente non aboutie est abandonnée (sa page expirée si le prestataire le permet). Un
    # paiement qui y arriverait quand même serait rattrapé à la revérification (jamais perdu, jamais compté deux fois).
    anciens = (await s.execute(select(Facture).where(Facture.espace_id == e.id, Facture.genre == "passage", Facture.etat == "brouillon"))).scalars().all()
    for vieux in anciens:
        vieux.etat = "abandonnee"
        for q in (await s.execute(select(Paiement).where(Paiement.facture_id == vieux.id, Paiement.etat == "en_attente"))).scalars():
            if q.reference:
                await PAR_NOM[q.prestataire].expirer(q.reference)
    actifs = await membres_actifs(s, e.id)
    base = ligne_base(len(actifs), devise, cycle, None, None)
    lignes = [base]
    if code_promo:
        lignes.append(await ligne_remise(s, code_promo, "equipe", devise, base["montant"], t))
    f = Facture(
        id=identifiant("fac"),
        espace_id=e.id,
        genre="passage",
        etat="brouillon",
        formule="equipe",
        cycle=cycle,
        devise=devise,
        total=sum(x["montant"] for x in lignes),
        lignes=lignes,
        membres=[x.id for x in actifs],
        cree_le=t,
    )
    if f.total <= 0:
        raise HTTPException(409, "Ce code rend le passage gratuit : demandez plutôt un geste commercial à Kantama (formule accordée).")
    p = Paiement(
        id=identifiant("pai"),
        espace_id=e.id,
        facture_id=f.id,
        prestataire=PAR_MOYEN[moyen].nom,
        moyen=moyen,
        etat="en_attente",
        montant=f.total,
        devise=devise,
        par=u.id,
        cree_le=t,
        maj_le=t,
    )
    s.add(f)
    await s.flush()
    s.add(p)
    await s.flush()
    url = await _ouvrir_chez_le_prestataire(s, e, f, p, await _abonnement(s, e.id))
    await journal.inscrire(
        s,
        e.id,
        "facturation.paiement_ouvert",
        {"paiement": p.id, "genre": "passage", "cycle": cycle, "moyen": moyen, "montant": f.total, "devise": devise, "membres": len(actifs), "par": u.id},
    )
    return {"paiement": resume_paiement(p), "url": url}


async def preparer_reglement(s: AsyncSession, e: Espace, u: Utilisateur, facture_id: str, moyen: str, t: int | None = None) -> dict:
    """Régler une facture d'échéance à régler (impayée), par le moyen de sa monnaie."""
    t = maintenant() if t is None else t
    f = await s.get(Facture, facture_id, with_for_update=True)
    if f is None or f.espace_id != e.id:
        raise HTTPException(404, "Facture inconnue.")
    if f.etat != "a_regler":
        raise HTTPException(409, "Cette facture n'est pas à régler.")
    if f.genre == "manuelle":
        # Back-office V2 : facture émise à la main (contrat, prestation) : réglée par virement, constaté par Kantama.
        raise HTTPException(409, "Cette facture se règle par virement : les coordonnées figurent sur la facture.")
    if DEVISE_DU_MOYEN.get(moyen) != f.devise or moyen not in MOYENS:
        raise HTTPException(409, f"Cette facture est en {f.devise} : elle se règle par {'carte' if f.devise == 'EUR' else 'mobile money ou virement (sur demande)'}.")
    _exiger_moyen(moyen, f.cycle)
    p = Paiement(
        id=identifiant("pai"),
        espace_id=e.id,
        facture_id=f.id,
        prestataire=PAR_MOYEN[moyen].nom,
        moyen=moyen,
        etat="en_attente",
        montant=f.total,
        devise=f.devise,
        par=u.id,
        cree_le=t,
        maj_le=t,
    )
    s.add(p)
    await s.flush()
    url = await _ouvrir_chez_le_prestataire(s, e, f, p, await _abonnement(s, e.id))
    await journal.inscrire(
        s,
        e.id,
        "facturation.paiement_ouvert",
        {"paiement": p.id, "genre": "reglement", "facture": f.numero, "moyen": moyen, "montant": f.total, "devise": f.devise, "par": u.id},
    )
    return {"paiement": resume_paiement(p), "url": url}


# ── Constater un paiement (revérification auprès du prestataire) ───────────
async def constater(paiement_id: str, origine: str, t: int | None = None) -> dict | None:
    """Relit la transaction CHEZ LE PRESTATAIRE, puis applique, une seule fois, sous verrou. `origine` : retour,
    webhook, boucle, prelevement. Un webhook ou un retour de navigateur ne fait que déclencher cette relecture."""
    async with fabrique()() as s:
        p = await s.get(Paiement, paiement_id)
        if p is None:
            return None
        if p.etat != "en_attente" or p.prestataire not in PAR_NOM or not (p.reference or p.intention):
            return resume_paiement(p)
        prest, reference, intention = PAR_NOM[p.prestataire], p.reference, p.intention
    try:
        v = await prest.verifier(reference=reference, intention=intention)
    except ErreurPrestataire as x:
        log.warning("facturation : revérification impossible (%s)", type(x).__name__)
        async with fabrique()() as s:
            p = await s.get(Paiement, paiement_id, with_for_update=True)
            p.verifie_le = maintenant() if t is None else t
            await s.commit()
        return None
    async with fabrique()() as s:
        p = await s.get(Paiement, paiement_id, with_for_update=True)
        if p.etat != "en_attente":  # déjà appliqué par un autre chemin (webhook et retour simultanés)
            return resume_paiement(p)
        r = await appliquer(s, p, v, origine, t)
        await s.commit()
        return r


async def appliquer(s: AsyncSession, p: Paiement, v: Verification, origine: str, t: int | None = None) -> dict:
    t = maintenant() if t is None else t
    p.verifie_le, p.maj_le = t, t
    p.statut_prestataire = (v.statut or "")[:40]
    if v.intention:
        p.intention = v.intention
    if v.etat == "en_attente":
        return resume_paiement(p)
    f = await s.get(Facture, p.facture_id, with_for_update=True)
    if v.etat == "echoue":
        p.etat, p.detail = "echoue", (v.detail or "paiement refusé")[:300]
        await journal.inscrire(
            s, p.espace_id, "facturation.paiement_echoue", {"paiement": p.id, "facture": f.numero, "moyen": p.moyen, "raison": p.detail, "origine": origine}
        )
        return resume_paiement(p)
    # Payé selon le prestataire : on vérifie encore que c'est bien CE paiement, au bon montant, dans la bonne monnaie.
    if v.paiement != p.id or v.devise != p.devise or v.montant is None or v.montant < p.montant:
        p.etat = "a_verifier"
        p.detail = "montant, monnaie ou référence différents de la facture : vérification manuelle"
        await journal.inscrire(s, p.espace_id, "facturation.paiement_a_verifier", {"paiement": p.id, "facture": f.numero, "moyen": p.moyen})
        log.warning("facturation : paiement %s à vérifier (référence, monnaie ou montant)", p.id)
        return resume_paiement(p)
    p.recu = v.recu if v.recu is not None else v.montant
    e = await s.get(Espace, p.espace_id, with_for_update=True)
    ab = await _abonnement(s, e.id, verrou=True)
    # Lot D : un espace résilié ne reprend jamais une formule par un paiement tardif : à rembourser.
    deja = (
        f.etat == "payee"
        or e.resilie_le is not None
        or (f.genre == "passage" and (e.formule != "solo" and e.formule_origine != "essai"))
        or (f.genre == "echeance" and f.etat != "a_regler")
    )
    if deja:
        # Payé deux fois (deux tentatives abouties) ou après l'annulation de la facture : rien n'est appliqué une
        # seconde fois ; l'administration rembourse ou réactive (journal, commande `outils/facturation.py`).
        p.etat, p.detail = "en_double", "paiement reçu pour une facture déjà réglée ou annulée : à rembourser par l'administration"
        await journal.inscrire(
            s, e.id, "facturation.paiement_en_double", {"paiement": p.id, "facture": f.numero, "montant": p.montant, "devise": p.devise, "moyen": p.moyen}
        )
        return resume_paiement(p)
    p.etat = "valide"
    f.etat, f.payee_le = "payee", t
    if f.genre == "passage":
        fin = ajouter_cycle(t, f.cycle)
        f.periode_debut, f.periode_fin = t, fin
        remises = [x for x in (f.lignes or []) if x.get("genre") == "remise"]
        f.lignes = [ligne_base(len(f.membres), f.devise, f.cycle, t, fin), *remises]
        for x in remises:
            await compter_code(s, x.get("code"))
        await numeroter(s, f, e, t)
        if ab is None:
            ab = Abonnement(id=identifiant("abo"), espace_id=e.id, cree_le=t)
            s.add(ab)
        ab.formule, ab.cycle, ab.devise, ab.moyen, ab.etat = "equipe", f.cycle, f.devise, p.moyen, "actif"
        ab.periode_debut, ab.periode_fin, ab.membres_factures, ab.grace_jusqua, ab.maj_le, ab.fin_motif = t, fin, list(f.membres), None, t, None
        await formules.changer(s, e, "equipe", "paiement", p.par or "kantama", f"facture {f.numero}", t)
        e.periode_payee_jusqua = fin
    else:
        await numeroter(s, f, e, t)
        ab.periode_debut, ab.periode_fin, ab.membres_factures, ab.maj_le = f.periode_debut, f.periode_fin, list(f.membres), t
        if ab.etat == "impaye":
            ab.etat, ab.grace_jusqua = "actif", None
            if e.formule_suivante == "solo":
                e.formule_suivante = e.formule_suivante_le = None
                await journal.inscrire(s, e.id, "formule.retour_annule", {"vers": "solo", "par": "kantama", "raison": f"facture {f.numero} réglée"})
            if (e.avis_formule or {}).get("genre") == "impaye":
                e.avis_formule = None
        e.periode_payee_jusqua = f.periode_fin
    if p.moyen == "carte":
        ab.stripe_client = v.client or ab.stripe_client
        ab.stripe_moyen = v.moyen_enregistre or ab.stripe_moyen
    if p.moyen != ab.moyen:
        ab.moyen = p.moyen
    await journal.inscrire(
        s,
        e.id,
        "facturation.paiement_valide",
        {
            "paiement": p.id,
            "facture": f.numero,
            "genre": f.genre,
            "montant": p.montant,
            "devise": p.devise,
            "moyen": p.moyen,
            "jusqua": f.periode_fin,
            "origine": origine,
        },
    )
    return resume_paiement(p)


async def virement(s: AsyncSession, e: Espace, reference: str, numero: str | None, cycle: str | None, t: int | None = None) -> dict:
    """Virement constaté par l'administration (commande du serveur) : règle une facture à régler, ou fait passer
    l'espace à Équipe (facture en GNF émise et réglée). Le virement est « sur demande », donc manuel."""
    await plateforme.lire(s)
    t = maintenant() if t is None else t
    if numero:
        f = (await s.execute(select(Facture).where(Facture.espace_id == e.id, Facture.numero == numero).with_for_update())).scalar_one_or_none()
        if f is None:
            raise HTTPException(404, f"Facture inconnue pour cet espace : {numero}.")
        if f.etat != "a_regler":
            raise HTTPException(409, f"La facture {numero} n'est pas à régler (état : {f.etat}).")
    else:
        if cycle not in CYCLES:
            raise HTTPException(422, "Rythme attendu : mois ou an.")
        if prix("GNF", cycle) <= 0:
            raise HTTPException(409, "Le prix en francs guinéens n'est pas fixé (KANTAMA_PRIX_GNF_MEMBRE_MOIS / _AN).")
        if e.formule != "solo" and e.formule_origine != "essai":
            raise HTTPException(409, "L'espace a déjà une formule payée ou accordée.")
        actifs = await membres_actifs(s, e.id)
        base = ligne_base(len(actifs), "GNF", cycle, None, None)
        f = Facture(
            id=identifiant("fac"),
            espace_id=e.id,
            genre="passage",
            etat="brouillon",
            formule="equipe",
            cycle=cycle,
            devise="GNF",
            total=base["montant"],
            lignes=[base],
            membres=[x.id for x in actifs],
            cree_le=t,
        )
        s.add(f)
        await s.flush()
    p = Paiement(
        id=identifiant("pai"),
        espace_id=e.id,
        facture_id=f.id,
        prestataire="virement",
        moyen="virement",
        reference=reference[:128],
        etat="en_attente",
        montant=f.total,
        devise=f.devise,
        par="administration",
        cree_le=t,
        maj_le=t,
    )
    s.add(p)
    await s.flush()
    return await appliquer(s, p, Verification(etat="paye", montant=f.total, devise=f.devise, paiement=p.id, statut="VIREMENT"), "administration", t)


# ── Échéances, impayés, grâce (boucle du central) ──────────────────────────
async def echeances(t: int | None = None) -> list[dict]:
    """Tâche du central (boucle de surveillance), horloge injectable (`outils/facturation.py echeances --a`) :
    1. abonnements arrivés à échéance : facture de la période suivante émise (membres actifs ce jour-là, prorata
       des membres arrivés pendant la période) ; si une carte est gardée chez Stripe, prélèvement ;
    2. ce qui reste impayé : 7 jours de grâce, avis, notification, retour à Solo PROGRAMMÉ à la fin de la grâce ;
    3. fins d'essai et changements programmés (lot A) ;
    4. abonnement impayé dont l'espace est revenu à Solo : terminé, facture annulée ;
    5. paiements en attente : revérifiés auprès du prestataire (un webhook perdu ne perd pas un paiement)."""
    reel = t is None
    t = maintenant() if t is None else t
    faits: list[dict] = []
    a_prelever: list[str] = []
    async with fabrique()() as s:
        dus = (await s.execute(select(Abonnement).where(Abonnement.etat == "actif", Abonnement.periode_fin <= t).with_for_update())).scalars().all()
        for ab in dus:
            e = await s.get(Espace, ab.espace_id, with_for_update=True)
            if e.formule != ab.formule or e.formule_origine != "paiement" or (e.formule_suivante == "solo" and (e.formule_suivante_le or 0) <= ab.periode_fin):
                ab.etat, ab.maj_le = "termine", t
                ab.fin_motif = "retour à Solo demandé" if e.formule_suivante == "solo" or e.formule == "solo" else "formule changée par l'administration"
                await journal.inscrire(s, e.id, "facturation.abonnement_termine", {"motif": ab.fin_motif, "le": ab.periode_fin})
                faits.append({"espace": e.slug, "evenement": "abonnement_termine"})
                continue
            f = (
                await s.execute(select(Facture).where(Facture.espace_id == e.id, Facture.genre == "echeance", Facture.periode_debut == ab.periode_fin))
            ).scalar_one_or_none()
            if f is None:
                debut = ab.periode_fin
                fin = ajouter_cycle(debut, ab.cycle)
                actifs = await membres_actifs(s, e.id)
                lignes = [ligne_base(len(actifs), ab.devise, ab.cycle, debut, fin), *await lignes_prorata(s, ab)]
                f = Facture(
                    id=identifiant("fac"),
                    espace_id=e.id,
                    genre="echeance",
                    etat="a_regler",
                    formule=ab.formule,
                    cycle=ab.cycle,
                    devise=ab.devise,
                    total=sum(x["montant"] for x in lignes),
                    periode_debut=debut,
                    periode_fin=fin,
                    lignes=lignes,
                    membres=[x.id for x in actifs],
                    cree_le=t,
                )
                s.add(f)
                await s.flush()
                await numeroter(s, f, e, t)
                await journal.inscrire(
                    s,
                    e.id,
                    "facturation.facture_emise",
                    {"facture": f.numero, "montant": f.total, "devise": f.devise, "membres": len(actifs), "prorata": len(lignes) - 1},
                )
                faits.append({"espace": e.slug, "evenement": "facture_emise", "facture": f.numero, "total": f.total})
                if ab.moyen == "carte" and ab.stripe_client and ab.stripe_moyen and STRIPE.disponible():
                    p = Paiement(
                        id=identifiant("pai"),
                        espace_id=e.id,
                        facture_id=f.id,
                        prestataire="stripe",
                        moyen="carte",
                        etat="en_attente",
                        montant=f.total,
                        devise=f.devise,
                        hors_session=True,
                        par="kantama",
                        cree_le=t,
                        maj_le=t,
                    )
                    s.add(p)
                    await s.flush()
                    a_prelever.append(p.id)
        await s.commit()

    for pid in a_prelever:
        async with fabrique()() as s:
            p = await s.get(Paiement, pid)
            ab = await _abonnement(s, p.espace_id)
            client, moyen, montant, facture = ab.stripe_client, ab.stripe_moyen, p.montant, p.facture_id
        try:
            intention = await STRIPE.prelever(paiement_id=pid, facture_id=facture, montant=montant, client=client, moyen=moyen)
        except ErreurPrestataire as x:
            async with fabrique()() as s:
                p = await s.get(Paiement, pid, with_for_update=True)
                p.etat, p.detail, p.maj_le = "echoue", str(x)[:300], t
                await journal.inscrire(s, p.espace_id, "facturation.paiement_echoue", {"paiement": p.id, "moyen": "carte", "raison": p.detail, "origine": "prelevement"})
                await s.commit()
            continue
        async with fabrique()() as s:
            p = await s.get(Paiement, pid, with_for_update=True)
            p.intention = intention
            await s.commit()
        r = await constater(pid, "prelevement", t)
        faits.append({"evenement": "prelevement", "etat": (r or {}).get("etat")})

    async with fabrique()() as s:
        impayes = (await s.execute(select(Abonnement).where(Abonnement.etat == "actif", Abonnement.periode_fin <= t).with_for_update())).scalars().all()
        for ab in impayes:
            e = await s.get(Espace, ab.espace_id, with_for_update=True)
            f = (
                await s.execute(select(Facture).where(Facture.espace_id == e.id, Facture.genre == "echeance", Facture.periode_debut == ab.periode_fin))
            ).scalar_one_or_none()
            if f is None:
                continue
            ab.etat, ab.maj_le = "impaye", t
            ab.grace_jusqua = ab.periode_fin + reglages().facture_grace_j * JOUR
            # Règle absolue : rien n'est bloqué, rien n'est supprimé. L'espace garde sa formule pendant la grâce ;
            # le retour à Solo est PROGRAMMÉ (lot A) pour la fin de la grâce, et annulé si la facture est réglée.
            e.formule_suivante, e.formule_suivante_le = "solo", ab.grace_jusqua
            await journal.inscrire(
                s, e.id, "formule.retour_programme", {"de": e.formule, "vers": "solo", "le": ab.grace_jusqua, "par": "kantama", "raison": f"facture {f.numero} impayée"}
            )
            await journal.inscrire(s, e.id, "facturation.impaye", {"facture": f.numero, "montant": f.total, "devise": f.devise, "grace_jusqua": ab.grace_jusqua})
            e.avis_formule = {"genre": "impaye", "at": t, "de": e.formule, "vers": "solo", "facture": f.numero, "facture_id": f.id, "jusqua": ab.grace_jusqua}
            notifications.apres_validation(s, e.id, "facture", e.id)
            faits.append({"espace": e.slug, "evenement": "impaye", "facture": f.numero, "grace_jusqua": ab.grace_jusqua})
        await s.commit()

    faits += await formules.echeances(t)

    async with fabrique()() as s:
        revenus = (
            (
                await s.execute(
                    select(Abonnement)
                    .join(Espace, Espace.id == Abonnement.espace_id)
                    .where(Abonnement.etat == "impaye", Espace.formule == "solo")
                    .with_for_update(of=Abonnement)
                )
            )
            .scalars()
            .all()
        )
        for ab in revenus:
            e = await s.get(Espace, ab.espace_id, with_for_update=True)
            ab.etat, ab.maj_le, ab.fin_motif = "termine", t, "facture impayée à la fin de la grâce" if (ab.grace_jusqua or 0) <= t else "retour à Solo pendant la grâce"
            for f in (await s.execute(select(Facture).where(Facture.espace_id == e.id, Facture.etat == "a_regler"))).scalars():
                f.etat, f.annulee_le, f.motif = "annulee", t, "non réglée : l'espace est revenu à Solo (rien n'est dû)"
            if (e.avis_formule or {}).get("genre") in ("changement_programme", "impaye"):
                e.avis_formule = {"genre": "impaye_solo", "at": t, "de": "equipe", "vers": "solo"}
            e.periode_payee_jusqua = None
            await journal.inscrire(s, e.id, "facturation.abonnement_termine", {"motif": ab.fin_motif})
            faits.append({"espace": e.slug, "evenement": "abonnement_termine"})
        await s.commit()

    # Paiements en attente : revérifiés (au plus une fois par minute chacun, pendant deux jours).
    async with fabrique()() as s:
        q = select(Paiement.id).where(
            Paiement.etat == "en_attente",
            Paiement.prestataire.in_(tuple(PAR_NOM)),
            Paiement.cree_le >= t - 2 * JOUR,
            Paiement.cree_le <= t - (30 if reel else 0),
            (Paiement.verifie_le.is_(None)) | (Paiement.verifie_le <= t - 60),
        )
        attente = list((await s.execute(q.limit(20))).scalars().all())
    for pid in attente:
        async with fabrique()() as s:
            p = await s.get(Paiement, pid)
            if not PAR_NOM[p.prestataire].disponible() or not (p.reference or p.intention):
                continue
        r = await constater(pid, "boucle", t)
        if r and r["etat"] != "en_attente":
            faits.append({"evenement": "paiement_revérifié", "etat": r["etat"]})
    return faits


# ── Vue de la console ──────────────────────────────────────────────────────
async def vue(s: AsyncSession, e: Espace, gestionnaire: bool) -> dict:
    await plateforme.lire(s)
    t = maintenant()
    ab = await _abonnement(s, e.id)
    factures = (
        (await s.execute(select(Facture).where(Facture.espace_id == e.id, Facture.numero.is_not(None)).order_by(Facture.emise_le.desc()).limit(50))).scalars().all()
    )
    paiements = (await s.execute(select(Paiement).where(Paiement.espace_id == e.id).order_by(Paiement.cree_le.desc()).limit(10))).scalars().all()
    actifs = await membres_actifs(s, e.id)
    a_regler = next((f for f in factures if f.etat == "a_regler"), None)
    estimation = None
    if ab and ab.etat in ("actif", "impaye") and ab.periode_fin > t:
        prochaine = [ligne_base(len(actifs), ab.devise, ab.cycle, ab.periode_fin, ajouter_cycle(ab.periode_fin, ab.cycle)), *await lignes_prorata(s, ab)]
        estimation = {"le": ab.periode_fin, "membres": len(actifs), "total": sum(x["montant"] for x in prochaine), "devise": ab.devise, "lignes": prochaine}
    em = emetteur()
    return {
        "gestionnaire": gestionnaire,
        "moyens": disponibilites(),
        "prix": {"EUR": {c: prix("EUR", c) for c in CYCLES}, "GNF": {c: prix("GNF", c) or None for c in CYCLES}},
        "membres_actifs": len(actifs),
        "passage_possible": e.formule == "solo" or e.formule_origine == "essai",
        "grace_j": reglages().facture_grace_j,
        "abonnement": None
        if ab is None
        else {
            "etat": ab.etat,
            "cycle": ab.cycle,
            "devise": ab.devise,
            "moyen": ab.moyen,
            "periode_debut": ab.periode_debut,
            "periode_fin": ab.periode_fin,
            "grace_jusqua": ab.grace_jusqua,
            "carte_enregistree": bool(ab.stripe_moyen),
            "fin_motif": ab.fin_motif,
        },
        "prochaine_echeance": estimation,
        "a_regler": resume_facture(a_regler) if a_regler else None,
        "factures": [resume_facture(f) for f in factures],
        "paiements": [resume_paiement(p) for p in paiements],
        "emetteur_configure": em["configure"],
        "contact": em["contact"] or None,
    }


def _ligne_html(x: dict, devise: str) -> str:
    q = x.get("quantite", 1)
    return (
        f"<tr><td>{html.escape(x['libelle'])}</td><td class=n>{q}</td><td class=n>{montant_fr(x['unitaire'], devise)}</td>"
        f"<td class=n>{montant_fr(x['montant'], devise)}</td></tr>"
    )


def document(f: Facture, paiements: list[Paiement]) -> str:
    """Facture imprimable (HTML autonome, sans ressource extérieure). Émetteur vide : dit en clair, rien d'inventé."""
    em = f.emetteur or emetteur()
    cl = f.client or {}
    esc = html.escape
    if em.get("configure"):
        bloc_em = f"<b>{esc(em['nom'])}</b><br>{esc(em['adresse']).replace(chr(10), '<br>')}<br>N° fiscal : {esc(em['numero_fiscal'])}" + (
            f"<br>{esc(em['contact'])}" if em.get("contact") else ""
        )
    else:
        manque = [n for k, n in (("nom", "raison sociale"), ("adresse", "adresse"), ("numero_fiscal", "numéro fiscal")) if not em.get(k)]
        bloc_em = (
            "<b class=alerte>Émetteur non configuré</b><br>Les mentions légales de l'émetteur ne sont pas renseignées sur ce serveur central "
            f"({esc(', '.join(manque))}). Cette facture n'en porte donc aucune."
            + (f"<br>{esc(em['nom'])}" if em.get("nom") else "")
            + (f"<br>{esc(em['adresse'])}" if em.get("adresse") else "")
        )
    etat = {
        "payee": f"Payée le {date_fr(f.payee_le)}" if f.payee_le else "Payée",
        "a_regler": "À régler",
        "annulee": f"Annulée le {date_fr(f.annulee_le)} : {f.motif}" if f.annulee_le else "Annulée",
    }.get(f.etat, f.etat)
    reglements = "".join(
        f"<li>{esc(LIBELLES_MOYEN.get(p.moyen, p.moyen))} · {esc(p.prestataire)} · {montant_fr(p.montant, p.devise)} · {date_fr(p.maj_le)}"
        + (f" · référence {esc(p.reference)}" if p.reference else "")
        + "</li>"
        for p in paiements
        if p.etat == "valide"
    )
    periode = f"du {date_fr(f.periode_debut)} au {date_fr(f.periode_fin)}" if f.periode_debut and f.periode_fin else "—"
    lignes = "".join(_ligne_html(x, f.devise) for x in f.lignes)
    formule = "Équipe" if f.formule == "equipe" else esc(f.formule)
    monnaie = "euros" if f.devise == "EUR" else "francs guinéens"
    pied = "" if em.get("configure") else " Mentions fiscales de l'émetteur : non configurées."
    return f"""<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Facture {esc(f.numero or "")} · Kantama</title>
<style>
:root {{ color-scheme: light; }}
body {{ margin: 0; background: #F4F4F5; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: #18181B; }}
main {{ max-width: 780px; margin: 24px auto; padding: 40px 44px; background: #FFF; border: 1px solid #E4E4E7; border-radius: 8px; }}
h1 {{ margin: 0 0 4px; font-size: 22px; letter-spacing: -.01em; }}
.t3 {{ color: #71717A; }}
.haut {{ display: flex; justify-content: space-between; gap: 24px; margin-bottom: 28px; }}
.parties {{ display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 28px; }}
.parties > div {{ padding: 14px 16px; border: 1px solid #E4E4E7; border-radius: 6px; }}
.lb {{ display: block; margin-bottom: 6px; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: #71717A; }}
.alerte {{ color: #B45309; }}
table {{ width: 100%; border-collapse: collapse; margin-bottom: 16px; }}
th, td {{ padding: 8px 6px; border-bottom: 1px solid #E4E4E7; text-align: left; vertical-align: top; }}
th {{ font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: #71717A; font-weight: 500; }}
.n {{ text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }}
.total td {{ border-bottom: 0; font-weight: 600; font-size: 15px; }}
.etat {{ display: inline-block; padding: 2px 10px; border: 1px solid #D4D4D8; border-radius: 99px; font-size: 12px; }}
.pied {{ margin-top: 28px; font-size: 12px; color: #71717A; }}
button {{ font: inherit; padding: 6px 14px; border: 1px solid #D4D4D8; border-radius: 6px; background: #FFF; cursor: pointer; }}
@media print {{ body {{ background: #FFF; }} main {{ margin: 0; border: 0; padding: 0; }} .imprimer {{ display: none; }} }}
@media (max-width: 640px) {{ main {{ margin: 0; padding: 20px 16px; border-radius: 0; }} .parties, .haut {{ display: block; }}
  .parties > div {{ margin-bottom: 12px; }} }}
</style></head>
<body><main>
<div class="haut"><div><h1>Facture {esc(f.numero or "(brouillon)")}</h1>
<div class="t3">Émise le {date_fr(f.emise_le) if f.emise_le else "—"} · Kantama, formule {formule} ({LIBELLES_CYCLE.get(f.cycle, f.cycle)})</div></div>
<div><span class="etat" data-etat="{esc(f.etat)}">{esc(etat)}</span> <button class="imprimer" type="button" onclick="window.print()">Imprimer</button></div></div>
<div class="parties"><div><span class="lb">Émetteur</span>{bloc_em}</div>
<div><span class="lb">Client</span><b>{esc(cl.get("espace") or "")}</b><br>Espace « {esc(cl.get("adresse") or "")} »<br>
{esc(cl.get("titulaire") or "")}<br>{esc(cl.get("email") or "")}</div></div>
<p><span class="lb">Période</span>{periode}</p>
<table><thead><tr><th>Désignation</th><th class=n>Qté</th><th class=n>Prix unitaire</th><th class=n>Montant</th></tr></thead>
<tbody>{lignes}</tbody>
<tfoot><tr class="total"><td colspan="3">Total ({esc(f.devise)})</td><td class="n">{montant_fr(f.total, f.devise)}</td></tr></tfoot></table>
<p class="t3">Facturé au nombre de membres actifs le jour de l'échéance ; un membre ajouté en cours de période est compté
au prorata des jours restants, sur la facture suivante.</p>
{f'<p><span class="lb">Règlement</span></p><ul>{reglements}</ul>' if reglements else ""}
<p class="pied">Facture générée par le serveur central Kantama. Montants en {monnaie}.{pied}</p>
</main></body></html>"""
