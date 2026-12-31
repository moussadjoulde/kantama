"""Export de l'Activité (lot D, docs/protocole-central-agent.md §42, décisions D145 et D146).

Droit `export_activite` (Équipe, Entreprise), et pour tous pendant les 30 jours de lecture seule qui suivent
une résiliation. Deux formes :

  - JSON `kantama/export-activite/v1`, VÉRIFIABLE HORS LIGNE (vérificateur publié dans la documentation) :
    les événements du journal chaîné avec leurs empreintes et leur point de reprise, les ordres avec leurs
    octets exacts, les signatures des passkeys, les reçus et résultats signés par l'agent (octets exacts et
    signature Ed25519), les lignes d'exécution, et la clé publique de chaque agent ;
  - CSV lisible : une ligne par événement du journal.

Aucun secret : l'Activité n'en contient pas (le central ne voit ni les valeurs des variables, ni les jetons
des connecteurs, et ne garde des jetons de session, d'assistant, de tâche et du webhook que leur SHA-256 ou
leur début). Les lots de variables chiffrés ne sont pas exportés ; seule leur empreinte figure dans l'ordre.
"""

from __future__ import annotations

import csv
import io
import json
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import cycle, formules, journal
from .crypto import b64, maintenant
from .modeles import Agent, Espace, Evenement, LigneExecution, Ordre

FORMAT = "kantama/export-activite/v1"
CHAMPS_APPROBATION = ("credential_id", "authenticator_data", "client_data_json", "signature")


def permis(e: Espace) -> bool:
    return formules.droits(e).export_activite or cycle.resilie(e)


def _signe(x: dict | None) -> dict | None:
    """Octets exacts et signature de l'agent (reçu ou résultat), sans les champs recopiés pour l'affichage."""
    if not isinstance(x, dict) or not x.get("octets") or not x.get("signature"):
        return None
    return {"octets": x["octets"], "signature": x["signature"], "sha256": x.get("sha256")}


async def construire(s: AsyncSession, e: Espace) -> dict:
    t = maintenant()
    evenements = list((await s.execute(select(Evenement).where(Evenement.espace_id == e.id).order_by(Evenement.seq))).scalars().all())
    verification = journal.verifier_lignes(evenements)
    agents = (await s.execute(select(Agent).where(Agent.espace_id == e.id).order_by(Agent.cree_le))).scalars().all()
    ordres = (await s.execute(select(Ordre).where(Ordre.espace_id == e.id).order_by(Ordre.cree_le))).scalars().all()
    lignes = (await s.execute(select(LigneExecution).where(LigneExecution.espace_id == e.id).order_by(LigneExecution.ordre_id, LigneExecution.seq))).scalars().all()
    par_ordre: dict[str, list] = {}
    for x in lignes:
        par_ordre.setdefault(x.ordre_id, []).append({"seq": x.seq, "at_ms": x.at, "etape": x.etape, "texte": x.texte})
    empreintes = {a.id: a.empreinte for a in agents}
    reprise = verification.get("reprise")
    return {
        "format": FORMAT,
        "genere_le": t,
        "espace": {
            "slug": e.slug,
            "nom": e.nom,
            "formule": e.formule,
            "retention_j": formules.droits(e).retention_journaux_j,
            "resilie_le": e.resilie_le,
            "lecture_jusqua": cycle.lecture_jusqua(e),
        },
        "journal": {
            "algorithme": "empreinte = SHA-256(precedente || 0x00 || JSON canonique {seq, type, at, data})",
            "reprise": None if reprise is None else {k: reprise.get(k) for k in ("seq", "jusqua", "empreinte", "at_dernier", "evenements", "retention_j")},
            "tete": verification.get("tete"),
            "intact": verification["intact"],
            "evenements": [
                {"seq": ev.seq, "type": ev.type, "at": ev.at, "data": ev.donnees, "precedente": ev.precedente.hex(), "empreinte": ev.empreinte.hex()} for ev in evenements
            ],
        },
        "agents": [{"id": a.id, "empreinte": a.empreinte, "cle_publique": b64(a.cle_publique), "hote": a.hote, "statut": a.statut} for a in agents],
        "ordres": [
            {
                "id": o.id,
                "agent": empreintes.get(o.agent_id),
                "action": o.action,
                "projet": o.projet,
                "env": o.env,
                "statut": o.statut,
                "cree_le": o.cree_le,
                "octets": o.octets or (o.enveloppe or {}).get("order"),
                "octets_sha256": o.octets_sha256,
                "approbations": [
                    {**{k: a.get(k) for k in CHAMPS_APPROBATION}, "nom": a.get("nom"), "libelle": a.get("libelle"), "at": a.get("at")}
                    for a in (o.approbations or (o.enveloppe or {}).get("approvals") or [])
                ],
                "recu": _signe(o.recu),
                "resultat": _signe(o.resultat),
                "lignes": par_ordre.get(o.id, []),
            }
            for o in ordres
        ],
    }


def _date(at: int) -> str:
    return datetime.fromtimestamp(at, UTC).strftime("%Y-%m-%d %H:%M:%S")


def en_csv(export: dict) -> str:
    """Une ligne par événement du journal : lisible dans un tableur (séparateur virgule, UTF-8 avec BOM)."""
    sortie = io.StringIO()
    w = csv.writer(sortie, lineterminator="\r\n")
    w.writerow(["seq", "date_utc", "type", "par", "details", "empreinte"])
    for ev in export["journal"]["evenements"]:
        d = ev["data"] or {}
        par = d.get("nom") or d.get("par") or ""
        w.writerow([ev["seq"], _date(ev["at"]), ev["type"], par, json.dumps(d, ensure_ascii=False, sort_keys=True, separators=(", ", ": ")), ev["empreinte"]])
    return "﻿" + sortie.getvalue()
