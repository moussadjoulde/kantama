"""Commande d'administration de la facturation (docs/protocole-central-agent.md §41).

À lancer sur la machine du central (même base, mêmes réglages KANTAMA_*). Chaque geste est inscrit au journal
chaîné de l'espace.

    python outils/facturation.py voir ESPACE
    python outils/facturation.py virement ESPACE --facture F2026-00012 --reference "VIR 2026-11-30 BICIGUI"
    python outils/facturation.py virement ESPACE --passage --cycle an --reference "VIR …"
    python outils/facturation.py echeances [--a AAAA-MM-JJ|SECONDES]

  voir       abonnement, factures, paiements, prochaine échéance (JSON) ;
  virement   le virement est « sur demande », donc constaté à la main : règle une facture à régler (--facture),
             ou fait passer l'espace à Équipe avec une facture en GNF émise et réglée (--passage, --cycle) ;
  echeances  fait tout de suite la passe de la boucle du central (échéances, prélèvements, impayés, grâce, fins
             d'essai, paiements en attente) ; --a la fait à une autre date (horloge injectable : essais, rattrapage).

ESPACE est l'adresse de l'espace (son « slug »).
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

from fastapi import HTTPException  # noqa: E402
from sqlalchemy import select  # noqa: E402

from kantama_central import facturation, notifications  # noqa: E402
from kantama_central.db import fabrique, fermer  # noqa: E402
from kantama_central.modeles import Espace  # noqa: E402


def _date(texte: str) -> int:
    if texte.isdigit():
        return int(texte)
    return calendar.timegm(datetime.date.fromisoformat(texte).timetuple())


async def _espace(s, slug: str) -> Espace:
    e = (await s.execute(select(Espace).where(Espace.slug == slug).with_for_update())).scalar_one_or_none()
    if e is None:
        raise SystemExit(f"Espace inconnu : {slug}")
    return e


async def principal(a: argparse.Namespace) -> object:
    try:
        if a.commande == "voir":
            async with fabrique()() as s:
                return await facturation.vue(s, await _espace(s, a.espace), True)
        if a.commande == "virement":
            if bool(a.facture) == bool(a.passage):
                raise SystemExit("Indiquez --facture NUMÉRO ou --passage (avec --cycle).")
            async with fabrique()() as s:
                e = await _espace(s, a.espace)
                try:
                    r = await facturation.virement(s, e, a.reference, a.facture, a.cycle)
                except HTTPException as x:
                    raise SystemExit(str(x.detail)) from None
                await s.commit()
                return r
        faits = await facturation.echeances(_date(a.a) if a.a else None)
        await notifications.attendre_tout()  # les téléphones liés sont prévenus avant de quitter
        return {"faits": faits}
    finally:
        await fermer()


def main() -> None:
    p = argparse.ArgumentParser(description="Facturation des espaces Kantama (administration du central).")
    sp = p.add_subparsers(dest="commande", required=True)
    v = sp.add_parser("voir", help="abonnement, factures et paiements d'un espace")
    v.add_argument("espace")
    w = sp.add_parser("virement", help="constate un virement reçu (inscrit au journal)")
    w.add_argument("espace")
    w.add_argument("--facture", help="numéro de la facture réglée (F2026-00012)")
    w.add_argument("--passage", action="store_true", help="passage à Équipe réglé par virement (facture en GNF)")
    w.add_argument("--cycle", choices=facturation.CYCLES, help="rythme du passage : mois ou an")
    w.add_argument("--reference", required=True, help="référence du virement, reprise sur la facture")
    e = sp.add_parser("echeances", help="échéances, impayés, grâce, paiements en attente")
    e.add_argument("--a", help="date du calcul (AAAA-MM-JJ ou secondes Unix) ; défaut : maintenant")
    print(json.dumps(asyncio.run(principal(p.parse_args())), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
