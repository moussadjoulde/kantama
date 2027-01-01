"""Formules et droits d'un espace (docs/protocole-central-agent.md §36, décisions D104 à D113).

`DROITS` est la SEULE source de vérité des limites et des fonctions de chaque formule : la console, la
commande d'administration et les contrôles du central la lisent ici, jamais ailleurs.

Règle absolue : une limite de formule ne bloque JAMAIS la signature, le relais ni l'exécution d'un ordre
sur ce qui existe déjà, et ne supprime jamais rien. Elle n'empêche que d'AJOUTER : un code d'enrôlement,
un agent, un projet nouveau (gardé « en attente », pas perdu), un membre (lot B).

Changements de formule :
  - essai Équipe de 14 jours (KANTAMA_ESSAI_DUREE_S), sans moyen de paiement, une fois par espace ;
    à l'échéance l'espace revient à Solo (tâche du central, `echeances`), avec un avis dans la console
    et une notification aux téléphones liés ;
  - passage à une formule supérieure : immédiat (paiement validé, lot C : facturation.py ; ou administration) ;
  - retour à Solo : à la fin de la période payée s'il y en a une (programmé), sinon tout de suite ;
  - chaque changement est un événement du journal chaîné (`formule.*`).
"""

from __future__ import annotations

import time
from dataclasses import asdict, dataclass, fields, replace

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, notifications
from .config import reglages
from .crypto import maintenant
from .db import fabrique
from .modeles import Agent, Espace, Projet, Utilisateur


@dataclass(frozen=True)
class Droits:
    """Ce qu'une formule permet. `None` = illimité. Les drapeaux des lots B à G sont posés ici dès
    maintenant, même s'ils ne sont pas encore lus : le jour où une fonction arrive, elle lit SON drapeau."""

    nom: str
    libelle: str
    rang: int  # ordre des formules : un passage à un rang supérieur est immédiat
    membres: int | None
    projets: int | None
    agents: int | None
    # Lot B : rôles et signataires par environnement.
    roles_par_environnement: bool
    signataires_multiples: bool
    # Lot D : journaux, restaurations automatiques, export de l'Activité.
    retention_journaux_j: int
    restaurations: str  # « manuelle », « hebdomadaire », « quotidienne »
    export_activite: bool
    # Lot E : domaine et marque personnalisés. Lot F : SSO. Lot G : agent hors ligne.
    domaine_personnalise: bool
    sso: bool
    hors_ligne: bool
    # Promesse « Alertes SMS et push » de la carte Équipe : SMS d'alerte (lot H, §46, alertes_sms.py).
    alertes_sms: bool
    # Lot H : SCIM 2.0 (création, désactivation, retrait des membres poussés par le fournisseur d'identité).
    # La file d'envoi persistante de l'agent n'a pas de drapeau : la fiabilité ne dépend jamais de la formule.
    scim: bool
    # Lots I à M : drapeaux posés dès maintenant, lus par chaque lot.
    # Rien ici ne bloque un ordre déjà signé (D108) ; un drapeau retiré fige, il ne supprime pas.
    politiques: str  # I : « gel » (gel manuel seulement), « plages » (gel + plages horaires), « completes » (+ règles par environnement)
    procedures: bool  # J : procédures (suites d'ordres préparées d'un geste)
    ordres_planifies: bool  # J : ordres planifiés (exige les ordres en différé du lot G)
    derive: bool  # K : dérive entre kantama.yaml signé et l'état réel
    conformite: bool  # K : rapport de conformité exportable et signé
    acces_urgence: bool  # L : accès d'urgence (bris de glace) à deux personnes
    revue_acces: bool  # L : revue périodique des accès
    budgets_couts: bool  # M : budgets et seuils de coûts
    # Lots N1 à N7 : drapeaux posés dès la feuille de route, lus par chaque lot.
    ressources_hote: bool  # N1 : ressources du serveur (processeur, mémoire, disques), seuils et prévision
    branchements_suivi: bool  # N2 : Prometheus, Loki, GlitchTip, Uptime Kuma, Umami lus par l'agent
    interrupteurs: bool  # N3 : maintenance et bascules signées
    canaux_notification: int | None  # N4 : canaux sortants (Telegram, Slack, Discord, webhook) ; None = illimité
    hebergeur: bool  # N5 : connecteur Hetzner Cloud
    console_sql: str  # N6 : « declarees » (requêtes de kantama.yaml) ou « libres » (+ requêtes libres, lecture seule)
    conteneurs: bool  # N7 : arrêter, démarrer, mettre à l'échelle un service compose
    # Lots N8 à N12 : drapeaux lus par chaque lot.
    fichiers_config: bool  # N8 : modifier un fichier de configuration par ordre signé (la lecture reste permise partout)
    securite_hote: bool  # N9 : mises à jour, redémarrage requis, connexions SSH, pare-feu local
    tableaux: int | None  # N11 : tableaux enregistrés par espace ; None = illimité


# Offre « libre » (KANTAMA_OFFRE, défaut de tout central auto-hébergé) : une formule unique, tout permis, sans limite.
LIBRE = Droits(
    nom="libre",
    libelle="Libre",
    rang=0,
    membres=None,
    projets=None,
    agents=None,
    roles_par_environnement=True,
    signataires_multiples=True,
    retention_journaux_j=365,
    restaurations="quotidienne",
    export_activite=True,
    domaine_personnalise=True,
    sso=True,
    hors_ligne=True,
    alertes_sms=True,
    scim=True,
    politiques="completes",
    procedures=True,
    ordres_planifies=True,
    derive=True,
    conformite=True,
    acces_urgence=True,
    revue_acces=True,
    budgets_couts=True,
    ressources_hote=True,
    branchements_suivi=True,
    interrupteurs=True,
    canaux_notification=None,
    hebergeur=True,
    console_sql="libres",
    conteneurs=True,
    fichiers_config=True,
    securite_hote=True,
    tableaux=None,
)


def payante() -> bool:
    """Offre payante (kantama.app) : formules, essai, facturation. Sinon (défaut) : LIBRE pour tous."""
    return reglages().offre == "payante"


def exiger_payante() -> None:
    if not payante():
        raise HTTPException(404, {"code": "offre_libre", "message": "Ce central est en offre libre : ni formule ni paiement."})


DROITS: dict[str, Droits] = {
    "solo": Droits(
        nom="solo",
        libelle="Solo",
        rang=0,
        membres=1,
        projets=3,
        agents=2,
        roles_par_environnement=False,
        signataires_multiples=False,
        retention_journaux_j=7,
        restaurations="manuelle",
        export_activite=False,
        domaine_personnalise=False,
        sso=False,
        hors_ligne=False,
        alertes_sms=False,
        scim=False,
        politiques="gel",
        procedures=False,
        ordres_planifies=False,
        derive=True,
        conformite=False,
        acces_urgence=False,
        revue_acces=False,
        budgets_couts=False,
        ressources_hote=True,
        branchements_suivi=True,
        interrupteurs=True,
        canaux_notification=1,
        hebergeur=True,
        console_sql="declarees",
        conteneurs=True,
        fichiers_config=False,
        securite_hote=True,
        tableaux=3,
    ),
    "equipe": Droits(
        nom="equipe",
        libelle="Équipe",
        rang=1,
        membres=None,
        projets=None,
        agents=None,
        roles_par_environnement=True,
        signataires_multiples=True,
        retention_journaux_j=30,
        restaurations="hebdomadaire",
        export_activite=True,
        domaine_personnalise=False,
        sso=False,
        hors_ligne=False,
        alertes_sms=True,
        scim=False,
        politiques="plages",
        procedures=True,
        ordres_planifies=False,
        derive=True,
        conformite=False,
        acces_urgence=False,
        revue_acces=True,
        budgets_couts=True,
        ressources_hote=True,
        branchements_suivi=True,
        interrupteurs=True,
        canaux_notification=5,
        hebergeur=True,
        console_sql="libres",
        conteneurs=True,
        fichiers_config=True,
        securite_hote=True,
        tableaux=None,
    ),
    "entreprise": Droits(
        nom="entreprise",
        libelle="Entreprise",
        rang=2,
        membres=None,
        projets=None,
        agents=None,
        roles_par_environnement=True,
        signataires_multiples=True,
        retention_journaux_j=365,
        restaurations="quotidienne",
        export_activite=True,
        domaine_personnalise=True,
        sso=True,
        hors_ligne=True,
        alertes_sms=True,
        scim=True,
        politiques="completes",
        procedures=True,
        ordres_planifies=True,
        derive=True,
        conformite=True,
        acces_urgence=True,
        revue_acces=True,
        budgets_couts=True,
        ressources_hote=True,
        branchements_suivi=True,
        interrupteurs=True,
        canaux_notification=None,
        hebergeur=True,
        console_sql="libres",
        conteneurs=True,
        fichiers_config=True,
        securite_hote=True,
        tableaux=None,
    ),
}
FORMULES = tuple(DROITS)
RESSOURCES = ("membres", "projets", "agents")
NOMS = {"membres": ("membre", "membres"), "projets": ("projet", "projets"), "agents": ("agent", "agents")}
# Actions toujours préparables, même pour un projet en attente : gérer la confiance des agents et retirer
# ou mettre en pause un projet ne doit jamais dépendre de la formule.
ACTIONS_LIBRES = ("core.trust.", "core.project.", "core.space.", "core.rp.", "core.freeze.", "core.policy.", "core.schedule.", "core.drift.", "core.emergency.")


# ── Droits surchargeables (back-office V2 : forfaits sur mesure, dérogations) ─────────────────────────
FIXES = ("nom", "libelle", "rang")
CHOIX = {"restaurations": ("manuelle", "hebdomadaire", "quotidienne"), "politiques": ("gel", "plages", "completes"), "console_sql": ("declarees", "libres")}


def champs_droits() -> dict[str, str]:
    """Champs de Droits qu'un forfait ou une dérogation peut surcharger, et leur genre : « nombre » (entier,
    None = illimité), « entier » (entier obligatoire), « oui_non » ou « choix »."""
    out = {}
    for f in fields(Droits):
        if f.name in FIXES:
            continue
        ty = str(f.type).replace(" ", "")
        out[f.name] = "choix" if f.name in CHOIX else "oui_non" if ty == "bool" else "nombre" if ty == "int|None" else "entier"
    return out


def valider_droits(d: dict) -> dict:
    """Surcharges validées (ValueError avec un message en français sinon)."""
    if not isinstance(d, dict):
        raise ValueError("Droits attendus sous forme d'objet.")
    champs, propres = champs_droits(), {}
    for k, v in d.items():
        genre = champs.get(k)
        if genre is None:
            raise ValueError(f"Droit inconnu : {k}.")
        if genre == "oui_non":
            if not isinstance(v, bool):
                raise ValueError(f"{k} : oui ou non attendu.")
        elif genre == "choix":
            if v not in CHOIX[k]:
                raise ValueError(f"{k} : une valeur parmi {', '.join(CHOIX[k])}.")
        elif genre == "nombre":
            if v is not None and (isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 1_000_000):
                raise ValueError(f"{k} : entier de 0 à 1 000 000, ou illimité.")
        elif isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 36_500:
            raise ValueError(f"{k} : entier de 0 à 36 500.")
        propres[k] = v
    return propres


def _surcharges(d: object) -> dict:
    # À la lecture, on reste tolérant : une clé disparue d'une version du code est ignorée, jamais une erreur.
    try:
        return valider_droits({k: v for k, v in (d or {}).items() if k in champs_droits()}) if isinstance(d, dict) else {}
    except ValueError:
        return {}


def contrat_actif(espace: Espace, t: float | None = None) -> bool:
    c = getattr(espace, "contrat", None)
    t = time.time() if t is None else t
    return bool(c) and (c.get("debut") or 0) <= t and (bool(c.get("renouvellement")) or c.get("fin") is None or c["fin"] > t)


def droits(espace: Espace | None = None, t: float | None = None) -> Droits:
    """Droits EFFECTIFS d'un espace, sans requête (offre libre : toujours LIBRE ; offre payante :
    1. la formule standard (espaces.formule) ;
    2. remplacée par le forfait du contrat tant que celui-ci est actif (de son début à sa fin, ou sans fin, ou en
       renouvellement automatique) ; un contrat échu sans renouvellement rend la formule standard `retour` qu'il
       désigne — au calcul même, sans attendre une tâche planifiée ;
    3. puis les dérogations non échues, appliquées par-dessus, dans l'ordre où elles ont été posées."""
    if not payante() or espace is None:
        return LIBRE
    t = time.time() if t is None else t
    d = DROITS.get(espace.formule or "solo", DROITS["solo"])
    c = getattr(espace, "contrat", None)
    if c:
        if contrat_actif(espace, t):
            base = DROITS.get(c.get("base"), DROITS["entreprise"])
            d = replace(base, libelle=str(c.get("libelle") or base.libelle)[:80], **_surcharges(c.get("droits")))
        elif c.get("fin") is not None and c["fin"] <= t:
            d = DROITS.get(c.get("retour") or espace.formule or "solo", d)
    for x in getattr(espace, "derogations", None) or []:
        if isinstance(x, dict) and (x.get("fin") is None or x["fin"] > t):
            d = replace(d, **_surcharges(x.get("droits")))
    return d


def _quantite(n: int, ressource: str) -> str:
    un, plusieurs = NOMS[ressource]
    return f"{n} {un if n == 1 else plusieurs}"


class LimiteAtteinte(HTTPException):
    """HTTP 402 : l'ajout demandé dépasse la formule. Le détail porte `code: "limite_formule"` pour que la
    console propose l'écran Formule, et un message en français qui dit quoi faire."""

    def __init__(self, ressource: str, d: Droits, usage: int):
        limite = getattr(d, ressource)
        message = (
            f"La formule {d.libelle} compte {_quantite(limite, ressource)} au plus ({usage} déjà). "
            f"Essayez Équipe 14 jours, ou libérez une place. Rien d'existant n'est bloqué : vos ordres se signent et s'exécutent comme avant."
        )
        super().__init__(402, {"code": "limite_formule", "ressource": ressource, "formule": d.nom, "limite": limite, "usage": usage, "message": message})


# ── Comptes ────────────────────────────────────────────────────────────────
async def usage(s: AsyncSession, espace_id: str) -> dict:
    """Ce qui compte contre les limites :
    - membres : utilisateurs de l'espace, en attente d'approbation compris, retirés exclus (lot B) ;
    - agents : agents en attente d'approbation ou approuvés (refusés et révoqués ne comptent pas) ;
    - projets : projets non retirés, admis, dont l'agent est approuvé (un projet dont l'agent est révoqué
      ou refusé ne peut plus rien recevoir : il ne garde pas de place)."""
    membres = (await s.execute(select(func.count()).select_from(Utilisateur).where(Utilisateur.espace_id == espace_id, Utilisateur.retire_le.is_(None)))).scalar_one()
    agents = (await s.execute(select(func.count()).select_from(Agent).where(Agent.espace_id == espace_id, Agent.statut.in_(("pending", "approved"))))).scalar_one()
    projets = (
        await s.execute(
            select(func.count())
            .select_from(Projet)
            .join(Agent, Agent.id == Projet.agent_id)
            .where(Projet.espace_id == espace_id, Projet.retire_le.is_(None), Projet.en_attente_le.is_(None), Agent.statut == "approved")
        )
    ).scalar_one()
    return {"membres": membres, "agents": agents, "projets": projets}


async def verifier_ajout(s: AsyncSession, espace_id: str, ressource: str) -> None:
    """Refuse (402) l'ajout d'un élément de `ressource` si la formule est pleine. À appeler AVANT d'ajouter.
    Lot B : l'invitation d'un membre appellera verifier_ajout(s, espace, "membres")."""
    e = await s.get(Espace, espace_id)
    d = droits(e)
    limite = getattr(d, ressource)
    if limite is None:
        return
    n = (await usage(s, espace_id))[ressource]
    if n >= limite:
        raise LimiteAtteinte(ressource, d, n)


async def place_pour_projet(s: AsyncSession, espace_id: str) -> bool:
    e = await s.get(Espace, espace_id)
    limite = droits(e).projets
    return limite is None or (await usage(s, espace_id))["projets"] < limite


async def en_attente(s: AsyncSession, espace_id: str) -> list[Projet]:
    """Projets en attente de place (non retirés), du plus ancien au plus récent."""
    q = select(Projet).where(Projet.espace_id == espace_id, Projet.en_attente_le.is_not(None), Projet.retire_le.is_(None))
    return list((await s.execute(q.order_by(Projet.en_attente_le))).scalars().all())


async def admettre_projets(s: AsyncSession, espace_id: str) -> list[str]:
    """Admet les projets en attente, du plus ancien au plus récent, tant que la formule a de la place."""
    admis = []
    for p in await en_attente(s, espace_id):
        if not await place_pour_projet(s, espace_id):
            break
        p.en_attente_le = None
        await s.flush()
        await journal.inscrire(s, espace_id, "projet.admis", {"projet": p.nom, "agent": p.agent_id})
        admis.append(p.nom)
    return admis


# ── Changements de formule ─────────────────────────────────────────────────
def en_essai(e: Espace, t: int | None = None) -> bool:
    t = maintenant() if t is None else t
    return e.formule_origine == "essai" and e.essai_fin_le is not None and e.essai_fin_le > t


async def changer(s: AsyncSession, e: Espace, vers: str, origine: str, par: str, raison: str, t: int | None = None) -> dict:
    """Pose la formule `vers` tout de suite et l'inscrit au journal. Rien n'est supprimé ; une formule plus
    grande admet aussitôt les projets en attente."""
    if vers not in DROITS:
        raise HTTPException(422, f"Formule inconnue : {vers}.")
    t = maintenant() if t is None else t
    de = e.formule
    if e.formule_origine == "essai" and e.essai_fin_le and e.essai_fin_le > t:
        e.essai_fin_le = t  # l'essai s'arrête là (fin, retour demandé ou formule prise autrement)
    e.formule, e.formule_origine, e.formule_depuis = vers, origine, t
    e.formule_suivante = e.formule_suivante_le = None
    await journal.inscrire(s, e.id, "formule.changee", {"de": de, "vers": vers, "origine": origine, "par": par, "raison": raison})
    admis = await admettre_projets(s, e.id) if DROITS[vers].rang > DROITS.get(de, DROITS["solo"]).rang else []
    return {"de": de, "vers": vers, "admis": admis}


async def commencer_essai(s: AsyncSession, e: Espace, par: str, t: int | None = None) -> dict:
    t = maintenant() if t is None else t
    if e.essai_debut_le is not None:
        raise HTTPException(409, "L'essai Équipe a déjà été pris pour cet espace : il n'est possible qu'une fois.")
    if e.formule != "solo":
        raise HTTPException(409, f"L'espace est déjà en formule {droits(e).libelle} : l'essai part de Solo.")
    fin = t + reglages().essai_duree_s
    e.essai_debut_le, e.essai_fin_le = t, fin
    await journal.inscrire(s, e.id, "formule.essai_commence", {"formule": "equipe", "jusqua": fin, "par": par})
    r = await changer(s, e, "equipe", "essai", par, "essai", t)
    e.essai_fin_le = fin  # changer() ne raccourcit qu'un essai déjà en cours
    return {**r, "jusqua": fin}


async def demander_retour_solo(s: AsyncSession, e: Espace, par: str, t: int | None = None) -> dict:
    """Retour à Solo : à la fin de la période payée (programmé), sinon tout de suite. Un essai en cours n'a
    pas de période payée : il s'arrête tout de suite (et ne se reprend pas)."""
    t = maintenant() if t is None else t
    if e.formule == "solo":
        raise HTTPException(409, "L'espace est déjà en formule Solo.")
    if e.periode_payee_jusqua and e.periode_payee_jusqua > t and e.formule_origine != "essai":
        e.formule_suivante, e.formule_suivante_le = "solo", e.periode_payee_jusqua
        await journal.inscrire(s, e.id, "formule.retour_programme", {"de": e.formule, "vers": "solo", "le": e.periode_payee_jusqua, "par": par})
        return {"de": e.formule, "vers": "solo", "le": e.periode_payee_jusqua, "programme": True, "admis": []}
    r = await changer(s, e, "solo", "defaut", par, "retour demandé", t)
    return {**r, "le": t, "programme": False}


async def annuler_retour(s: AsyncSession, e: Espace, par: str) -> None:
    if not e.formule_suivante:
        raise HTTPException(409, "Aucun changement de formule n'est programmé.")
    # Lot C (§41) : le retour programmé par un impayé ne s'annule qu'en réglant la facture.
    from .modeles import Abonnement

    ab = (await s.execute(select(Abonnement).where(Abonnement.espace_id == e.id))).scalar_one_or_none()
    if ab is not None and ab.etat == "impaye":
        raise HTTPException(409, "Ce retour à Solo vient d'une facture impayée : réglez la facture pour garder Équipe.")
    await journal.inscrire(s, e.id, "formule.retour_annule", {"vers": e.formule_suivante, "le": e.formule_suivante_le, "par": par})
    e.formule_suivante = e.formule_suivante_le = None


async def echeances(t: int | None = None) -> list[dict]:
    """Tâche du central (boucle de surveillance) : fins d'essai et changements programmés arrivés à échéance.
    `t` est injectable (essais, commande d'administration) : aucune attente réelle n'est nécessaire."""
    t = maintenant() if t is None else t
    faits: list[dict] = []
    async with fabrique()() as s:
        fins = (
            (
                await s.execute(
                    select(Espace)
                    .where(Espace.formule_origine == "essai", Espace.essai_fin_le.is_not(None), Espace.essai_fin_le <= t, Espace.supprime_le.is_(None))
                    .with_for_update()
                )
            )
            .scalars()
            .all()
        )
        for e in fins:
            de = e.formule
            await changer(s, e, "solo", "defaut", "kantama", "fin de l'essai", t)
            e.avis_formule = {"genre": "essai_termine", "at": t, "de": de, "vers": "solo"}
            await journal.inscrire(s, e.id, "formule.essai_termine", {"de": de, "vers": "solo"})
            notifications.apres_validation(s, e.id, "formule", e.id)
            faits.append({"espace": e.slug, "evenement": "essai_termine"})
        prevus = (
            (await s.execute(select(Espace).where(Espace.formule_suivante.is_not(None), Espace.formule_suivante_le <= t, Espace.supprime_le.is_(None)).with_for_update()))
            .scalars()
            .all()
        )
        for e in prevus:
            de, vers = e.formule, e.formule_suivante
            await changer(s, e, vers, "defaut" if vers == "solo" else e.formule_origine, "kantama", "changement programmé", t)
            e.avis_formule = {"genre": "changement_programme", "at": t, "de": de, "vers": vers}
            notifications.apres_validation(s, e.id, "formule", e.id)
            faits.append({"espace": e.slug, "evenement": "changement_programme"})
        await s.commit()
    return faits


# ── Vue ────────────────────────────────────────────────────────────────────
async def vue(s: AsyncSession, e: Espace) -> dict:
    if not payante():
        d = droits(e)
        return {
            "offre": "libre",
            "formule": d.nom,
            "libelle": d.libelle,
            "droits": asdict(d),
            "usage": await usage(s, e.id),
            "projets_en_attente": [],
            "retention": _retention(e),
            "restaurations_minimum_s": _minimum(e),
            "hors_ligne": _hors_ligne(e),
        }
    t = maintenant()
    d = droits(e)
    u = await usage(s, e.id)
    attente = await en_attente(s, e.id)
    essai = None
    if e.essai_debut_le is not None:
        actif = en_essai(e, t)
        essai = {"debut": e.essai_debut_le, "fin": e.essai_fin_le, "actif": actif, "jours_restants": max(0, -(-((e.essai_fin_le or t) - t) // 86400)) if actif else 0}
    return {
        "offre": "payante",
        "formule": d.nom,
        "libelle": d.libelle,
        "origine": e.formule_origine,
        "depuis": e.formule_depuis,
        "droits": asdict(d),
        "usage": u,
        "depassements": [r for r in RESSOURCES if getattr(d, r) is not None and u[r] > getattr(d, r)],
        "projets_en_attente": [{"nom": p.nom, "depuis": p.en_attente_le} for p in attente],
        "essai": essai,
        "essai_possible": e.essai_debut_le is None and e.formule == "solo",
        "essai_duree_j": reglages().essai_duree_s // 86400,
        "periode_payee_jusqua": e.periode_payee_jusqua,
        "programme": {"formule": e.formule_suivante, "le": e.formule_suivante_le} if e.formule_suivante else None,
        "avis": e.avis_formule,
        # Back-office V2 : contrat sur mesure en cours (son libellé, son échéance) ; les droits ci-dessus en tiennent compte.
        "contrat": {"libelle": e.contrat.get("libelle"), "fin": e.contrat.get("fin"), "renouvellement": bool(e.contrat.get("renouvellement"))}
        if contrat_actif(e)
        else None,
        "formules": [asdict(x) for x in DROITS.values()],
        # Lot D (§42) : ce que garde l'espace (rétention de l'Activité), et le minimum garanti des essais de
        # restauration ; l'écran Formule prévient AVANT un retour à Solo de ce qui sera effacé.
        "retention": _retention(e),
        "restaurations_minimum_s": _minimum(e),
        # Lot G (§45) : ordres en différé (Entreprise) : plafond, validité maximale réglée par l'espace, choix proposés.
        "hors_ligne": _hors_ligne(e),
    }


def _retention(e: Espace) -> dict:
    from . import retention

    return retention.vue(e)


def _hors_ligne(e: Espace) -> dict:
    from . import hors_ligne

    return hors_ligne.vue_espace(e)


def _minimum(e: Espace) -> int | None:
    from . import sauvegardes

    return sauvegardes.minimum(e)
