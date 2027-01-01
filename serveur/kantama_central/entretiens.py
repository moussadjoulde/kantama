"""Entretiens planifiés (docs/protocole-central-agent.md §68, décisions D406 à D409).

Une plage annoncée d'avance (« mardi 22 h – 23 h, kaloum-shop ») pendant laquelle les alertes QUI S'OUVRENT pour ce projet
naissent en sommeil, sans notification (webhook, téléphone, SMS, canaux) :
  - jusqu'à la fin de la plage plus GRACE_S : un service qui redémarre lentement n'alerte pas à la dernière seconde ;
  - une alerte résolue pendant l'entretien se ferme sans bruit ; une alerte encore active à la fin se réveille et prévient
    (raison « fin d'entretien ») ;
  - jamais mises en sourdine : signalement, urgence, faille, sécurité de l'hôte, budgets, et la dérive grave (liste de
    confiance, politique) ;
  - une alerte déjà ouverte avant la plage n'est pas touchée.
Tout est au journal chaîné (création, modification, fin anticipée, et chaque alerte ouverte pendant la plage). Rien n'est
fait sur le serveur : ce n'est pas un ordre. Planifier est réservé au propriétaire et aux membres qui signent partout.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal
from .auth import Courant, courant
from .crypto import identifiant, maintenant
from .db import session
from .equipe import exiger_gestionnaire
from .modeles import Alerte, Entretien, Projet

r = APIRouter(prefix="/v1", tags=["entretiens"])

GRACE_S = 300
DUREE_MAX_S = 24 * 3600
AVANCE_MAX_S = 90 * 86400
A_VENIR_MAX = 20  # par projet


class Saisie(BaseModel):
    projet: str = Field(min_length=1, max_length=64)
    debut: int
    fin: int
    motif: str = Field(default="", max_length=200)


class Modification(BaseModel):
    fin: int | None = None
    motif: str | None = Field(default=None, max_length=200)


def etat(e: Entretien, t: int) -> str:
    if e.termine_le is not None and e.termine_le <= e.debut:
        return "annule"
    fin = min(e.fin, e.termine_le) if e.termine_le is not None else e.fin
    if t >= fin:
        return "termine"
    return "en_cours" if t >= e.debut else "a_venir"


def vue(e: Entretien, t: int, alertes: int = 0) -> dict:
    return {
        "id": e.id,
        "projet": e.projet,
        "debut": e.debut,
        "fin": e.fin,
        "termine_le": e.termine_le,
        "motif": e.motif,
        "etat": etat(e, t),
        "cree_par": e.cree_par_nom,
        "cree_le": e.cree_le,
        "alertes": alertes,
    }


async def _projet(s: AsyncSession, c: Courant, nom: str) -> Projet:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p


def _refus(code: str, message: str) -> HTTPException:
    return HTTPException(422, {"code": code, "message": message})


def _verifier_plage(debut: int, fin: int, t: int) -> None:
    if fin <= debut:
        raise _refus("plage_invalide", "La fin doit suivre le début.")
    if fin - debut > DUREE_MAX_S:
        raise _refus("trop_long", "Un entretien dure 24 heures au plus.")
    if fin <= t:
        raise _refus("deja_passe", "La plage est déjà passée.")
    if debut > t + AVANCE_MAX_S:
        raise _refus("trop_loin", "Un entretien se planifie 90 jours à l'avance au plus.")


async def _compte_alertes(s: AsyncSession, espace_id: str, ids: list[str]) -> dict[str, int]:
    if not ids:
        return {}
    lignes = (await s.execute(select(Alerte.donnees).where(Alerte.espace_id == espace_id, Alerte.donnees["entretien"].astext.in_(ids)))).scalars().all()
    compte: dict[str, int] = {}
    for d in lignes:
        compte[d["entretien"]] = compte.get(d["entretien"], 0) + 1
    return compte


@r.get("/entretiens")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    q = select(Entretien).where(Entretien.espace_id == c.espace_id, Entretien.fin > t - 30 * 86400).order_by(Entretien.debut.desc()).limit(200)
    lignes = (await s.execute(q)).scalars().all()
    compte = await _compte_alertes(s, c.espace_id, [e.id for e in lignes])
    vues = [vue(e, t, compte.get(e.id, 0)) for e in lignes]
    ordre = {"en_cours": 0, "a_venir": 1, "termine": 2, "annule": 3}
    vues.sort(key=lambda v: (ordre[v["etat"]], v["debut"] if v["etat"] in ("en_cours", "a_venir") else -v["debut"]))
    return {"entretiens": vues, "grace_s": GRACE_S, "maintenant": t}


@r.post("/entretiens", status_code=201)
async def creer(x: Saisie, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await exiger_gestionnaire(s, c.utilisateur)
    p = await _projet(s, c, x.projet)
    t = maintenant()
    debut = max(x.debut, t)  # un début passé (ou « maintenant ») commence tout de suite
    _verifier_plage(debut, x.fin, t)
    q = select(Entretien.id).where(Entretien.espace_id == c.espace_id, Entretien.projet == p.nom, Entretien.fin > t, Entretien.termine_le.is_(None))
    a_venir = (await s.execute(q)).all()
    if len(a_venir) >= A_VENIR_MAX:
        raise HTTPException(409, {"code": "trop_d_entretiens", "message": f"{A_VENIR_MAX} entretiens à venir au plus par projet."})
    e = Entretien(
        id=identifiant("ent"),
        espace_id=c.espace_id,
        projet=p.nom,
        debut=debut,
        fin=x.fin,
        motif=x.motif.strip(),
        cree_par=c.utilisateur.id,
        cree_par_nom=(c.utilisateur.nom or c.utilisateur.email or "")[:120],
        cree_le=t,
    )
    s.add(e)
    trace = {"entretien": e.id, "projet": p.nom, "debut": debut, "fin": x.fin, "motif": e.motif, "par": c.utilisateur.id}
    await journal.inscrire(s, c.espace_id, "entretien.planifie", trace)
    await s.commit()
    return vue(e, t)


async def _entretien(s: AsyncSession, c: Courant, ident: str) -> Entretien:
    e = await s.get(Entretien, ident, with_for_update=True)
    if e is None or e.espace_id != c.espace_id:
        raise HTTPException(404, "Entretien inconnu.")
    return e


async def _recaler(s: AsyncSession, e: Entretien, jusqua: int) -> int:
    """Alertes encore endormies par cet entretien : nouvelle échéance (la boucle des réveils les réveille à l'heure)."""
    res = await s.execute(
        update(Alerte)
        .where(Alerte.espace_id == e.espace_id, Alerte.etat == "sommeil", Alerte.donnees["entretien"].astext == e.id)
        .values(sommeil_jusqua=jusqua)
        .execution_options(synchronize_session=False)
    )
    return res.rowcount or 0


@r.put("/entretiens/{ident}")
async def modifier(ident: str, x: Modification, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Prolonger ou raccourcir un entretien pas encore fini, ou changer son motif."""
    await exiger_gestionnaire(s, c.utilisateur)
    e = await _entretien(s, c, ident)
    t = maintenant()
    if etat(e, t) not in ("a_venir", "en_cours"):
        raise HTTPException(409, {"code": "entretien_fini", "message": "Cet entretien est fini ou annulé."})
    if x.fin is not None and x.fin != e.fin:
        _verifier_plage(e.debut, x.fin, t)
        e.fin = x.fin
        await _recaler(s, e, x.fin + GRACE_S)
    if x.motif is not None:
        e.motif = x.motif.strip()
    await journal.inscrire(s, c.espace_id, "entretien.modifie", {"entretien": e.id, "projet": e.projet, "fin": e.fin, "motif": e.motif, "par": c.utilisateur.id})
    await s.commit()
    return vue(e, t)


@r.post("/entretiens/{ident}/terminer")
async def terminer(ident: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Fin anticipée (en cours) ou annulation (à venir). Les alertes encore actives se réveillent aussitôt."""
    await exiger_gestionnaire(s, c.utilisateur)
    e = await _entretien(s, c, ident)
    t = maintenant()
    avant = etat(e, t)
    if avant not in ("a_venir", "en_cours"):
        raise HTTPException(409, {"code": "entretien_fini", "message": "Cet entretien est déjà fini ou annulé."})
    if avant == "en_cours" and t <= e.debut:
        # Fini dans la seconde même où il a commencé : termine_le == debut voudrait dire « annulé » (etat()).
        e.debut = t - 1
    e.termine_le = t if avant == "en_cours" else e.debut
    reveillees = await _recaler(s, e, t) if avant == "en_cours" else 0
    nom = "entretien.termine" if avant == "en_cours" else "entretien.annule"
    await journal.inscrire(s, c.espace_id, nom, {"entretien": e.id, "projet": e.projet, "alertes_reveillees": reveillees, "par": c.utilisateur.id})
    await s.commit()
    return vue(e, t)
