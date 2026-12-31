"""Garde « montant inhabituel » (écrans fidèles, D83 — provisoire).

Un paramètre entier déclaré avec `unusual` dans kantama.yaml (seuil fixe `above` et/ou multiple
`times_average` de la moyenne des exécutions réussies des 30 derniers jours) doit, au-delà, être
vérifié par l'humain AVANT la préparation : la vérification entre dans les octets signés
(`"verified": {"<param>": <horodatage>}`). Le central calcule SA moyenne (ordres réussis qu'il a
relayés) pour prévenir ; l'agent garde la sienne et reste seul juge (il refuse un ordre inhabituel
qui ne porte pas la vérification).
"""

from __future__ import annotations

import json

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .crypto import de64, maintenant
from .modeles import Ordre

FENETRE = 30 * 86400
MINIMUM = 3


def _params_signes(o: Ordre) -> dict:
    try:
        return json.loads(de64(o.octets or (o.enveloppe or {}).get("order", ""))).get("params") or {}
    except (ValueError, TypeError, AttributeError):
        return {}


async def moyenne(s: AsyncSession, espace_id: str, projet: str, action: str, param: str) -> tuple[float, int]:
    """Moyenne des valeurs signées des exécutions RÉUSSIES de cette action (30 jours)."""
    lignes = (
        (await s.execute(select(Ordre).where(Ordre.espace_id == espace_id, Ordre.projet == projet, Ordre.action == action, Ordre.cree_le >= maintenant() - FENETRE)))
        .scalars()
        .all()
    )
    valeurs = []
    for o in lignes:
        if (o.resultat or {}).get("status") != "succeeded":
            continue
        v = _params_signes(o).get(param)
        if isinstance(v, int) and not isinstance(v, bool):
            valeurs.append(v)
    return (sum(valeurs) / len(valeurs), len(valeurs)) if valeurs else (0.0, 0)


async def depassees(s: AsyncSession, espace_id: str, projet: str, decl: dict, params: dict) -> list[dict]:
    """Les gardes que ces paramètres dépassent, avec de quoi l'expliquer à l'écran."""
    sortie = []
    for p in decl.get("params") or []:
        u = p.get("unusual")
        v = params.get(p.get("name"))
        if not isinstance(u, dict) or not isinstance(v, int) or isinstance(v, bool):
            continue
        moy, n = await moyenne(s, espace_id, projet, decl["id"], p["name"])
        info = {
            "param": p["name"],
            "libelle": p.get("label") or p["name"],
            "valeur": v,
            "unite": u.get("unit") or "",
            "seuil": u.get("above"),
            "fois": u.get("times_average"),
            "moyenne": round(moy, 2) if n else None,
            "n": n,
        }
        if isinstance(u.get("above"), int) and v > u["above"]:
            sortie.append({**info, "raison": "seuil"})
        elif isinstance(u.get("times_average"), int | float) and n >= MINIMUM and moy > 0 and v > u["times_average"] * moy:
            sortie.append({**info, "raison": "moyenne", "facteur": round(v / moy, 1)})
    return sortie


async def de_l_ordre(s: AsyncSession, o: Ordre, decl: dict | None) -> list[dict]:
    """Pour la relecture : les vérifications portées par l'ordre signé, expliquées."""
    try:
        contenu = json.loads(de64(o.octets or (o.enveloppe or {}).get("order", "")))
    except (ValueError, TypeError):
        return []
    verifies = contenu.get("verified") or {}
    if not decl:
        return []
    infos = {d["param"]: d for d in await depassees(s, o.espace_id, o.projet, decl, contenu.get("params") or {})}
    # Gardes dépassées pas encore vérifiées : la relecture demande la case avant de signer.
    sortie = [d for p_, d in infos.items() if p_ not in verifies]
    for param, at in verifies.items():
        p = next((x for x in decl.get("params") or [] if x.get("name") == param), {})
        u = p.get("unusual") or {}
        sortie.append(
            infos.get(param)
            or {
                "param": param,
                "libelle": p.get("label") or param,
                "valeur": (contenu.get("params") or {}).get(param),
                "unite": u.get("unit") or "",
                "seuil": u.get("above"),
                "fois": u.get("times_average"),
                "raison": "verifie",
            }
        )
        sortie[-1]["verifie_le"] = at
    return sortie
