"""Rétention de l'Activité selon la formule (lot D, docs/protocole-central-agent.md §42, décisions D140 à D142).

Le central ne garde AUCUN journal de service (D82 : lus à la demande sur le serveur). La rétention promise
(« Journaux 7 jours / 30 jours / 1 an ») porte donc sur ce qu'il garde de l'espace, son **Activité** :

  - le journal chaîné (effacé par le début, avec un point de reprise : journal.purger) ;
  - les ordres terminés, avec leurs reçus et résultats signés par l'agent, et leurs lignes d'exécution ;
  - les occurrences d'erreurs (échantillon) : jamais moins que ce qui était déjà gardé (30 jours, et 90 jours
    pour une erreur sans occurrence), la formule ne fait que l'allonger (365 jours en Entreprise).

Durée = `formules.droits(espace).retention_journaux_j`, lue AU MOMENT de la purge : passer à une formule
supérieure n'efface rien de plus ; revenir à Solo n'efface qu'à la purge suivante, selon la nouvelle durée.
Un espace résilié n'est plus purgé : ce qu'il avait à la résiliation reste exportable pendant ses 30 jours
de lecture seule, puis tout est supprimé (cycle.py).
"""

from __future__ import annotations

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal
from .config import reglages
from .crypto import maintenant
from .db import fabrique
from .modeles import Espace, EvenementErreur, GroupeErreur, LigneExecution, Ordre

JOUR = 86400
# Un ordre qui attend encore quelque chose (signature, transmission) n'est jamais effacé tant qu'il est valide.
EN_COURS = ("draft", "retenu", "waiting")


def jours(e: Espace) -> int:
    return formules.droits(e).retention_journaux_j


def retention_erreurs(e: Espace) -> tuple[int, int]:
    """(occurrences, erreurs sans occurrence) en jours : au moins les durées d'avant le lot D."""
    g = reglages()
    d = jours(e)
    return max(g.erreur_retention_j, d), max(g.erreur_groupe_retention_j, d)


async def purger_espace(s: AsyncSession, e: Espace, t: int) -> dict:
    d = jours(e)
    avant = t - d * JOUR
    point = await journal.purger(s, e.id, avant, d)
    # Ordres terminés (reçus et résultats signés compris) ; leurs lignes d'exécution partent avec eux (cascade).
    vieux = select(Ordre.id).where(Ordre.espace_id == e.id, Ordre.cree_le < avant, (Ordre.statut.not_in(EN_COURS)) | (Ordre.expire_le < t))
    ordres = (await s.execute(delete(Ordre).where(Ordre.id.in_(vieux)))).rowcount
    # Lignes d'exécution plus anciennes que la rétention (horodatées en millisecondes), même d'un ordre récent.
    lignes = (await s.execute(delete(LigneExecution).where(LigneExecution.espace_id == e.id, LigneExecution.at < avant * 1000))).rowcount
    occ_j, grp_j = retention_erreurs(e)
    groupes = select(GroupeErreur.id).where(GroupeErreur.espace_id == e.id)
    occurrences = (await s.execute(delete(EvenementErreur).where(EvenementErreur.groupe_id.in_(groupes), EvenementErreur.at < t - occ_j * JOUR))).rowcount
    erreurs = (await s.execute(delete(GroupeErreur).where(GroupeErreur.espace_id == e.id, GroupeErreur.derniere < t - grp_j * JOUR))).rowcount
    return {
        "espace": e.slug,
        "retention_j": d,
        "reprise": point,
        "ordres": ordres,
        "lignes": lignes,
        "occurrences": occurrences,
        "erreurs": erreurs,
    }


async def purger(t: int | None = None, slugs: list[str] | None = None) -> list[dict]:
    """Passe de rétention sur les espaces vivants (non résiliés), tous ou ceux de `slugs`. `t` injectable
    (essais, rattrapage)."""
    t = maintenant() if t is None else t
    faits = []
    async with fabrique()() as s:
        q = select(Espace.id).where(Espace.resilie_le.is_(None), Espace.supprime_le.is_(None))
        if slugs:
            q = q.where(Espace.slug.in_(slugs))
        ids = (await s.execute(q)).scalars().all()
    for espace_id in ids:  # une transaction par espace : une purge longue ne bloque pas les autres
        async with fabrique()() as s:
            e = await s.get(Espace, espace_id)
            if e is None or e.resilie_le is not None:
                continue
            r = await purger_espace(s, e, t)
            await s.commit()
            if r["reprise"] or r["ordres"] or r["lignes"] or r["occurrences"] or r["erreurs"]:
                faits.append(r)
    return faits


def vue(e: Espace) -> dict:
    """Pour l'écran Formule et l'Activité : ce que garde l'espace, et ce que garderait Solo."""
    occ, grp = retention_erreurs(e)
    return {"activite_j": jours(e), "occurrences_erreurs_j": occ, "erreurs_j": grp, "solo_j": formules.DROITS["solo"].retention_journaux_j}
