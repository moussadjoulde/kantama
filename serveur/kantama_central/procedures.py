"""Procédures (lot J, formules Équipe et Entreprise ; protocole central ↔ agent §48).

Une procédure est déclarée dans le `kantama.yaml` du projet (bloc `procedures`) : une suite d'actions de la liste
fermée, toujours faite dans le même ordre. L'agent l'annonce dans son inventaire avec son EMPREINTE. On la signe
en UN SEUL ordre `core.procedure.run {procedure, procedure_sha256}` dont les octets portent la liste exacte des
étapes et de leurs paramètres (champ `steps`) : le central ne peut ni ajouter, ni retirer, ni réordonner une étape
(la signature ne correspondrait plus), et l'agent refuse une liste qui n'est pas SA procédure.

Le central prépare (paramètres choisis validés comme pour un ordre seul, niveau et membres de l'étape la plus
exigeante, rôle dans l'environnement), affiche (étapes relues dans les octets) et relaie. L'agent exécute les
étapes dans l'ordre, s'arrête à la première en échec et signe un seul résultat qui détaille chaque étape.
"""

from __future__ import annotations

import copy

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, formules, hors_ligne, journal, planifies, politiques
from .auth import Courant, courant
from .crypto import maintenant
from .db import session
from .modeles import Agent, Espace, Ordre, Projet
from .parametres import ParametreInvalide, valider

r = APIRouter(prefix="/v1", tags=["procédures"])

ACTION = "core.procedure.run"
ETAPES_MAX = 10
# Ni gouvernance, ni état du projet, ni secrets, ni procédure ni annulation dans une procédure (l'agent les refuse).
INTERDITES = (
    "core.trust.",
    "core.member.",
    "core.rp.",
    "core.space.",
    "core.freeze.",
    "core.policy.",
    "core.project.",
    "core.procedure.",
    "core.schedule.",
    "core.drift.",
)


def de_l_agent(a: Agent | None) -> list[dict] | None:
    """Procédures annoncées par l'agent ; None : agent d'avant le lot J (il refuserait l'ordre)."""
    x = (a.inventaire or {}).get("procedures") if a is not None else None
    return x if isinstance(x, list) else None


def refus_formule(e: Espace) -> HTTPException:
    d = formules.droits(e)
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "procedures",
            "formule": d.nom,
            "message": f"Les procédures font partie des formules Équipe et Entreprise (formule actuelle : {d.libelle}). "
            "Les procédures déjà signées s'exécutent comme prévu.",
        },
    )


def etapes_signees(o: Ordre) -> list[dict]:
    """Les étapes telles qu'elles sont dans les octets (signés ou à signer) d'un ordre core.procedure.run."""
    if o.action != ACTION or not o.octets:
        return []
    st = hors_ligne.contenu_de(o).get("steps")
    return [x for x in st if isinstance(x, dict)] if isinstance(st, list) else []


def vue_dans_ordre(o: Ordre) -> dict | None:
    """Pour le tiroir et les listes : la procédure et ses étapes, relues dans les octets."""
    if o.action != ACTION or not o.octets:
        return None
    params = hors_ligne.contenu_de(o).get("params") or {}
    return {"id": params.get("procedure"), "sha256": params.get("procedure_sha256"), "etapes": etapes_signees(o)}


def _decls(p: Projet | None) -> dict[str, dict]:
    from .routes_ordres import _declarations

    return {d["id"]: d for d in _declarations(p)} if p else {}


async def declarations_des_etapes(s: AsyncSession, c: Courant, o: Ordre) -> list[dict | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    d = _decls(p)
    return [d.get(str(x.get("action"))) for x in etapes_signees(o)]


async def membres_requis(s: AsyncSession, o: Ordre) -> int:
    """Membres distincts exigés par la procédure : le plus grand de ses étapes (signers et règle min_signers)."""
    p = (await s.execute(select(Projet).where(Projet.espace_id == o.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    d = _decls(p)
    a = await s.get(Agent, o.agent_id)
    n = 1
    for x in etapes_signees(o):
        act = str(x.get("action"))
        n = max(n, equipe.signataires_en(d.get(act), o.env), politiques.min_signers(a, o.env, act))
    return n


def _niveau(decl: dict | None, env: str) -> str:
    from .routes_ordres import niveau_en

    return niveau_en(decl or {}, env)


def vue_procedure(proc: dict, decls: dict[str, dict], envs_projet: list[str]) -> dict:
    """Une procédure telle que la console la présente : étapes, paramètres fixés et à choisir, niveau par environnement."""
    envs = [e for e in (proc.get("environments") or envs_projet) if e in envs_projet]
    etapes = []
    for st in proc.get("steps") or []:
        act = str(st.get("action"))
        decl = decls.get(act)
        fixes = st.get("params") if isinstance(st.get("params"), dict) else {}
        etapes.append(
            {
                "action": act,
                "label": (decl or {}).get("label") or act,
                "description": (decl or {}).get("description"),
                "fixes": fixes,
                "a_choisir": [x for x in (decl or {}).get("params") or [] if x.get("name") not in fixes],
                "connue": decl is not None,
                "irreversible": bool((decl or {}).get("irreversible")),
            }
        )
    niveaux = {e: ("double" if any(_niveau(decls.get(x["action"]), e) == "double" for x in etapes) else "single") for e in envs}
    membres = {e: max([1, *(equipe.signataires_en(decls.get(x["action"]), e) for x in etapes)]) for e in envs}
    return {
        "id": proc.get("id"),
        "label": proc.get("label") or proc.get("id"),
        "description": proc.get("description"),
        "sha256": proc.get("sha256"),
        "environnements": envs,
        "etapes": etapes,
        "niveaux": niveaux,
        "membres": membres,
        "planifiable": all(hors_ligne.differable(decls.get(x["action"])) is None for x in etapes),
    }


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


@r.get("/projets/{nom}/procedures")
async def lire(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a = await _projet(s, c, nom)
    e = await s.get(Espace, c.espace_id)
    d = formules.droits(e)
    procs = de_l_agent(a)
    decls = _decls(p)
    envs = p.environnements or []
    t = maintenant()
    recents = (
        (await s.execute(select(Ordre).where(Ordre.espace_id == c.espace_id, Ordre.projet == p.nom, Ordre.action == ACTION).order_by(Ordre.cree_le.desc()).limit(20)))
        .scalars()
        .all()
    )
    return {
        "droit": d.procedures,
        "formule": d.nom,
        "planifies": {
            "droit": d.ordres_planifies,
            "agent_a_jour": planifies.agent_sait(a),
            "fenetres_s": list(planifies.FENETRES_S),
            "fenetre_defaut_s": planifies.FENETRE_DEFAUT_S,
        },
        "agent": {"id": a.id, "hote": a.hote, "statut": a.statut} if a else None,
        "agent_a_jour": procs is not None,
        "environnements": envs,
        "procedures": [vue_procedure(x, decls, envs) for x in procs or [] if isinstance(x, dict)],
        "recents": [
            {
                "id": o.id,
                "procedure": (hors_ligne.contenu_de(o).get("params") or {}).get("procedure"),
                "env": o.env,
                "statut": "expired" if o.statut in ("draft", "waiting") and o.expire_le <= t else o.statut,
                "cree_le": o.cree_le,
                "planifie": planifies.planification(o),
                "resultat": {"status": (o.resultat or {}).get("status"), "reason": (o.resultat or {}).get("reason"), "steps": (o.resultat or {}).get("steps")}
                if o.resultat
                else None,
            }
            for o in recents
        ],
    }


class PreparationProcedure(BaseModel):
    env: str = Field(max_length=32)
    # Valeurs choisies, une table par étape (dans l'ordre de la procédure) ; les paramètres fixés n'y figurent pas.
    etapes: list[dict] = Field(default_factory=list, max_length=ETAPES_MAX)
    # Lot J : ordre planifié (Entreprise) : heure (secondes Unix) et fenêtre d'exécution.
    planifie_a: int | None = None
    fenetre_s: int | None = Field(default=None, ge=planifies.FENETRE_MIN_S, le=planifies.FENETRE_MAX_S)


@r.post("/projets/{nom}/procedures/{pid}/preparation", status_code=201)
async def preparer(nom: str, pid: str, prep: PreparationProcedure, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Prépare UN ordre core.procedure.run portant toutes les étapes : il se relit et se signe en une fois."""
    from . import cycle, domaines
    from .routes_ordres import _vue_ordre, attente, creer_ordre

    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    p, a = await _projet(s, c, nom)
    if a is None or a.statut != "approved":
        raise HTTPException(409, "L'agent de ce projet n'est pas approuvé.")
    if p.en_attente_le is not None:
        raise HTTPException(402, {"code": "limite_formule", "ressource": "projets", "message": f"Le projet {p.nom} attend une place dans la formule."})
    if not formules.droits(e).procedures:
        raise refus_formule(e)
    procs = de_l_agent(a)
    decls = _decls(p)
    if procs is None or ACTION not in decls:
        raise HTTPException(
            409, {"code": "agent_a_mettre_a_jour", "message": f"L'agent {a.hote} ne connaît pas encore les procédures : mettez-le à jour, il refuserait cet ordre."}
        )
    proc = next((x for x in procs if isinstance(x, dict) and x.get("id") == pid), None)
    if proc is None:
        raise HTTPException(404, "Procédure inconnue de l'agent de ce projet (bloc procedures de son kantama.yaml).")
    if prep.env not in (p.environnements or []) or (proc.get("environments") and prep.env not in proc["environments"]):
        raise HTTPException(422, f"La procédure {pid} ne vise pas {prep.env}.")
    declarees = [x for x in proc.get("steps") or [] if isinstance(x, dict)]
    if not declarees or len(declarees) > ETAPES_MAX or len(prep.etapes) > len(declarees):
        raise HTTPException(422, "Étapes en trop.")
    steps, decls_etapes, niveau = [], [], "single"
    for i, st in enumerate(declarees):
        act = str(st.get("action"))
        decl = decls.get(act)
        if decl is None or act.startswith(INTERDITES) or act == "core.secrets.apply":
            raise HTTPException(409, f"Étape {i + 1} ({act}) : absente de la liste fermée de l'agent ou interdite dans une procédure.")
        if decl.get("environments") and prep.env not in decl["environments"]:
            raise HTTPException(422, f"Étape {i + 1} ({act}) : non autorisée en {prep.env}.")
        fixes = st.get("params") if isinstance(st.get("params"), dict) else {}
        choisis = prep.etapes[i] if i < len(prep.etapes) else {}
        if not isinstance(choisis, dict):
            raise HTTPException(422, f"Étape {i + 1} : table de paramètres attendue.")
        if deja := [k for k in choisis if k in fixes]:
            raise HTTPException(422, {"champ": f"{i}.{deja[0]}", "message": f"Étape {i + 1} : {deja[0]} est fixé par la procédure."})
        try:
            params = valider(decl, {**fixes, **choisis})
        except ParametreInvalide as x:
            raise HTTPException(422, {"champ": f"{i}.{x.nom}", "message": f"Étape {i + 1} ({decl.get('label') or act}) : {x.nom} : {x.raison}"}) from x
        await equipe.exiger_preparation(s, c.utilisateur, prep.env, act)
        await equipe.controler_signataires(s, c.espace_id, decl, prep.env, p.environnements or [])
        if _niveau(decl, prep.env) == "double":
            niveau = "double"
        steps.append({"action": act, "params": params})
        decls_etapes.append(decl)
    fenetre = None
    if prep.planifie_a is not None:
        fenetre = planifies.controler(e, a, decls_etapes, prep.planifie_a, prep.fenetre_s)
    enveloppe = copy.deepcopy(decls[ACTION])
    enveloppe["level"], enveloppe["levels"] = niveau, {}
    o = await creer_ordre(
        s, c, p, a, prep.env, enveloppe, {"procedure": pid, "procedure_sha256": str(proc.get("sha256", ""))}, etapes=steps, planifie_a=prep.planifie_a, fenetre_s=fenetre
    )
    await journal.inscrire(
        s, c.espace_id, "procedure.preparee", {"ordre": o.id, "procedure": pid, "projet": p.nom, "env": prep.env, "etapes": len(steps), "par": c.utilisateur.id}
    )
    at = await attente(s, c, o, enveloppe, p.environnements or [])
    return {
        **_vue_ordre(o, c.passkey_id, at["membres_requis"]),
        **at,
        "declaration": decls[ACTION],
        "rp_id": domaines.rp_id_courant(),
        "politique": await politiques.verdict_ordre(s, o),
    }
