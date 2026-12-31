"""Ordres planifiés (lot J, formule Entreprise ; protocole central ↔ agent §48).

Un ordre planifié est signé MAINTENANT pour s'exécuter PLUS TARD : ses octets signés portent l'heure
(`"not_before"`), la validité longue du lot G (`"deferred": true`) et la fin de la fenêtre d'exécution
(`expires_at`, une heure au plus après l'heure prévue). Le central le transmet dès qu'il est signé ; c'est
l'AGENT qui attend l'heure (il le garde sur son disque, répond un reçu « scheduled », le rejuge en entier à son
heure et l'exécute même sans connexion). Le central ne fait que proposer, afficher et relayer : il n'a aucun
moyen d'avancer, de retarder ni d'exécuter un ordre planifié.

Annulation : un ordre signé `core.schedule.cancel {order_id}` (une passkey : annuler ne fait que retirer du
pouvoir), toujours préparable, quelle que soit la formule. Un ordre planifié jamais exécuté finit aussi par son
expiration signée.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, formules, hors_ligne, journal
from .auth import Courant, courant
from .crypto import b64, maintenant, sha256
from .db import session
from .modeles import Agent, Espace, Ordre, Projet

r = APIRouter(prefix="/v1", tags=["ordres planifiés"])

ANNULER = "core.schedule.cancel"
FENETRE_MAX_S = 3600  # ordre.FenetreMax de l'agent : il refuse au-delà
FENETRE_MIN_S = 300
FENETRE_DEFAUT_S = 1800
FENETRES_S = (300, 900, 1800, 3600)
AVANCE_MIN_S = 120  # en dessous, un ordre ordinaire suffit
PLAFOND_S = hors_ligne.PLAFOND_S  # 72 h entre la préparation et la fin de la fenêtre (ordre.DureeDiffereMax)
EN_ATTENTE = ("draft", "waiting", "sent", "scheduled")


def planification(o: Ordre) -> dict | None:
    """Heure signée d'un ordre planifié {a, fin, fenetre_s} lue dans ses octets ; None sinon."""
    if not o.octets:
        return None
    c = hors_ligne.contenu_de(o)
    nb = c.get("not_before")
    if not isinstance(nb, int) or isinstance(nb, bool):
        return None
    fin = int(c.get("expires_at", 0))
    return {"a": nb, "fin": fin, "fenetre_s": fin - nb}


def agent_sait(a: Agent | None) -> bool:
    """L'agent annonce sa file (`schedule`) depuis le lot J ; un agent ancien refuserait l'ordre en entier."""
    return a is not None and isinstance((a.inventaire or {}).get("schedule"), dict)


def refus_formule(e: Espace) -> HTTPException:
    d = formules.droits(e)
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "ordres_planifies",
            "formule": d.nom,
            "message": f"Les ordres planifiés font partie de la formule Entreprise (formule actuelle : {d.libelle}). "
            "Les ordres déjà planifiés s'exécutent à leur heure et s'annulent toujours.",
        },
    )


def controler(e: Espace, a: Agent | None, decls: list[dict | None], planifie_a: int, fenetre_s: int | None) -> int:
    """Préparation d'un ordre planifié : formule (402), actions différables (422), heure et fenêtre (422), agent à
    jour (409). Renvoie la fenêtre retenue (secondes)."""
    if not formules.droits(e).ordres_planifies:
        raise refus_formule(e)
    for d in decls:
        raison = hors_ligne.differable(d)
        if raison:
            raise HTTPException(422, {"code": "non_planifiable", "message": raison.replace("en différé", "planifiée").replace("se diffèrent", "se planifient")})
    fenetre = FENETRE_DEFAUT_S if fenetre_s is None else fenetre_s
    if not isinstance(fenetre, int) or not FENETRE_MIN_S <= fenetre <= FENETRE_MAX_S:
        raise HTTPException(422, {"code": "fenetre", "champ": "fenetre_s", "message": "Fenêtre d'exécution : de 5 minutes à 1 heure après l'heure prévue."})
    t = maintenant()
    if not isinstance(planifie_a, int) or planifie_a < t + AVANCE_MIN_S:
        raise HTTPException(422, {"code": "planifie_a", "champ": "planifie_a", "message": "L'heure prévue doit être à plus de 2 minutes d'ici."})
    if planifie_a + fenetre - t > PLAFOND_S:
        raise HTTPException(422, {"code": "planifie_a", "champ": "planifie_a", "message": "Un ordre se planifie au plus 72 heures à l'avance (fenêtre comprise)."})
    if not agent_sait(a):
        raise HTTPException(
            409,
            {
                "code": "agent_a_mettre_a_jour",
                "message": f"L'agent {a.hote if a else ''} ne connaît pas encore les ordres planifiés : mettez-le à jour, il refuserait cet ordre.",
            },
        )
    return fenetre


def appliquer(contenu: dict, planifie_a: int | None, fenetre_s: int) -> None:
    """Met (ou retire) la planification dans le contenu d'un ordre pas encore signé."""
    contenu.pop("not_before", None)
    if planifie_a is None:
        return
    contenu["deferred"] = True
    contenu["not_before"] = planifie_a
    contenu["expires_at"] = planifie_a + fenetre_s


# ── Replanifier un brouillon (tiroir de l'ordre) ──────────────────────────────
class Planification(BaseModel):
    # null : revenir à un ordre ordinaire (5 minutes), exécuté dès sa signature.
    planifie_a: int | None = None
    fenetre_s: int | None = Field(default=None, ge=FENETRE_MIN_S, le=FENETRE_MAX_S)


@r.post("/ordres/{ordre_id}/planification")
async def planifier(ordre_id: str, d: Planification, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Tant qu'AUCUNE signature n'est posée, l'ordre est refait planifié (ou ordinaire) : nouvelle émission, même
    identifiant. L'heure et la fenêtre font partie des octets que chacun signe ensuite."""
    from . import cycle, domaines, gardes, politiques, procedures
    from .routes_ordres import DUREE_ORDRE, _decl_de, _vue_ordre, attente

    o = (await s.execute(select(Ordre).where(Ordre.id == ordre_id).with_for_update())).scalar_one_or_none()
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    if o.statut != "draft" or o.approbations or o.expire_le <= maintenant():
        raise HTTPException(409, "Ordre déjà signé, transmis ou expiré : son heure ne change plus.")
    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    await equipe.exiger_preparation(s, c.utilisateur, o.env, o.action)
    decl = await _decl_de(s, c, o)
    contenu = hors_ligne.contenu_de(o)
    a = await s.get(Agent, o.agent_id)
    if d.planifie_a is not None:
        decls = await procedures.declarations_des_etapes(s, c, o) if o.action == procedures.ACTION else [decl]
        fenetre = controler(e, a, decls, d.planifie_a, d.fenetre_s)
    t = maintenant()
    contenu["issued_at"] = t
    contenu.pop("deferred", None)
    contenu["expires_at"] = t + DUREE_ORDRE
    if d.planifie_a is not None:
        appliquer(contenu, d.planifie_a, fenetre)
    else:
        contenu.pop("not_before", None)
    octets = hors_ligne.octets_de(contenu)
    o.octets, o.octets_sha256, o.expire_le = b64(octets), sha256(octets).hex(), contenu["expires_at"]
    o.enveloppe = {"order": o.octets, "approvals": []}
    await journal.inscrire(
        s,
        c.espace_id,
        "ordre.planifie",
        {
            "ordre": o.id,
            "action": o.action,
            "projet": o.projet,
            "planifie_a": d.planifie_a,
            "fin": contenu["expires_at"] if d.planifie_a else None,
            "par": c.utilisateur.id,
        },
    )
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    at = await attente(s, c, o, decl, (p.environnements if p else []) or [])
    return {
        **_vue_ordre(o, c.passkey_id, at["membres_requis"]),
        **at,
        "declaration": decl,
        "rp_id": domaines.rp_id_courant(),
        "gardes": await gardes.de_l_ordre(s, o, decl),
        "politique": await politiques.verdict_ordre(s, o),
    }


# ── Annuler ─────────────────────────────────────────────────────────────────
@r.post("/ordres/{ordre_id}/annulation", status_code=201)
async def annuler(ordre_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Prépare l'ordre signé `core.schedule.cancel {order_id}` qui retire l'ordre planifié de la file de l'agent.
    Toujours préparable (annuler serre ; aucune formule ne l'empêche). Un brouillon non signé s'abandonne."""
    from . import domaines
    from .routes_ordres import _declarations, _vue_ordre, attente, creer_ordre

    o = await s.get(Ordre, ordre_id)
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    pl = planification(o)
    if pl is None:
        raise HTTPException(422, "Cet ordre n'est pas planifié.")
    if o.statut == "draft":
        raise HTTPException(409, "Cet ordre n'est pas encore signé : abandonnez-le, rien n'a été transmis.")
    if o.statut not in ("waiting", "sent", "scheduled") or o.expire_le <= maintenant():
        raise HTTPException(409, f"Cet ordre ne peut plus être annulé ({o.statut}).")
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    a = await s.get(Agent, o.agent_id)
    decl = next((x for x in _declarations(p) if x["id"] == ANNULER), None) if p else None
    if p is None or a is None or decl is None:
        raise HTTPException(409, {"code": "agent_a_mettre_a_jour", "message": "L'agent de cet ordre ne connaît pas l'annulation : mettez-le à jour."})
    await equipe.exiger_preparation(s, c.utilisateur, o.env, ANNULER)
    x = await creer_ordre(s, c, p, a, o.env, decl, {"order_id": o.id})
    await journal.inscrire(s, c.espace_id, "ordre.annulation", {"ordre": x.id, "annule": o.id, "action": o.action, "projet": o.projet, "par": c.utilisateur.id})
    at = await attente(s, c, x, decl, p.environnements or [])
    return {**_vue_ordre(x, c.passkey_id, at["membres_requis"]), **at, "declaration": decl, "rp_id": domaines.rp_id_courant(), "annule": o.id}


# ── Calendrier ──────────────────────────────────────────────────────────────
@r.get("/planifies")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Ordres planifiés de l'espace : à venir (signés ou non) et passés depuis 7 jours, avec leur annulation."""
    from .routes_ordres import _declarations

    t = maintenant()
    lignes = (
        (await s.execute(select(Ordre).where(Ordre.espace_id == c.espace_id, Ordre.cree_le >= t - 7 * 86400 - PLAFOND_S).order_by(Ordre.cree_le.desc()).limit(1000)))
        .scalars()
        .all()
    )
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id))).scalars().all()
    libelles = {(p.nom, d["id"]): d.get("label") for p in projets for d in _declarations(p)}
    annulations: dict[str, dict] = {}
    for o in lignes:
        if o.action == ANNULER and o.statut not in ("abandoned", "expired"):
            cible = str((hors_ligne.contenu_de(o).get("params") or {}).get("order_id", ""))
            annulations.setdefault(cible, {"id": o.id, "statut": o.statut})
    sortie = []
    for o in lignes:
        pl = planification(o)
        if pl is None or pl["fin"] < t - 7 * 86400:
            continue
        statut = o.statut
        if statut in ("draft", "waiting", "sent", "scheduled") and o.expire_le <= t:
            statut = "expired"
        contenu = hors_ligne.contenu_de(o)
        sortie.append(
            {
                "id": o.id,
                "projet": o.projet,
                "env": o.env,
                "action": o.action,
                "libelle": libelles.get((o.projet, o.action)) or o.action,
                "procedure": (contenu.get("params") or {}).get("procedure") if o.action == "core.procedure.run" else None,
                "etapes": len(contenu.get("steps") or []),
                "planifie_a": pl["a"],
                "fin": pl["fin"],
                "statut": statut,
                "a_venir": statut in EN_ATTENTE and pl["fin"] > t,
                "annulation": annulations.get(o.id),
                "resultat": {"status": (o.resultat or {}).get("status"), "reason": (o.resultat or {}).get("reason")} if o.resultat else None,
            }
        )
    sortie.sort(key=lambda x: x["planifie_a"])
    e = await s.get(Espace, c.espace_id)
    d = formules.droits(e)
    return {"droit": d.ordres_planifies, "formule": d.nom, "maintenant": t, "fenetres_s": list(FENETRES_S), "fenetre_defaut_s": FENETRE_DEFAUT_S, "ordres": sortie}
