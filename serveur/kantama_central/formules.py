"""Droits d'un espace (docs/protocole-central-agent.md §36 ; décision D411 : Kantama est entièrement gratuit).

Il n'y a plus qu'une formule, « Libre » : tout est permis, sans limite, pour chaque espace, sur kantama.app comme sur un
central auto-hébergé. `Droits` reste la description de ce qu'un espace peut faire (chaque fonction lit SON drapeau) ;
`droits(espace)` rend toujours LIBRE, quelle que soit la formule gardée en base par une version précédente.

Plus d'essai, de changement de formule, de paiement ni de contrat. Les colonnes et tables d'alors restent en base, non
lues : rien n'est effacé.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal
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
DROITS: dict[str, Droits] = {"libre": LIBRE}
FORMULES = tuple(DROITS)
RESSOURCES = ("membres", "projets", "agents")
NOMS = {"membres": ("membre", "membres"), "projets": ("projet", "projets"), "agents": ("agent", "agents")}
# Actions toujours préparables, même pour un projet en attente : gérer la confiance des agents et retirer
# ou mettre en pause un projet ne doit jamais dépendre d'une place.
ACTIONS_LIBRES = ("core.trust.", "core.project.", "core.space.", "core.rp.", "core.freeze.", "core.policy.", "core.schedule.", "core.drift.", "core.emergency.")


def droits(espace: Espace | None = None, t: float | None = None) -> Droits:
    """Droits effectifs d'un espace : toujours LIBRE (D411). La signature est gardée pour ses ~100 appels."""
    return LIBRE


def _quantite(n: int, ressource: str) -> str:
    un, plusieurs = NOMS[ressource]
    return f"{n} {un if n == 1 else plusieurs}"


class LimiteAtteinte(HTTPException):
    """HTTP 402 : l'ajout dépasserait une limite. LIBRE n'en a aucune ; gardé pour un drapeau chiffré futur."""

    def __init__(self, ressource: str, d: Droits, usage: int):
        limite = getattr(d, ressource)
        message = f"{_quantite(limite, ressource)} au plus ({usage} déjà). Rien d'existant n'est bloqué : vos ordres se signent et s'exécutent comme avant."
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


# ── Vue ────────────────────────────────────────────────────────────────────
async def vue(s: AsyncSession, e: Espace) -> dict:
    d = droits(e)
    return {
        "formule": d.nom,
        "libelle": d.libelle,
        "droits": asdict(d),
        "usage": await usage(s, e.id),
        "projets_en_attente": [{"nom": p.nom, "depuis": p.en_attente_le} for p in await en_attente(s, e.id)],
        # Lot D (§42) : ce que garde l'espace (rétention de l'Activité), et le minimum garanti des essais de restauration.
        "retention": _retention(e),
        "restaurations_minimum_s": _minimum(e),
        # Lot G (§45) : ordres en différé : plafond, validité maximale réglée par l'espace, choix proposés.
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
