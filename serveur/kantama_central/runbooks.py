"""Lot N12 : procédures proposées par les alertes (docs/protocole-central-agent.md §64, décisions D386 à D389).

Un gestionnaire relie une règle d'alerte d'un projet (et, s'il le veut, un motif sur le titre de l'alerte) à une procédure déclarée
dans `kantama.yaml` (lot J, annoncée par l'agent avec son empreinte). Une alerte active qui correspond PROPOSE alors cette procédure ;
la préparer ouvre la page Procédures du projet, la signer reste obligatoire, l'agent revérifie tout. Rien n'est lancé
automatiquement ; une procédure qui n'est plus annoncée n'est plus proposée.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, journal
from .auth import Courant, courant
from .crypto import identifiant, maintenant
from .db import session
from .modeles import Agent, Alerte, Projet, Runbook

r = APIRouter(prefix="/v1", tags=["runbooks"])

REGLES = {
    "sonde": "Sonde de santé",
    "agent": "Agent muet",
    "certificat": "Certificat",
    "execution": "Exécution en échec",
    "sauvegarde": "Sauvegarde",
    "tache": "Tâche planifiée",
    "erreur": "Erreur signalée",
    "derive": "Dérive",
    "hote": "Ressources du serveur",
    "suivi": "Pile de suivi",
    "securite": "Sécurité de l'hôte",
    "dns": "DNS attendus",
    "sonde_externe": "Sonde extérieure (vue d'Internet)",
    "faille": "Failles et secrets (analyse)",
    "ci": "CI en échec (commit proposé)",
    "fumee": "Tests de fumée en échec (après déploiement)",
}
PAR_ESPACE_MAX = 100


async def procedures_annoncees(s: AsyncSession, espace_id: str) -> dict[str, list[dict]]:
    """Procédures annoncées par l'agent de chaque projet (inventaire « procedures »)."""
    sortie: dict[str, list[dict]] = {}
    for p, a in (await s.execute(select(Projet, Agent).join(Agent, Agent.id == Projet.agent_id).where(Projet.espace_id == espace_id, Projet.retire_le.is_(None)))).all():
        sortie[p.nom] = [
            {"id": x["id"], "label": x.get("label") or x["id"]}
            for x in ((a.inventaire or {}).get("procedures") or [])
            if isinstance(x, dict) and isinstance(x.get("id"), str)
        ]
    return sortie


def correspond(rb: Runbook, al: Alerte) -> bool:
    return rb.projet == al.projet and rb.regle == al.regle and (not rb.motif or rb.motif.lower() in (al.titre or "").lower())


async def propositions(s: AsyncSession, espace_id: str, alertes: list[Alerte]) -> dict[str, dict]:
    """Pour chaque alerte active : la procédure proposée (la première qui correspond, motif le plus long d'abord), si elle
    est toujours annoncée par l'agent du projet."""
    if not alertes:
        return {}
    rbs = (await s.execute(select(Runbook).where(Runbook.espace_id == espace_id))).scalars().all()
    if not rbs:
        return {}
    rbs = sorted(rbs, key=lambda x: (-len(x.motif or ""), x.cree_le))
    procs = await procedures_annoncees(s, espace_id)
    sortie = {}
    for al in alertes:
        for rb in rbs:
            if correspond(rb, al):
                p = next((x for x in procs.get(rb.projet, []) if x["id"] == rb.procedure), None)
                if p is not None:
                    sortie[al.id] = {"runbook": rb.id, "projet": rb.projet, "procedure": p["id"], "label": p["label"]}
                    break
    return sortie


def _vue(rb: Runbook, procs: dict[str, list[dict]]) -> dict:
    p = next((x for x in procs.get(rb.projet, []) if x["id"] == rb.procedure), None)
    return {
        "id": rb.id,
        "projet": rb.projet,
        "regle": rb.regle,
        "motif": rb.motif,
        "procedure": rb.procedure,
        "label": p["label"] if p else None,
        "annoncee": p is not None,
        "cree_le": rb.cree_le,
    }


@r.get("/runbooks")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    procs = await procedures_annoncees(s, c.espace_id)
    rbs = (await s.execute(select(Runbook).where(Runbook.espace_id == c.espace_id).order_by(Runbook.cree_le))).scalars().all()
    return {
        "runbooks": [_vue(x, procs) for x in rbs],
        "regles": REGLES,
        "procedures": procs,
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
    }


class Saisie(BaseModel):
    model_config = ConfigDict(extra="forbid")
    projet: str = Field(max_length=64)
    regle: str = Field(max_length=24)
    motif: str | None = Field(default=None, max_length=80)
    procedure: str = Field(max_length=48)


@r.post("/runbooks", status_code=201)
async def creer(x: Saisie, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    if x.regle not in REGLES:
        raise HTTPException(422, {"champ": "regle", "message": "Règle d'alerte inconnue."})
    procs = await procedures_annoncees(s, c.espace_id)
    if x.projet not in procs:
        raise HTTPException(422, {"champ": "projet", "message": "Projet inconnu, ou sans agent."})
    if not any(p["id"] == x.procedure for p in procs[x.projet]):
        raise HTTPException(422, {"champ": "procedure", "message": "Procédure non déclarée dans le kantama.yaml de ce projet."})
    n = len((await s.execute(select(Runbook.id).where(Runbook.espace_id == c.espace_id))).all())
    if n >= PAR_ESPACE_MAX:
        raise HTTPException(422, {"champ": "procedure", "message": f"{PAR_ESPACE_MAX} liens au plus par espace."})
    motif = (x.motif or "").strip() or None
    rb = Runbook(
        id=identifiant("rbk"), espace_id=c.espace_id, projet=x.projet, regle=x.regle, motif=motif, procedure=x.procedure, cree_le=maintenant(), cree_par=c.utilisateur.id
    )
    s.add(rb)
    await journal.inscrire(s, c.espace_id, "runbook.cree", {"projet": x.projet, "regle": x.regle, "motif": motif, "procedure": x.procedure, "par": c.utilisateur.id})
    await s.commit()
    return _vue(rb, procs)


@r.delete("/runbooks/{ident}", status_code=204)
async def retirer(ident: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    rb = await s.get(Runbook, ident)
    if rb is None or rb.espace_id != c.espace_id:
        raise HTTPException(404, "Lien inconnu.")
    await journal.inscrire(s, c.espace_id, "runbook.retire", {"projet": rb.projet, "regle": rb.regle, "procedure": rb.procedure, "par": c.utilisateur.id})
    await s.delete(rb)
    await s.commit()
