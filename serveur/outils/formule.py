"""Commande d'administration des formules (docs/protocole-central-agent.md §36).

Tant que la facturation (lot C) n'existe pas, le passage à Équipe ou Entreprise SANS essai ne se fait pas
depuis la console : l'exploitant du central le fait ici, sur la machine du central (même base, mêmes
réglages KANTAMA_*). Chaque changement est inscrit au journal chaîné de l'espace (par « administration »).

    python outils/formule.py voir ESPACE
    python outils/formule.py changer ESPACE equipe|entreprise|solo [--jusqua AAAA-MM-JJ] --raison "facture F-2026-12"
    python outils/formule.py echeances [--a AAAA-MM-JJ|SECONDES]

  voir       formule, origine, usage et limites, essai, changement programmé (JSON) ;
  changer    pose la formule TOUT DE SUITE (montée immédiate ; retour à Solo immédiat aussi : l'exploitant
             décide). --jusqua : fin de la période accordée ou payée ; le retour à Solo est alors programmé
             pour cette date (minuit UTC). --raison est obligatoire (reprise au journal) ;
  echeances  applique tout de suite les fins d'essai et changements programmés échus ; --a fait le calcul
             à une autre date (horloge injectable : essais, rattrapage après un arrêt du central).

ESPACE est l'adresse de l'espace (son « slug ») : ibrahima pour ibrahima.kantama.app.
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

from kantama_central import formules  # noqa: E402
from kantama_central.db import fabrique, fermer  # noqa: E402
from kantama_central.modeles import Espace  # noqa: E402


def _date(texte: str) -> int:
    if texte.isdigit():
        return int(texte)
    d = datetime.date.fromisoformat(texte)
    return calendar.timegm(d.timetuple())


async def _espace(s, slug: str) -> Espace:
    e = (await s.execute(select(Espace).where(Espace.slug == slug).with_for_update())).scalar_one_or_none()
    if e is None:
        raise SystemExit(f"Espace inconnu : {slug}")
    return e


async def voir(slug: str) -> dict:
    async with fabrique()() as s:
        return await formules.vue(s, await _espace(s, slug))


async def changer(slug: str, vers: str, raison: str, jusqua: int | None) -> dict:
    async with fabrique()() as s:
        e = await _espace(s, slug)
        r = await formules.changer(s, e, vers, "administration", "administration", raison)
        if jusqua is not None and vers != "solo":
            e.periode_payee_jusqua = jusqua
            e.formule_suivante, e.formule_suivante_le = "solo", jusqua
            await formules.journal.inscrire(s, e.id, "formule.retour_programme", {"de": vers, "vers": "solo", "le": jusqua, "par": "administration"})
        elif vers == "solo":
            e.periode_payee_jusqua = None
        await s.commit()
        return {**r, "jusqua": jusqua}


async def principal(a: argparse.Namespace) -> object:
    try:
        if a.commande == "voir":
            return await voir(a.espace)
        if a.commande == "changer":
            return await changer(a.espace, a.formule, a.raison, _date(a.jusqua) if a.jusqua else None)
        faits = await formules.echeances(_date(a.a) if a.a else None)
        await formules.notifications.attendre_tout()  # les téléphones liés sont prévenus avant de quitter
        return {"faits": faits}
    finally:
        await fermer()


def main() -> None:
    p = argparse.ArgumentParser(description="Formules des espaces Kantama (administration du central).")
    sp = p.add_subparsers(dest="commande", required=True)
    v = sp.add_parser("voir", help="formule, usage et limites d'un espace")
    v.add_argument("espace")
    c = sp.add_parser("changer", help="pose une formule tout de suite (inscrit au journal)")
    c.add_argument("espace")
    c.add_argument("formule", choices=formules.FORMULES)
    c.add_argument("--raison", required=True, help="motif repris au journal (facture, accord…)")
    c.add_argument("--jusqua", help="fin de la période accordée (AAAA-MM-JJ) : retour à Solo programmé")
    e = sp.add_parser("echeances", help="applique les fins d'essai et changements programmés échus")
    e.add_argument("--a", help="date du calcul (AAAA-MM-JJ ou secondes Unix) ; défaut : maintenant")
    print(json.dumps(asyncio.run(principal(p.parse_args())), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
