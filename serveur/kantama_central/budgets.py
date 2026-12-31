"""Budgets de coûts (lot M, docs/protocole-central-agent.md §51, décisions D282 et suivantes) — Équipe, Entreprise.

Un budget est MENSUEL et tient dans UNE devise : pour tout l'espace, un projet, une plateforme, ou une plateforme d'un
projet. Il compte les coûts du lot 6 tels qu'ils sont connus (lus par l'agent dans l'API de facturation, ou saisis) :
  - seuls les coûts de SA devise y comptent ; ceux d'une autre devise (ou sans devise : GitHub) sont listés à part,
    jamais convertis (aucun taux de change, ni inventé ni réglé) ;
  - seuils réglables (50, 80, 100 % par défaut) : chaque seuil franchi dans le mois ouvre une alerte (moteur du lot 5 :
    push, webhook) une seule fois ; au-delà de 100 %, gravité « panne » (donc SMS du lot H aux membres qui l'ont choisi)
    seulement si le gestionnaire l'a demandé pour ce budget ;
  - projection de fin de mois LINÉAIRE sur les relevés réels, donnée avec sa méthode ; indisponible plutôt qu'inventée ;
  - anomalie : un coût lu par API qui bondit d'un jour à l'autre (hausse du jour ≥ facteur × moyenne des jours
    précédents), constat chiffré, jamais une estimation.

Un budget n'ordonne JAMAIS rien et ne bloque rien : ni la préparation, ni la signature, ni l'exécution d'un ordre (le
central ne peut pas prouver un dépassement à l'agent ; D284). Il avertit dans le tiroir d'une action qui coûte, et
propose des économies sous forme d'ordres à préparer puis à signer (retirer une prévisualisation, mettre en pause).
"""

from __future__ import annotations

import calendar
import csv
import io
import re
import time
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import connecteurs, cycle, equipe, formules, journal, surveillance, webhooks
from .auth import Courant, courant
from .config import reglages
from .crypto import identifiant, maintenant
from .db import fabrique, session
from .modeles import Agent, Alerte, Budget, CoutJour, CoutReleve, CoutSaisi, Espace, Ordre, Projet

r = APIRouter(prefix="/v1", tags=["budgets"])

FORMAT_RAPPORT = "kantama/couts-mois/v1"
PLATEFORMES = (*connecteurs.FOURNISSEURS, "serveur", "autre")
SEUILS_DEFAUT = [50, 80, 100]
SEUILS_MAX = 5
BUDGETS_MAX = 50
HISTORIQUE_MOIS = 6
ETATS_GARDES = 24  # mois gardés dans `etats`
JOUR = 86400
DEFAUTS = {"anomalie_facteur": "3", "anomalie_jours": 7}
BORNES = {"anomalie_facteur": ("1.5", "20"), "anomalie_jours": (3, 28)}
ANOMALIE_BASE_MIN = 3  # jours de comparaison connus, au moins
RE_MOIS = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
RE_MONTANT = re.compile(r"^\d{1,12}([.,]\d{1,2})?$")
RE_DEVISE = re.compile(r"^[A-Z]{3}$")
RE_FACTEUR = re.compile(r"^\d{1,2}([.,]\d)?$")
# Actions qui peuvent coûter : le tiroir avertit (sans rien bloquer) quand un budget qui les couvre est dépassé. Jamais un
# geste de secours (politiques.SECOURS) : il n'est ni averti, ni retardé.
ACTIONS_QUI_COUTENT = {
    "core.preview.deploy": "serveur",
    "core.vercel.redeploy": "vercel",
    "core.vercel.promote": "vercel",
    "core.github.dispatch": "github",
    "core.github.rerun": "github",
    "core.hetzner.snapshot": "hetzner",  # lot N5 : un snapshot est facturé selon sa taille
}
METHODE = (
    "Projection linéaire sur les relevés réels : chaque coût lu par API est prolongé au rythme constaté depuis le début du "
    "mois (montant relevé × durée du mois ÷ temps écoulé au relevé) ; un coût fixe saisi compte pour son montant. Aucune "
    "projection avant un jour entier couvert par un relevé. Ce n'est ni une facture ni une promesse."
)


# ── Mois, montants ────────────────────────────────────────────────────────────
def mois_de(t: int) -> str:
    return time.strftime("%Y-%m", time.gmtime(t))


def jour_de(t: int) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(t))


def bornes_mois(mois: str) -> tuple[int, int]:
    a, m = int(mois[:4]), int(mois[5:])
    a2, m2 = (a, m + 1) if m < 12 else (a + 1, 1)
    return calendar.timegm((a, m, 1, 0, 0, 0)), calendar.timegm((a2, m2, 1, 0, 0, 0))


def mois_precedents(fin: str, n: int) -> list[str]:
    a, m = int(fin[:4]), int(fin[5:])
    sortie = []
    for _ in range(n):
        sortie.append(f"{a:04d}-{m:02d}")
        a, m = (a, m - 1) if m > 1 else (a - 1, 12)
    return sortie[::-1]


def deux(d: Decimal) -> Decimal:
    return d.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def texte(d: Decimal) -> str:
    return format(deux(d), "f")


def pourcent(part: Decimal, tout: Decimal) -> str:
    return format((part * 100 / tout).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP), "f") if tout > 0 else "0.0"


# ── Coûts d'un mois (lot 6), tels qu'ils sont connus ───────────────────────────
async def lignes_du_mois(s: AsyncSession, espace_id: str, mois: str, t: int) -> list[dict]:
    """Chaque coût du mois avec sa source : lu par API (dernier relevé) ou saisi (montant fixe, jamais au-delà du mois en
    cours). Montants exacts (Decimal) ; aucune conversion."""
    if mois > mois_de(t):
        return []
    sortie: list[dict] = []
    for x in (await s.execute(select(CoutReleve).where(CoutReleve.espace_id == espace_id, CoutReleve.mois == mois))).scalars().all():
        sortie.append(
            {
                "projet": x.projet,
                "plateforme": x.fournisseur,
                "connecteur": x.connecteur,
                "libelle": x.connecteur,
                "source": "api",
                "devise": x.devise,
                "montant": x.montant,
                "releve_le": x.releve_le,
            }
        )
    q = select(CoutSaisi).where(CoutSaisi.espace_id == espace_id, CoutSaisi.depuis <= mois)
    for x in (await s.execute(q.order_by(CoutSaisi.cree_le))).scalars().all():
        if x.jusqua is None or x.jusqua >= mois:
            sortie.append(
                {
                    "projet": x.projet,
                    "plateforme": x.plateforme,
                    "connecteur": None,
                    "libelle": x.libelle,
                    "source": "saisi",
                    "devise": x.devise,
                    "montant": x.montant,
                    "releve_le": None,
                }
            )
    return sorted(sortie, key=lambda li: (li["projet"], li["plateforme"], li["source"], li["libelle"], li["devise"]))


def dans_portee(b: Budget, ligne: dict) -> bool:
    return (b.projet is None or ligne["projet"] == b.projet) and (b.plateforme is None or ligne["plateforme"] == b.plateforme)


def projection(lignes: list[dict], mois: str, t: int) -> dict:
    """Fin de mois au rythme constaté, sur les seules lignes données (une devise). Exacte et refaisable à la main :
    coût fixe saisi = son montant ; coût lu par API = montant × (fin − début) ÷ (relevé − début)."""
    debut, fin = bornes_mois(mois)
    duree = fin - debut
    if t >= fin:
        total = sum((li["montant"] for li in lignes), Decimal(0))
        return {
            "disponible": True,
            "montant": texte(total),
            "mois_termine": True,
            "fixes": None,
            "lignes": [],
            "methode": "Mois terminé : montant constaté, sans projection.",
        }
    fixes = sum((li["montant"] for li in lignes if li["source"] == "saisi"), Decimal(0))
    total, parts = fixes, []
    for li in lignes:
        if li["source"] != "api":
            continue
        ecoule = min(max(int(li["releve_le"] or debut), debut), fin) - debut
        if ecoule < JOUR:
            return {
                "disponible": False,
                "raison": f"le relevé de {li['projet']} · {li['libelle']} couvre moins d'un jour du mois : pas de projection",
                "methode": METHODE,
            }
        projete = li["montant"] * duree / ecoule
        total += projete
        parts.append(
            {
                "projet": li["projet"],
                "libelle": li["libelle"],
                "montant": texte(li["montant"]),
                "releve_le": li["releve_le"],
                "jours_ecoules": format((Decimal(ecoule) / JOUR).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP), "f"),
                "jours_mois": duree // JOUR,
                "projete": texte(projete),
            }
        )
    return {"disponible": True, "montant": texte(total), "mois_termine": False, "fixes": texte(fixes), "lignes": parts, "methode": METHODE}


def etat_budget(b: Budget, lignes: list[dict], mois: str, t: int) -> dict:
    """Ce que le budget constate pour ce mois (fonction pure : mêmes entrées, même résultat)."""
    portee = [li for li in lignes if dans_portee(b, li)]
    comptees = [li for li in portee if li["devise"] == b.devise]
    hors: dict[str, Decimal] = {}
    for li in portee:
        if li["devise"] != b.devise:
            hors[li["devise"]] = hors.get(li["devise"], Decimal(0)) + li["montant"]
    consomme = deux(sum((li["montant"] for li in comptees), Decimal(0)))
    montant = Decimal(b.montant)
    proj = projection(comptees, mois, t)
    if proj.get("disponible"):
        proj["pct"] = pourcent(Decimal(proj["montant"]), montant)
        proj["depasse"] = Decimal(proj["montant"]) > montant
    return {
        "mois": mois,
        "montant": texte(montant),
        "devise": b.devise,
        "consomme": texte(consomme),
        "reste": texte(montant - consomme),
        "pct": pourcent(consomme, montant),
        "franchis": [x for x in sorted(b.seuils or SEUILS_DEFAUT) if consomme * 100 >= montant * x],
        "projection": proj,
        "lignes": [{k: (texte(v) if k == "montant" else v) for k, v in li.items()} for li in comptees],
        "hors_devise": [{"devise": d, "montant": texte(v), "libelle": d or "devise non fournie"} for d, v in sorted(hors.items())],
    }


# ── Évaluation : seuils franchis, alertes ───────────────────────────────────────
def _titre(b: Budget, seuil: int) -> str:
    return f"Budget « {b.libelle} » dépassé" if seuil >= 100 else f"Budget « {b.libelle} » : {seuil} % atteints"


async def _alertes_actives(s: AsyncSession, espace_id: str, prefixe: str) -> list[Alerte]:
    q = select(Alerte).where(Alerte.espace_id == espace_id, Alerte.cle.startswith(prefixe, autoescape=True), Alerte.etat.in_(surveillance.ACTIVES))
    return list((await s.execute(q)).scalars().all())


async def evaluer_budget(s: AsyncSession, effets: surveillance.Effets, b: Budget, lignes: list[dict], mois: str, t: int) -> list[int]:
    """Un seuil franchi pour la première fois dans le mois ouvre UNE alerte (le plus haut des nouveaux) et ferme celles des
    seuils plus bas ; les alertes d'un mois passé se ferment (« mois terminé »). Renvoie les seuils nouvellement franchis."""
    et = etat_budget(b, lignes, mois, t)
    etats = dict(b.etats or {})
    avant = etats.get(mois) or {}
    deja = {int(x) for x in avant.get("franchis") or []}
    nouveaux = [x for x in et["franchis"] if x not in deja]
    for a in await _alertes_actives(s, b.espace_id, f"budget:{b.id}:"):
        if not a.cle.startswith(f"budget:{b.id}:{mois}:"):
            await surveillance.resoudre(s, effets, b.espace_id, a.cle, "mois_termine")
        elif int(a.cle.rsplit(":", 1)[1]) not in et["franchis"]:
            await surveillance.resoudre(s, effets, b.espace_id, a.cle, "sous_le_seuil")  # coût retiré, budget relevé
    if nouveaux:
        haut = max(nouveaux)
        for x in nouveaux:
            await journal.inscrire(
                s,
                b.espace_id,
                "budget.seuil",
                {
                    "budget": b.id,
                    "libelle": b.libelle,
                    "mois": mois,
                    "seuil": x,
                    "consomme": et["consomme"],
                    "montant": et["montant"],
                    "devise": b.devise,
                    "pct": et["pct"],
                },
            )
        for x in sorted(deja | set(nouveaux)):
            if x < haut:
                await surveillance.resoudre(s, effets, b.espace_id, f"budget:{b.id}:{mois}:{x}", "seuil_suivant")
        proj = et["projection"]
        suite = f" Au rythme actuel : {proj['montant']} {b.devise} en fin de mois (projection)." if proj.get("disponible") and not proj.get("mois_termine") else ""
        await surveillance.ouvrir(
            s,
            effets,
            b.espace_id,
            f"budget:{b.id}:{mois}:{haut}",
            "budget",
            b.projet,
            _titre(b, haut),
            f"{et['consomme']} {b.devise} sur {et['montant']} {b.devise} en {mois} ({et['pct']} %).{suite} Rien n'est bloqué : un budget avertit seulement.",
            "panne" if haut >= 100 and b.panne_au_depassement else "alerte",
            {"budget": b.id, "mois": mois, "seuil": haut, "pct": et["pct"], "consomme": et["consomme"], "montant": et["montant"], "devise": b.devise},
        )
    etats[mois] = {
        "montant": et["montant"],
        "devise": b.devise,
        "consomme": et["consomme"],
        "pct": et["pct"],
        "franchis": sorted(deja | set(nouveaux)),
        "projection": et["projection"].get("montant") if et["projection"].get("disponible") else None,
        "maj_le": t,
    }
    b.etats = {m: etats[m] for m in sorted(etats)[-ETATS_GARDES:]}
    return nouveaux


async def evaluer_espace(s: AsyncSession, effets: surveillance.Effets, espace_id: str, t: int) -> list[dict]:
    """Réévalue les budgets d'un espace (après un relevé, une saisie, une modification). Un budget figé par un retour de
    formule (règle commune 4) continue d'avertir : on peut seulement le retirer."""
    budgets = (await s.execute(select(Budget).where(Budget.espace_id == espace_id).order_by(Budget.cree_le))).scalars().all()
    if not budgets:
        return []
    e = await s.get(Espace, espace_id)
    if e is None or cycle.resilie(e):
        return []
    mois = mois_de(t)
    lignes = await lignes_du_mois(s, espace_id, mois, t)
    faits = []
    for b in budgets:
        nouveaux = await evaluer_budget(s, effets, b, lignes, mois, t)
        if nouveaux:
            faits.append({"budget": b.id, "mois": mois, "seuils": nouveaux})
    return faits


# ── Anomalies : un coût qui bondit d'un jour à l'autre ─────────────────────────
def reglages_de(e: Espace) -> dict:
    v = {**DEFAUTS, **{k: x for k, x in (e.budgets or {}).items() if k in DEFAUTS}}
    return {"anomalie_facteur": str(v["anomalie_facteur"]), "anomalie_jours": int(v["anomalie_jours"])}


def hausses_par_jour(jours: dict[str, Decimal]) -> dict[str, Decimal]:
    """Hausse de chaque jour = dernier relevé du jour − dernier relevé de la veille (même mois) ; le 1er du mois, le
    cumul part de zéro. Un jour sans relevé la veille n'a pas de hausse connue (rien n'est interpolé)."""
    sortie = {}
    for j, montant in jours.items():
        veille = jour_de(calendar.timegm(time.strptime(j, "%Y-%m-%d")) - JOUR)
        if j.endswith("-01"):
            sortie[j] = montant
        elif veille in jours and veille[:7] == j[:7]:
            sortie[j] = montant - jours[veille]
    return sortie


def anomalie(jours: dict[str, Decimal], jour: str, facteur: Decimal, n: int) -> dict | None:
    """Constat chiffré pour `jour` (un jour TERMINÉ) : hausse ≥ facteur × moyenne des hausses connues des n jours
    précédents (au moins 3 connues, moyenne strictement positive). Sinon None."""
    h = hausses_par_jour(jours)
    if jour not in h:
        return None
    t0 = calendar.timegm(time.strptime(jour, "%Y-%m-%d"))
    base = [h[d] for d in (jour_de(t0 - k * JOUR) for k in range(1, n + 1)) if d in h]
    if len(base) < ANOMALIE_BASE_MIN:
        return None
    moyenne = sum(base, Decimal(0)) / len(base)
    if moyenne <= 0 or h[jour] < facteur * moyenne:
        return None
    return {
        "jour": jour,
        "hausse": texte(h[jour]),
        "moyenne": texte(moyenne),
        "jours_base": len(base),
        "facteur": format((h[jour] / moyenne).quantize(Decimal("0.1")), "f"),
    }


async def anomalies_espace(s: AsyncSession, effets: surveillance.Effets, e: Espace, t: int) -> list[dict]:
    """Regarde la VEILLE (jour terminé) de chaque coût lu par API ; une anomalie n'est signalée qu'une fois."""
    rg = reglages_de(e)
    facteur, n = Decimal(rg["anomalie_facteur"]), rg["anomalie_jours"]
    hier = jour_de(t - JOUR)
    q = select(CoutJour).where(CoutJour.espace_id == e.id, CoutJour.jour >= jour_de(t - (n + 2) * JOUR), CoutJour.jour <= hier)
    series: dict[tuple, dict[str, Decimal]] = {}
    fournisseurs: dict[tuple, str] = {}
    for x in (await s.execute(q)).scalars().all():
        series.setdefault((x.projet, x.connecteur, x.devise), {})[x.jour] = x.montant
        fournisseurs[(x.projet, x.connecteur, x.devise)] = x.fournisseur
    faits = []
    for (projet, cn, devise), jours in sorted(series.items()):
        a = anomalie(jours, hier, facteur, n)
        if a is None:
            continue
        cle = f"anomalie:{projet}:{cn}:{devise}:{hier}"
        if (await s.execute(select(Alerte.id).where(Alerte.espace_id == e.id, Alerte.cle == cle).limit(1))).scalar_one_or_none():
            continue  # déjà signalée (même résolue à la main)
        unite = devise or "(devise non fournie)"
        donnees = {"projet": projet, "connecteur": cn, "plateforme": fournisseurs[(projet, cn, devise)], "devise": devise, **a}
        await surveillance.ouvrir(
            s,
            effets,
            e.id,
            cle,
            "anomalie_cout",
            projet,
            f"Coût en forte hausse · {projet} · {cn}",
            f"Le {hier} : +{a['hausse']} {unite} en un jour, contre {a['moyenne']} {unite} par jour en moyenne sur les {a['jours_base']} jours "
            f"précédents (×{a['facteur']}, seuil ×{rg['anomalie_facteur']}). Relevés de l'API de facturation, sans estimation.",
            "alerte",
            donnees,
        )
        await journal.inscrire(s, e.id, "budget.anomalie", donnees)
        faits.append(donnees)
    return faits


async def evaluer(t: int | None = None, espaces: list[str] | None = None) -> list[dict]:
    """Passe de la boucle du central (et de `outils/espace.py budgets --a`, horloge injectée) : budgets de chaque espace
    (changement de mois), anomalies de la veille (espaces qui ont le droit)."""
    t = maintenant() if t is None else t
    faits: list[dict] = []
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        avec_budgets = set((await s.execute(select(Budget.espace_id).distinct())).scalars().all())
        for e in (await s.execute(select(Espace).where(Espace.resilie_le.is_(None)))).scalars().all():
            if espaces and e.slug not in espaces:
                continue
            if e.id in avec_budgets:
                faits += [{"espace": e.slug, **x} for x in await evaluer_espace(s, effets, e.id, t)]
            if formules.droits(e).budgets_couts:
                faits += [{"espace": e.slug, "anomalie": x} for x in await anomalies_espace(s, effets, e, t)]
        await s.commit()
    if effets:
        webhooks.notifier(effets)
    return faits


_derniere_passe = 0


async def passe() -> None:
    """Appelée à chaque tour de la boucle de surveillance : au plus une passe toutes les `budgets_s` secondes."""
    global _derniere_passe
    p = reglages().budgets_s
    t = maintenant()
    if p <= 0 or t - _derniere_passe < p:
        return
    _derniere_passe = t
    await evaluer(t)


async def purger(t: int | None = None) -> None:
    t = maintenant() if t is None else t
    async with fabrique()() as s:
        from sqlalchemy import delete

        await s.execute(delete(CoutJour).where(CoutJour.jour < jour_de(t - 92 * JOUR)))
        await s.commit()


async def jauge(s: AsyncSession, espace_id: str, t: int) -> dict[str, dict]:
    """Vue d'ensemble : pour chaque projet qui a un budget de projet entier, ce que la dernière évaluation du mois a constaté."""
    mois = mois_de(t)
    q = select(Budget).where(Budget.espace_id == espace_id, Budget.projet.is_not(None), Budget.plateforme.is_(None))
    sortie = {}
    for b in (await s.execute(q)).scalars().all():
        et = (b.etats or {}).get(mois) or {}
        sortie[b.projet] = {
            "id": b.id,
            "libelle": b.libelle,
            "devise": b.devise,
            "montant": et.get("montant") or texte(Decimal(b.montant)),
            "consomme": et.get("consomme"),
            "pct": et.get("pct"),
            "franchis": et.get("franchis") or [],
            "projection": et.get("projection"),
            "seuils": sorted(b.seuils or SEUILS_DEFAUT),
        }
    return sortie


# ── Avertissement dans le tiroir, suggestions d'économie ────────────────────────
async def avertissement(s: AsyncSession, o: Ordre) -> dict | None:
    """Un budget DÉPASSÉ ce mois-ci couvre ce projet et cette action peut coûter : le tiroir le dit. Rien n'est bloqué ni
    ajouté aux octets signés (D284) ; un geste de secours n'est jamais concerné."""
    plateforme = ACTIONS_QUI_COUTENT.get(o.action)
    if plateforme is None:
        return None
    mois = mois_de(maintenant())
    q = select(Budget).where(Budget.espace_id == o.espace_id).order_by(Budget.cree_le)
    for b in (await s.execute(q)).scalars().all():
        if b.projet not in (None, o.projet) or b.plateforme not in (None, plateforme):
            continue
        et = (b.etats or {}).get(mois) or {}
        if 100 in (et.get("franchis") or []):
            return {
                "budget": b.id,
                "libelle": b.libelle,
                "pct": et.get("pct"),
                "consomme": et.get("consomme"),
                "montant": et.get("montant"),
                "devise": b.devise,
                "message": f"Budget « {b.libelle} » dépassé ce mois-ci ({et.get('consomme')} {b.devise} sur {et.get('montant')} {b.devise}). "
                "Cette action peut coûter ; rien n'est bloqué, vous décidez.",
            }
    return None


async def suggestions(s: AsyncSession, espace_id: str, b: Budget) -> list[dict]:
    """Économies possibles, à PRÉPARER puis signer (jamais automatiques) : retirer une prévisualisation en ligne, mettre
    un projet en pause. La console prépare l'ordre par la route habituelle ; il n'est transmis qu'une fois signé."""
    from .routes_ordres import _declarations

    q = select(Projet).where(Projet.espace_id == espace_id, Projet.retire_le.is_(None), Projet.agent_id.is_not(None))
    if b.projet is not None:
        q = q.where(Projet.nom == b.projet)
    sortie: list[dict] = []
    for p in (await s.execute(q.order_by(Projet.nom))).scalars().all():
        a = await s.get(Agent, p.agent_id)
        if a is None or a.statut != "approved":
            continue
        ids = {d["id"] if isinstance(d, dict) else d for d in _declarations(p)}
        if b.plateforme in (None, "serveur") and "core.preview.remove" in ids:
            for pv in (a.inventaire or {}).get("previews") or []:
                if not isinstance(pv, dict):
                    continue
                for en_ligne in pv.get("online") or []:
                    if isinstance(en_ligne, dict) and en_ligne.get("branch"):
                        sortie.append(
                            {
                                "genre": "previsualisation",
                                "projet": p.nom,
                                "env": str(pv.get("env", "")),
                                "action": "core.preview.remove",
                                "params": {"service": str(pv.get("service", "")), "branch": str(en_ligne["branch"])},
                                "libelle": f"Retirer la prévisualisation {en_ligne['branch']} ({p.nom} · {pv.get('service', '')})",
                            }
                        )
        if "core.project.pause" in ids and not p.en_pause:
            envs = p.environnements or []
            env = next((x for x in envs if x.startswith("prod")), envs[0] if envs else "")
            sortie.append(
                {
                    "genre": "pause",
                    "projet": p.nom,
                    "env": env,
                    "action": "core.project.pause",
                    "params": {},
                    "libelle": f"Mettre {p.nom} en pause : plus aucun déploiement tant qu'il l'est (ce qui tourne continue et coûte encore)",
                }
            )
    return sortie[:20]


# ── Routes ─────────────────────────────────────────────────────────────────────
class SaisieBudget(BaseModel):
    # Aucun champ en plus : un « taux » de change, en particulier, est refusé (422) — rien n'est jamais converti (D283).
    model_config = ConfigDict(extra="forbid")
    libelle: str = Field(max_length=80)
    projet: str | None = Field(default=None, max_length=64)
    plateforme: str | None = Field(default=None, max_length=24)
    montant: str = Field(max_length=16, description="montant mensuel, « 500 » ou « 499,90 »")
    devise: str = Field(max_length=8, description="code ISO 4217, celle des coûts à compter")
    seuils: list[int] | None = Field(default=None, max_length=SEUILS_MAX)
    panne_au_depassement: bool = False


class Reglages(BaseModel):
    model_config = ConfigDict(extra="forbid")
    anomalie_facteur: str | None = Field(default=None, max_length=5)
    anomalie_jours: int | None = None


def refus_formule(e: Espace) -> HTTPException:
    d = formules.droits(e)
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "budgets_couts",
            "formule": d.nom,
            "message": f"Les budgets de coûts viennent avec Équipe (formule actuelle : {d.libelle}). Les coûts restent lisibles ; un budget existant se retire.",
        },
    )


def _vue_budget(b: Budget, et: dict, historique: list[dict], sugg: list[dict]) -> dict:
    return {
        "id": b.id,
        "libelle": b.libelle,
        "projet": b.projet,
        "plateforme": b.plateforme,
        "montant": texte(Decimal(b.montant)),
        "devise": b.devise,
        "seuils": sorted(b.seuils or SEUILS_DEFAUT),
        "panne_au_depassement": b.panne_au_depassement,
        "cree_le": b.cree_le,
        "modifie_le": b.modifie_le,
        "etat": et,
        "historique": historique,
        "suggestions": sugg,
    }


def _historique(b: Budget, par_mois: dict[str, list[dict]], courant_: str) -> list[dict]:
    sortie = []
    for m, lignes in par_mois.items():
        portee = [li for li in lignes if dans_portee(b, li) and li["devise"] == b.devise]
        consomme = deux(sum((li["montant"] for li in portee), Decimal(0)))
        passe_ = (b.etats or {}).get(m) or {}
        # Le budget de ce mois-là : celui constaté alors, ou le montant actuel pour le mois en cours ; avant sa création, aucun.
        montant = Decimal(b.montant) if m == courant_ else Decimal(passe_["montant"]) if passe_.get("montant") else None
        sortie.append(
            {
                "mois": m,
                "consomme": texte(consomme),
                "montant": texte(montant) if montant is not None else None,
                "pct": pourcent(consomme, montant) if montant else None,
                "franchis": passe_.get("franchis") or [],
            }
        )
    return sortie


async def _espace(s: AsyncSession, c: Courant) -> Espace:
    e = await s.get(Espace, c.espace_id)
    assert e is not None
    return e


async def _vue(s: AsyncSession, c: Courant, mois: str | None = None) -> dict:
    e = await _espace(s, c)
    t = maintenant()
    courant_ = mois_de(t)
    mois = mois or courant_
    if not RE_MOIS.match(mois) or mois > courant_:
        raise HTTPException(422, "Mois attendu : AAAA-MM, pas après le mois en cours.")
    budgets = (await s.execute(select(Budget).where(Budget.espace_id == c.espace_id).order_by(Budget.cree_le))).scalars().all()
    lignes = await lignes_du_mois(s, c.espace_id, mois, t)
    fenetre = mois_precedents(mois, HISTORIQUE_MOIS)
    par_mois = {m: (lignes if m == mois else await lignes_du_mois(s, c.espace_id, m, t)) for m in fenetre} if budgets else {}
    vues = []
    for b in budgets:
        et = etat_budget(b, lignes, mois, t)
        vues.append(_vue_budget(b, et, _historique(b, par_mois, courant_), await suggestions(s, c.espace_id, b) if et["franchis"] and mois == courant_ else []))
    recentes = (
        (
            await s.execute(
                select(Alerte)
                .where(Alerte.espace_id == c.espace_id, Alerte.regle == "anomalie_cout", Alerte.ouverte_le >= t - 31 * JOUR)
                .order_by(Alerte.ouverte_le.desc())
            )
        )
        .scalars()
        .all()
    )
    projets = (await s.execute(select(Projet.nom).where(Projet.espace_id == c.espace_id, Projet.retire_le.is_(None)).order_by(Projet.nom))).scalars().all()
    d = formules.droits(e)
    return {
        "droit": d.budgets_couts,
        "formule": d.libelle,
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
        "lecture_seule": cycle.resilie(e),
        "mois": mois,
        "mois_courant": courant_,
        "mois_disponibles": mois_precedents(courant_, 12)[::-1],
        "reglages": reglages_de(e),
        "bornes": BORNES,
        "seuils_defaut": SEUILS_DEFAUT,
        "methode": METHODE,
        "budgets": vues,
        "anomalies": [surveillance.vue_alerte(a) for a in recentes[:20]],
        "projets": list(projets),
        "plateformes": list(PLATEFORMES),
        "devises": sorted({li["devise"] for li in lignes if li["devise"]}),
        "actions_qui_coutent": sorted(ACTIONS_QUI_COUTENT),
    }


@r.get("/budgets")
async def lire(mois: str | None = None, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await _vue(s, c, mois)


async def _valider(s: AsyncSession, c: Courant, x: SaisieBudget, b_id: str | None) -> dict:
    erreurs: dict[str, str] = {}
    libelle = " ".join(x.libelle.split())
    if not libelle:
        erreurs["libelle"] = "libellé obligatoire"
    projet = x.projet or None
    if projet is not None:
        p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == projet, Projet.retire_le.is_(None)))).scalar_one_or_none()
        if p is None:
            erreurs["projet"] = "projet inconnu dans cet espace"
    plateforme = x.plateforme or None
    if plateforme is not None and plateforme not in PLATEFORMES:
        erreurs["plateforme"] = "plateforme inconnue"
    montant = None
    if not RE_MONTANT.match(x.montant.strip()):
        erreurs["montant"] = "montant attendu : chiffres, deux décimales au plus (500 ou 499,90)"
    else:
        montant = Decimal(x.montant.strip().replace(",", "."))
        if montant <= 0:
            erreurs["montant"] = "un budget est un montant positif"
    if not RE_DEVISE.match(x.devise):
        erreurs["devise"] = "une seule devise, code ISO à trois lettres majuscules (EUR, USD, GNF) : rien n'est converti"
    seuils = sorted(set(x.seuils)) if x.seuils is not None else list(SEUILS_DEFAUT)
    if not seuils or any(not 1 <= v <= 200 for v in seuils) or len(seuils) != len(x.seuils or seuils):
        erreurs["seuils"] = "1 à 5 seuils distincts, de 1 à 200 %"
    if erreurs:
        raise HTTPException(422, {"champ": next(iter(erreurs)), "champs": erreurs, "message": " ; ".join(f"{k} : {v}" for k, v in erreurs.items())})
    meme = select(Budget.id).where(Budget.espace_id == c.espace_id)
    meme = meme.where(Budget.projet.is_(None) if projet is None else Budget.projet == projet)
    meme = meme.where(Budget.plateforme.is_(None) if plateforme is None else Budget.plateforme == plateforme)
    if b_id is not None:
        meme = meme.where(Budget.id != b_id)
    if (await s.execute(meme.limit(1))).scalar_one_or_none():
        raise HTTPException(409, {"code": "budget_existant", "message": "Un budget couvre déjà ce périmètre : modifiez-le plutôt."})
    return {
        "libelle": libelle,
        "projet": projet,
        "plateforme": plateforme,
        "montant": montant,
        "devise": x.devise,
        "seuils": seuils,
        "panne_au_depassement": x.panne_au_depassement,
    }


async def _apres(s: AsyncSession, c: Courant) -> dict:
    """Réévalue aussitôt (seuils, alertes), valide, puis notifie : la réponse montre l'état à jour."""
    effets: surveillance.Effets = []
    await evaluer_espace(s, effets, c.espace_id, maintenant())
    await s.commit()
    if effets:
        webhooks.notifier(effets)
    return await _vue(s, c)


async def _exiger_ecriture(s: AsyncSession, c: Courant) -> Espace:
    e = await _espace(s, c)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    return e


@r.post("/budgets", status_code=201)
async def creer(x: SaisieBudget, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await _exiger_ecriture(s, c)
    if not formules.droits(e).budgets_couts:
        raise refus_formule(e)
    v = await _valider(s, c, x, None)
    n = len((await s.execute(select(Budget.id).where(Budget.espace_id == c.espace_id))).scalars().all())
    if n >= BUDGETS_MAX:
        raise HTTPException(409, {"code": "budgets_max", "message": f"{BUDGETS_MAX} budgets au plus par espace."})
    t = maintenant()
    b = Budget(id=identifiant("bud"), espace_id=c.espace_id, etats={}, cree_par=c.utilisateur.id, cree_le=t, modifie_le=t, **v)
    s.add(b)
    await journal.inscrire(s, c.espace_id, "budget.cree", {"budget": b.id, **_journal(b), "par": c.utilisateur.id})
    await s.flush()
    return {"id": b.id, **(await _apres(s, c))}


def _journal(b: Budget) -> dict:
    return {
        "libelle": b.libelle,
        "projet": b.projet,
        "plateforme": b.plateforme,
        "montant": texte(Decimal(b.montant)),
        "devise": b.devise,
        "seuils": b.seuils,
        "panne_au_depassement": b.panne_au_depassement,
    }


async def _budget(s: AsyncSession, c: Courant, b_id: str) -> Budget:
    b = await s.get(Budget, b_id)
    if b is None or b.espace_id != c.espace_id:
        raise HTTPException(404, "Budget inconnu.")
    return b


@r.put("/budgets/reglages")
async def regler(x: Reglages, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await _exiger_ecriture(s, c)
    if not formules.droits(e).budgets_couts:
        raise refus_formule(e)
    v = reglages_de(e)
    if x.anomalie_facteur is not None:
        f = x.anomalie_facteur.strip().replace(",", ".")
        try:
            ok = bool(RE_FACTEUR.match(x.anomalie_facteur.strip())) and Decimal(BORNES["anomalie_facteur"][0]) <= Decimal(f) <= Decimal(BORNES["anomalie_facteur"][1])
        except InvalidOperation:
            ok = False
        if not ok:
            raise HTTPException(422, {"champ": "anomalie_facteur", "message": "facteur de 1,5 à 20 (une décimale au plus)"})
        v["anomalie_facteur"] = format(Decimal(f).normalize(), "f")
    if x.anomalie_jours is not None:
        if not BORNES["anomalie_jours"][0] <= x.anomalie_jours <= BORNES["anomalie_jours"][1]:
            raise HTTPException(422, {"champ": "anomalie_jours", "message": "de 3 à 28 jours de comparaison"})
        v["anomalie_jours"] = x.anomalie_jours
    e.budgets = v
    await journal.inscrire(s, c.espace_id, "budget.reglages", {**v, "par": c.utilisateur.id})
    return {"reglages": v}


@r.put("/budgets/{b_id}")
async def modifier(b_id: str, x: SaisieBudget, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await _exiger_ecriture(s, c)
    b = await _budget(s, c, b_id)
    if not formules.droits(e).budgets_couts:
        raise refus_formule(e)  # figé par un retour de formule : il se retire seulement (règle commune 4)
    v = await _valider(s, c, x, b.id)
    avant = _journal(b)
    for k, val in v.items():
        setattr(b, k, val)
    b.modifie_le = maintenant()
    # Montant, devise, seuils ou périmètre changés : les seuils du mois se rejugent contre le nouveau budget (une alerte
    # repartira si un seuil est de nouveau franchi) ; les alertes en cours de ce budget se ferment.
    mois = mois_de(b.modifie_le)
    etats = dict(b.etats or {})
    etats.pop(mois, None)
    b.etats = etats
    effets: surveillance.Effets = []
    for a in await _alertes_actives(s, c.espace_id, f"budget:{b.id}:"):
        await surveillance.resoudre(s, effets, c.espace_id, a.cle, "budget_modifie")
    await journal.inscrire(s, c.espace_id, "budget.modifie", {"budget": b.id, "avant": avant, **_journal(b), "par": c.utilisateur.id})
    await s.flush()
    if effets:
        await s.commit()
        webhooks.notifier(effets)
    return await _apres(s, c)


@r.delete("/budgets/{b_id}")
async def retirer(b_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await _exiger_ecriture(s, c)  # toujours permis, même hors formule (un budget figé se retire)
    b = await _budget(s, c, b_id)
    effets: surveillance.Effets = []
    for a in await _alertes_actives(s, c.espace_id, f"budget:{b.id}:"):
        await surveillance.resoudre(s, effets, c.espace_id, a.cle, "budget_retire")
    await journal.inscrire(s, c.espace_id, "budget.retire", {"budget": b.id, **_journal(b), "par": c.utilisateur.id})
    await s.delete(b)
    await s.commit()
    if effets:
        webhooks.notifier(effets)
    return await _vue(s, c)


# ── Rapport mensuel des coûts ──────────────────────────────────────────────────
async def rapport(s: AsyncSession, e: Espace, mois: str, t: int) -> dict:
    """Rapport `kantama/couts-mois/v1` : chaque coût du mois avec sa source, totaux par devise, budgets (constat,
    projection si le mois est en cours), seuils franchis et anomalies du mois. Lisible par toutes les formules."""
    lignes = await lignes_du_mois(s, e.id, mois, t)
    totaux: dict[str, Decimal] = {}
    for li in lignes:
        totaux[li["devise"]] = totaux.get(li["devise"], Decimal(0)) + li["montant"]
    budgets = (await s.execute(select(Budget).where(Budget.espace_id == e.id).order_by(Budget.cree_le))).scalars().all()
    vues = []
    for b in budgets:
        et = etat_budget(b, lignes, mois, t)
        passe_ = (b.etats or {}).get(mois) or {}
        vues.append(
            {
                "id": b.id,
                "libelle": b.libelle,
                "projet": b.projet,
                "plateforme": b.plateforme,
                "montant": passe_.get("montant") or et["montant"],
                "devise": b.devise,
                "consomme": et["consomme"],
                "pct": pourcent(Decimal(et["consomme"]), Decimal(passe_.get("montant") or et["montant"])),
                "franchis": sorted(set(passe_.get("franchis") or []) | set(et["franchis"])),
                "projection": et["projection"],
                "hors_devise": et["hors_devise"],
            }
        )
    debut, fin = bornes_mois(mois)
    anomalies = (
        (
            await s.execute(
                select(Alerte).where(Alerte.espace_id == e.id, Alerte.regle == "anomalie_cout", Alerte.cle.like(f"anomalie:%:{mois}-%")).order_by(Alerte.ouverte_le)
            )
        )
        .scalars()
        .all()
    )
    return {
        "format": FORMAT_RAPPORT,
        "espace": {"slug": e.slug, "nom": e.nom},
        "mois": mois,
        "genere_le": t,
        "mois_termine": t >= fin,
        "periode": {"debut": debut, "fin": fin},
        "lignes": [{k: (texte(v) if k == "montant" else v) for k, v in li.items()} for li in lignes],
        "totaux": {d or "": texte(v) for d, v in sorted(totaux.items())},
        "budgets": vues,
        "anomalies": [{k: (a.donnees or {}).get(k) for k in ("jour", "projet", "connecteur", "plateforme", "devise", "hausse", "moyenne", "facteur")} for a in anomalies],
        "methode": METHODE,
        "note": "Montants tels que relevés ou saisis, par devise, sans conversion. Les coûts lus par API d'un mois peuvent encore changer après sa fin.",
    }


def csv_rapport(rp: dict) -> str:
    f = io.StringIO()
    w = csv.writer(f, delimiter=";", lineterminator="\r\n")
    w.writerow(["type", "mois", "projet", "plateforme", "poste", "source", "devise", "montant", "budget", "pourcentage", "projection", "seuils_franchis"])
    m = rp["mois"]
    for li in rp["lignes"]:
        w.writerow(["cout", m, li["projet"], li["plateforme"], li["libelle"], li["source"], li["devise"] or "(non fournie)", li["montant"], "", "", "", ""])
    for d, v in rp["totaux"].items():
        w.writerow(["total", m, "", "", "", "", d or "(non fournie)", v, "", "", "", ""])
    for b in rp["budgets"]:
        p = b["projection"]
        w.writerow(
            [
                "budget",
                m,
                b["projet"] or "(tous)",
                b["plateforme"] or "(toutes)",
                b["libelle"],
                "",
                b["devise"],
                b["consomme"],
                b["montant"],
                b["pct"],
                p.get("montant", "") if p.get("disponible") else "",
                " ".join(str(x) for x in b["franchis"]),
            ]
        )
        for h in b["hors_devise"]:
            w.writerow(
                ["hors_devise", m, b["projet"] or "(tous)", b["plateforme"] or "(toutes)", b["libelle"], "", h["devise"] or "(non fournie)", h["montant"], "", "", "", ""]
            )
    for a in rp["anomalies"]:
        w.writerow(
            [
                "anomalie",
                a.get("jour"),
                a.get("projet"),
                a.get("plateforme"),
                a.get("connecteur"),
                "api",
                a.get("devise") or "(non fournie)",
                a.get("hausse"),
                "",
                "",
                "",
                "",
            ]
        )
    return "﻿" + f.getvalue()


def _mois_rapport(mois: str | None, t: int) -> str:
    mois = mois or mois_de(t)
    if not RE_MOIS.match(mois) or mois > mois_de(t):
        raise HTTPException(422, "Mois attendu : AAAA-MM, pas après le mois en cours.")
    return mois


def en_html(rp: dict) -> str:
    """Page imprimable du rapport mensuel : mêmes chiffres que le JSON et le CSV, chacun avec sa source et sa devise."""
    from .conformite import STYLE, _date, _e, _ligne, _tableau

    w = ["<!doctype html><html lang='fr'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>"]
    w.append(f"<title>Coûts {_e(rp['mois'])} · {_e(rp['espace']['nom'])}</title><style>{STYLE}</style></head><body><main>")
    etat = "mois terminé" if rp["mois_termine"] else "mois en cours"
    w.append(f"<h1>Rapport mensuel des coûts</h1><p class='meta'>{_e(rp['espace']['nom'])} · {_e(rp['mois'])} ({etat}) · généré le {_date(rp['genere_le'])}</p>")
    w.append("<h2>Totaux par devise</h2>")
    w.append(_tableau(("Devise", "Montant"), [_ligne(_e(d or "devise non fournie"), _e(v), mono=(1,)) for d, v in rp["totaux"].items()]))
    w.append("<p class='note'>Aucune conversion : un total ne s'additionne que dans une même devise.</p>")
    w.append("<h2>Budgets</h2>")
    lignes = []
    for b in rp["budgets"]:
        p = b["projection"]
        proj = f"{p['montant']} {b['devise']}" if p.get("disponible") and not p.get("mois_termine") else ("—" if not p.get("disponible") else "mois terminé")
        hors = "; ".join(f"{h['montant']} {h['libelle']}" for h in b["hors_devise"]) or "—"
        portee_ = " · ".join(x for x in (b["plateforme"], b["projet"]) if x) or "tout l'espace"
        lignes.append(
            _ligne(
                _e(b["libelle"]),
                _e(portee_),
                f"{_e(b['consomme'])} / {_e(b['montant'])} {_e(b['devise'])}",
                f"{_e(b['pct'])} %",
                _e(proj),
                _e(", ".join(f"{x} %" for x in b["franchis"]) or "aucun"),
                _e(hors),
                mono=(2, 3, 4),
            )
        )
    w.append(_tableau(("Budget", "Périmètre", "Consommé", "%", "Projection", "Seuils franchis", "Hors devise (non compté)"), lignes))
    w.append(f"<p class='note'>{_e(rp['methode'])}</p>")
    w.append(f"<h2>Coûts du mois ({len(rp['lignes'])})</h2>")
    lignes = [
        _ligne(
            _e(x["projet"]),
            _e(x["plateforme"]),
            _e(x["libelle"]),
            _e("lu par API" if x["source"] == "api" else "saisi"),
            f"{_e(x['montant'])} {_e(x['devise'] or 'devise non fournie')}",
            mono=(4,),
        )
        for x in rp["lignes"]
    ]
    w.append(_tableau(("Projet", "Plateforme", "Poste", "Source", "Montant"), lignes))
    if rp["anomalies"]:
        w.append(f"<h2>Anomalies ({len(rp['anomalies'])})</h2>")
        lignes = [
            _ligne(
                _e(a["jour"]),
                f"{_e(a['projet'])} · {_e(a['connecteur'])}",
                f"+{_e(a['hausse'])} {_e(a['devise'])}",
                f"{_e(a['moyenne'])} {_e(a['devise'])}",
                f"×{_e(a['facteur'])}",
                mono=(2, 3, 4),
            )
            for a in rp["anomalies"]
        ]
        w.append(_tableau(("Jour", "Coût", "Hausse du jour", "Moyenne des jours précédents", "Facteur"), lignes))
    w.append(f"<p class='note'>{_e(rp['note'])}</p></main></body></html>")
    return "".join(w)


@r.get("/budgets/rapport")
async def lire_rapport(mois: str | None = None, format: str = "json", c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    rp = await rapport(s, await _espace(s, c), _mois_rapport(mois, t), t)
    if format == "html":
        return Response(
            en_html(rp),
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'"},
        )
    if format != "json":
        raise HTTPException(422, "format : json ou html.")
    return rp


@r.get("/budgets/rapport.csv")
async def lire_rapport_csv(mois: str | None = None, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    e = await _espace(s, c)
    m = _mois_rapport(mois, t)
    return Response(
        csv_rapport(await rapport(s, e, m, t)),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="kantama-couts-{e.slug}-{m}.csv"'},
    )
