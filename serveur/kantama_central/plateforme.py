"""Réglages de la plateforme entière (table reglages_plateforme), posés depuis le back-office opérateur.

Lus partout (authentification : mode maintenance ; connexion des agents : version minimale ; facturation : prix
publics), d'où un cache relu au plus toutes les CACHE_S secondes : une requête de la console ne coûte pas une
lecture de plus, et un changement fait depuis le back-office vaut tout de suite (le cache est remplacé à l'écriture).
Aucun import du reste de l'application ici (auth, operateur et facturation l'importent).
"""

from __future__ import annotations

import re
import time

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .modeles import ReglagePlateforme

CACHE_S = 5
PRIX = ("prix_eur_membre_mois", "prix_eur_membre_an", "prix_gnf_membre_mois", "prix_gnf_membre_an")
DEFAUTS: dict = {
    "inscriptions_ouvertes": True,
    "annonce": "",
    # Mode maintenance : la console passe en lecture seule pour tous sauf les opérateurs ; les agents ne sont pas coupés.
    "maintenance": False,
    "maintenance_message": "",
    # Version minimale d'agent (ex. « 1.4.0 ») : un agent plus ancien est refusé à la connexion. Vide : aucune exigence.
    "agent_version_min": "",
    # Prix publics des formules standard, en unités mineures ; None : celui de la configuration du serveur.
    **dict.fromkeys(PRIX),
}
_cache: dict = {"at": 0.0, "v": dict(DEFAUTS)}


def courants() -> dict:
    """Dernières valeurs connues (sans requête) : pour le code synchrone (prix)."""
    return _cache["v"]


async def lire(s: AsyncSession, frais: bool = False) -> dict:
    if not frais and time.monotonic() - _cache["at"] < CACHE_S:
        return _cache["v"]
    v = dict(DEFAUTS)
    for x in (await s.execute(select(ReglagePlateforme))).scalars():
        if x.cle in DEFAUTS:
            v[x.cle] = x.valeur.get("v", DEFAUTS[x.cle])
    _cache["at"], _cache["v"] = time.monotonic(), v
    return v


def oublier() -> None:
    """Force une relecture (après une écriture, et dans les essais)."""
    _cache["at"] = 0.0


def version(texte: str | None) -> tuple[int, ...] | None:
    """« v1.4.2-dev » → (1, 4, 2) ; None si aucun numéro (version de développement non numérotée)."""
    m = re.search(r"(\d+)(?:\.(\d+))?(?:\.(\d+))?", texte or "")
    return tuple(int(x or 0) for x in m.groups()) if m else None


def version_suffisante(annoncee: str | None, minimale: str) -> bool:
    if not (minimale or "").strip():
        return True
    mini, v = version(minimale), version(annoncee)
    return mini is None or (v is not None and v >= mini)
