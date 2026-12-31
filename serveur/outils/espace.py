"""Commande d'administration du cycle de vie des espaces (docs/protocole-central-agent.md §42).

La boucle du central fait déjà ces passes ; cette commande les fait tout de suite, à une date choisie
(horloge injectable : essais, rattrapage après un arrêt du central), sur la même base.

    python outils/espace.py voir ESPACE
    python outils/espace.py retention [--a AAAA-MM-JJ|SECONDES] [--espace ESPACE]
    python outils/espace.py suppressions [--a AAAA-MM-JJ|SECONDES] [--espace ESPACE]
    python outils/espace.py essais [--a AAAA-MM-JJ|SECONDES] [--espace ESPACE]
    python outils/espace.py revue [--a AAAA-MM-JJ|SECONDES] [--espace ESPACE]
    python outils/espace.py budgets [--a AAAA-MM-JJ|SECONDES] [--espace ESPACE]

  voir          résiliation, lecture seule, rétention en vigueur, point de reprise du journal (JSON) ;
  retention     purge de l'Activité selon la formule de chaque espace (journal avec point de reprise,
                ordres terminés et leurs reçus, lignes d'exécution, occurrences d'erreurs) ;
  suppressions  suppression définitive des espaces résiliés depuis 30 jours (factures gardées) ;
  essais        minimum garanti des essais de restauration (alerte « essai de restauration en retard ») ;
  revue         revue des accès (lot L) : campagne ouverte à sa périodicité, éléments non revus signalés à l'échéance
                (jamais retirés) ;
  budgets       budgets de coûts (lot M) : seuils du mois de la date, anomalies de la veille (jamais aucun ordre).
"""

from __future__ import annotations

import argparse
import asyncio
import calendar
import datetime
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

from sqlalchemy import select  # noqa: E402

from kantama_central import budgets, cycle, journal, retention, revue_acces, sauvegardes  # noqa: E402
from kantama_central.db import fabrique, fermer  # noqa: E402
from kantama_central.modeles import Espace  # noqa: E402


def _date(texte: str) -> int:
    if texte.isdigit():
        return int(texte)
    d = datetime.date.fromisoformat(texte)
    return calendar.timegm(d.timetuple())


async def voir(slug: str) -> dict:
    async with fabrique()() as s:
        e = (await s.execute(select(Espace).where(Espace.slug == slug))).scalar_one_or_none()
        if e is None:
            raise SystemExit(f"Espace inconnu : {slug}")
        v = await journal.verifier(s, e.id)
        return {
            "espace": e.slug,
            "formule": e.formule,
            "resilie_le": e.resilie_le,
            "lecture_jusqua": cycle.lecture_jusqua(e),
            "supprime_le": e.supprime_le,
            "retention": retention.vue(e),
            "journal": {"intact": v["intact"], "evenements": v["evenements"], "reprise": v.get("reprise")},
        }


async def principal(a: argparse.Namespace) -> object:
    try:
        t = _date(a.a) if getattr(a, "a", None) else None
        if a.commande == "voir":
            return await voir(a.espace)
        if a.commande == "retention":
            return {"faits": await retention.purger(t, a.espace)}
        if a.commande == "suppressions":
            return {"faits": await cycle.suppressions(t, a.espace)}
        if a.commande == "budgets":
            faits = await budgets.evaluer(t, a.espace)
            await sauvegardes.webhooks.attendre_tout()
            return {"faits": faits}
        if a.commande == "revue":
            faits = await revue_acces.echeances(t, a.espace)
            await sauvegardes.webhooks.attendre_tout()
            return {"faits": faits}
        await sauvegardes.essais_garantis(t, a.espace)
        await sauvegardes.webhooks.attendre_tout()
        return {"fait": True}
    finally:
        await fermer()


def main() -> None:
    p = argparse.ArgumentParser(description="Cycle de vie des espaces Kantama (administration du central).")
    sp = p.add_subparsers(dest="commande", required=True)
    v = sp.add_parser("voir", help="résiliation, rétention et point de reprise d'un espace")
    v.add_argument("espace")
    for nom, aide in (
        ("retention", "purge de l'Activité selon la formule"),
        ("suppressions", "suppression définitive des espaces résiliés depuis 30 jours"),
        ("essais", "minimum garanti des essais de restauration"),
        ("revue", "revue des accès : campagne à sa périodicité, éléments non revus signalés à l'échéance"),
        ("budgets", "budgets de coûts : seuils du mois, anomalies de la veille"),
    ):
        x = sp.add_parser(nom, help=aide)
        x.add_argument("--a", help="date du calcul (AAAA-MM-JJ ou secondes Unix) ; défaut : maintenant")
        x.add_argument("--espace", action="append", help="seulement cet espace (répétable) ; défaut : tous")
    print(json.dumps(asyncio.run(principal(p.parse_args())), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
