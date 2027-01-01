"""Back-office opérateur (/v1/operateur/*) : la plateforme vue par son exploitant.

Contrôle de la PLATEFORME, jamais des serveurs des clients : le central reste aveugle. Ici on lit des métadonnées
(espaces, comptes, nombre de passkeys, agents, ordres sans leur contenu, alertes, factures, journal) et l'on agit sur
la plateforme (suspendre un espace, changer sa formule, verrouiller un compte, révoquer ses sessions, régler les
inscriptions et l'annonce). On ne lit aucun secret chiffré de bout en bout, on ne signe aucun ordre au nom d'un
espace, on ne touche à aucune passkey d'un membre.

Accès : un opérateur est un utilisateur connecté PAR PASSKEY dont l'e-mail figure dans KANTAMA_OPERATEURS. Pour tout
autre (non connecté, autre compte, connexion par code de secours ou SSO, réglage vide), chaque route répond 404 : le
back-office n'existe pas pour lui.

Confirmation des gestes sensibles : on réutilise confirmations.py (le mécanisme des gestes de confiance — approuver un
agent, retirer une passkey) : un défi WebAuthn à usage unique, valable defi_duree_s (5 min), lié au BUT
(« operateur.<geste> ») et à la CIBLE (l'espace, le compte, « plateforme »), vérifié avec une passkey de l'opérateur
lui-même. Une session volée ne suffit donc pas à suspendre un espace : il faut l'appareil. Chaque geste est inscrit au
journal chaîné (de l'espace visé, ou de l'espace de l'opérateur pour un réglage de la plateforme) avec son auteur.
"""

from __future__ import annotations

import os
import re
import time

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, formules, journal, plateforme
from .auth import Courant, courant
from .config import reglages
from .crypto import maintenant
from .db import session
from .modeles import (
    Agent,
    Alerte,
    Espace,
    Evenement,
    Facture,
    Ordre,
    Paiement,
    Passkey,
    Projet,
    ReglagePlateforme,
    SessionOuverte,
    Utilisateur,
)

r = APIRouter(prefix="/v1/operateur", tags=["operateur"])
publique = APIRouter(prefix="/v1/plateforme", tags=["plateforme"])

DEMARRE_LE = int(time.time())
EN_LIGNE_S = 120  # un agent dont le dernier battement a moins de 2 minutes est « en ligne »
GESTES = {
    "suspendre", "reactiver", "formule", "essai", "sessions", "verrou", "reglages",
    # V2
    "forfait", "contrat", "derogation", "prix", "facture", "promo", "creation", "agent", "operateurs",
}  # fmt: skip
INTROUVABLE = HTTPException(404, "Not Found")
# Équipe d'opérateurs (V2) : « support » lit tout et n'agit sur rien ; « finance » agit sur l'argent (forfaits,
# contrats, dérogations, prix, factures, codes promo) ; « administrateur » agit sur tout. KANTAMA_OPERATEURS reste la
# racine : ses adresses sont administrateurs et ne se retirent pas depuis le back-office.
ROLES = ("support", "finance", "administrateur")
SUFFIT = {"finance": ("finance", "administrateur"), "administrateur": ("administrateur",)}


async def role_de(s: AsyncSession, c: Courant) -> str | None:
    from .modeles import Operateur

    if c.utilisateur.email.lower() in {e.strip().lower() for e in reglages().operateurs if e.strip()}:
        return "administrateur"
    o = await s.get(Operateur, c.utilisateur.id)
    return o.role if o is not None else None


async def operateur(req: Request, s: AsyncSession = Depends(session, scope="function")) -> Courant:
    """Dépendance de toutes les routes : 404 (jamais 401/403) pour qui n'est pas opérateur. La racine
    KANTAMA_OPERATEURS vide désactive tout le back-office, équipe comprise."""
    if not any(e.strip() for e in reglages().operateurs):
        raise INTROUVABLE
    try:
        c = await courant(req, s)
    except HTTPException:
        raise INTROUVABLE from None
    role = None if c.sans_passkey else await role_de(s, c)
    if role is None:
        raise INTROUVABLE
    req.state.role_operateur = role
    return c


def acces(besoin: str):
    """Dépendance d'une route qui AGIT : opérateur (404 sinon) ET rôle suffisant (403 sinon : la section existe pour
    lui, ce geste-là ne lui revient pas)."""

    async def dep(req: Request, s: AsyncSession = Depends(session, scope="function")) -> Courant:
        c = await operateur(req, s)
        if req.state.role_operateur not in SUFFIT[besoin]:
            raise HTTPException(403, {"code": "role_operateur", "message": f"Ce geste demande le rôle « {besoin} » au back-office."})
        return c

    return dep


ADMIN = acces("administrateur")
FINANCE = acces("finance")


# ── Réglages de la plateforme ───────────────────────────────────────────────
DEFAUTS = plateforme.DEFAUTS


async def lire_reglages(s: AsyncSession) -> dict:
    """Réglages généraux (les prix ont leur propre route : /v1/operateur/prix)."""
    return {k: v for k, v in (await plateforme.lire(s, frais=True)).items() if k not in plateforme.PRIX}


async def exiger_inscriptions_ouvertes(s: AsyncSession) -> None:
    if not (await lire_reglages(s))["inscriptions_ouvertes"]:
        raise HTTPException(403, {"code": "inscriptions_fermees", "message": "Les inscriptions sont fermées pour le moment."})


@publique.get("/annonce")
async def annonce(s: AsyncSession = Depends(session, scope="function")):
    """Annonce de l'exploitant, affichée dans le cadre de la console à tous (lisible sans session). En maintenance, sans
    annonce posée, c'est le message de maintenance : chacun voit pourquoi rien ne se modifie."""
    v = await lire_reglages(s)
    maintenance = (v["maintenance_message"] or "Kantama est en maintenance : la console est en lecture seule pour quelques instants.") if v["maintenance"] else ""
    return {"annonce": v["annonce"] or maintenance or None}


# ── Confirmation par passkey ────────────────────────────────────────────────
class DemandeConfirmation(BaseModel):
    geste: str = Field(max_length=16)
    cible: str = Field(max_length=254)  # identifiant, adresse d'espace, code promo ou e-mail


@r.post("/confirmations/options")
async def options_confirmation(x: DemandeConfirmation, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    if x.geste not in GESTES:
        raise HTTPException(422, "Geste inconnu.")
    return await confirmations.options(s, c, f"operateur.{x.geste}", x.cible)


async def _confirmer(s: AsyncSession, c: Courant, conf: confirmations.Confirmation | None, geste: str, cible: str) -> None:
    if conf is None:
        raise HTTPException(428, {"code": "confirmation_requise", "message": "Confirmez ce geste avec votre passkey."})
    await confirmations.verifier(s, c, conf, f"operateur.{geste}", cible)


def _auteur(c: Courant) -> dict:
    return {"par": c.utilisateur.id, "operateur": c.utilisateur.email}


# ── Vue d'ensemble ──────────────────────────────────────────────────────────
@r.get("/moi")
async def moi(req: Request, c: Courant = Depends(operateur)):
    from . import formules

    return {"email": c.utilisateur.email, "nom": c.utilisateur.nom, "role": req.state.role_operateur,
            "offre": "payante" if formules.payante() else "libre"}


def _debut_mois(t: int) -> int:
    g = time.gmtime(t)
    return int(time.mktime((g.tm_year, g.tm_mon, 1, 0, 0, 0, 0, 0, 0)) - time.timezone)


@r.get("/vue")
async def vue(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    esp = (await s.execute(select(Espace.resilie_le, Espace.suspendu_le, Espace.supprime_le))).all()
    espaces = {
        "total": sum(1 for e in esp if e.supprime_le is None),
        "actifs": sum(1 for e in esp if e.supprime_le is None and e.resilie_le is None and e.suspendu_le is None),
        "suspendus": sum(1 for e in esp if e.supprime_le is None and e.suspendu_le is not None),
        "resilies": sum(1 for e in esp if e.supprime_le is None and e.resilie_le is not None),
    }
    utilisateurs = (await s.execute(select(func.count()).select_from(Utilisateur).where(Utilisateur.retire_le.is_(None)))).scalar_one()
    approuves = (await s.execute(select(func.count()).select_from(Agent).where(Agent.statut == "approved"))).scalar_one()
    en_ligne = (await s.execute(select(func.count()).select_from(Agent).where(Agent.statut == "approved", Agent.dernier_signe >= t - EN_LIGNE_S))).scalar_one()

    async def ordres_depuis(debut: int) -> dict:
        q = select(Ordre.statut, func.count()).where(Ordre.cree_le >= debut).group_by(Ordre.statut)
        return {k: n for k, n in (await s.execute(q)).all()}

    alertes = (await s.execute(select(func.count()).select_from(Alerte).where(Alerte.resolue_le.is_(None)))).scalar_one()
    debut = _debut_mois(t)
    q = select(Facture.devise, func.sum(Facture.total)).where(Facture.etat == "payee", Facture.payee_le >= debut).group_by(Facture.devise)
    revenus = [{"devise": d, "total": int(n or 0)} for d, n in (await s.execute(q)).all()]
    # Tête Alembic appliquée (absente d'une base créée sans migrations : essais).
    tete = None
    if (await s.execute(text("SELECT to_regclass('alembic_version')"))).scalar_one_or_none():
        tete = (await s.execute(text("SELECT version_num FROM alembic_version"))).scalar_one_or_none()
    taille = (await s.execute(text("SELECT pg_database_size(current_database())"))).scalar_one()
    return {
        "espaces": espaces,
        "utilisateurs": utilisateurs,
        "agents": {"approuves": approuves, "en_ligne": en_ligne},
        "ordres": {"h24": await ordres_depuis(t - 86400), "j7": await ordres_depuis(t - 7 * 86400)},
        "alertes_ouvertes": alertes,
        "revenus_mois": revenus,
        "central": {"version": os.environ.get("KANTAMA_VERSION") or None, "alembic": tete, "base_octets": int(taille), "demarre_le": DEMARRE_LE, "maintenant": t},
    }


# ── Espaces ─────────────────────────────────────────────────────────────────
def _etat_espace(e: Espace) -> str:
    return "supprime" if e.supprime_le else "suspendu" if e.suspendu_le else "resilie" if e.resilie_le else "actif"


@r.get("/espaces")
async def espaces(q: str = "", c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    req = select(Espace).order_by(Espace.cree_le.desc()).limit(200)
    if q.strip():
        motif = f"%{q.strip().lower()}%"
        req = req.where(or_(func.lower(Espace.slug).like(motif), func.lower(Espace.nom).like(motif)))
    lignes = (await s.execute(req)).scalars().all()
    ids = [e.id for e in lignes]
    membres = (
        dict(
            (
                await s.execute(
                    select(Utilisateur.espace_id, func.count()).where(Utilisateur.espace_id.in_(ids), Utilisateur.retire_le.is_(None)).group_by(Utilisateur.espace_id)
                )
            ).all()
        )
        if ids
        else {}
    )
    agents = (
        dict((await s.execute(select(Agent.espace_id, func.count()).where(Agent.espace_id.in_(ids), Agent.statut == "approved").group_by(Agent.espace_id))).all())
        if ids
        else {}
    )
    return {
        "espaces": [
            {
                "id": e.id,
                "slug": e.slug,
                "nom": e.nom,
                "formule": e.formule,
                "formule_libelle": formules.droits(e).libelle,
                "etat": _etat_espace(e),
                "cree_le": e.cree_le,
                "membres": membres.get(e.id, 0),
                "agents": agents.get(e.id, 0),
            }
            for e in lignes
        ]
    }


async def _espace(s: AsyncSession, espace_id: str) -> Espace:
    e = await s.get(Espace, espace_id)
    if e is None or e.supprime_le is not None:
        raise HTTPException(404, "Espace introuvable.")
    return e


@r.get("/espaces/{espace_id}")
async def espace(espace_id: str, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    d = formules.droits(e)
    u = await formules.usage(s, e.id)
    t = maintenant()
    membres = (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == e.id).order_by(Utilisateur.cree_le))).scalars().all()
    pk = dict(
        (
            await s.execute(
                select(Passkey.utilisateur_id, func.count())
                .join(Utilisateur, Utilisateur.id == Passkey.utilisateur_id)
                .where(Utilisateur.espace_id == e.id)
                .group_by(Passkey.utilisateur_id)
            )
        ).all()
    )
    projets = (await s.execute(select(Projet).where(Projet.espace_id == e.id, Projet.retire_le.is_(None)).order_by(Projet.nom))).scalars().all()
    agents = (await s.execute(select(Agent).where(Agent.espace_id == e.id).order_by(Agent.cree_le))).scalars().all()
    factures = (await s.execute(select(Facture).where(Facture.espace_id == e.id).order_by(Facture.cree_le.desc()).limit(20))).scalars().all()
    evts = (await s.execute(select(Evenement).where(Evenement.espace_id == e.id).order_by(Evenement.seq.desc()).limit(30))).scalars().all()
    return {
        "id": e.id,
        "slug": e.slug,
        "nom": e.nom,
        "etat": _etat_espace(e),
        "cree_le": e.cree_le,
        "suspendu_le": e.suspendu_le,
        "suspendu_motif": e.suspendu_motif,
        "resilie_le": e.resilie_le,
        "formule": {
            "nom": e.formule,
            "libelle": d.libelle,
            "origine": e.formule_origine,
            "depuis": e.formule_depuis,
            "en_essai": formules.en_essai(e, t),
            "essai_fin_le": e.essai_fin_le,
            "periode_payee_jusqua": e.periode_payee_jusqua,
            "suivante": e.formule_suivante,
            "suivante_le": e.formule_suivante_le,
        },
        "formules": [{"nom": k, "libelle": v.libelle} for k, v in formules.DROITS.items()],
        "usage": {k: {"utilise": u[k], "limite": getattr(d, k)} for k in ("membres", "projets", "agents")},
        "membres": [
            {
                "id": m.id,
                "nom": m.nom,
                "email": m.email,
                "role": m.role_espace,
                "etat": "retire" if m.retire_le else "verrouille" if m.verrouille_le else "suspendu_scim" if m.suspendu_le else m.etat,
                "passkeys": pk.get(m.id, 0),
            }
            for m in membres
        ],
        "projets": [{"nom": p.nom, "libelle": p.libelle or p.nom, "environnements": p.environnements, "en_pause": bool(p.en_pause)} for p in projets],
        "agents": [{"id": a.id, "hote": a.hote, "version": a.version, "systeme": a.systeme, "statut": a.statut, "dernier_signe": a.dernier_signe} for a in agents],
        "factures": [
            {"id": f.id, "numero": f.numero, "etat": f.etat, "total": f.total, "devise": f.devise, "cree_le": f.cree_le, "payee_le": f.payee_le} for f in factures
        ],
        "journal": [{"seq": v.seq, "type": v.type, "at": v.at, "par": (v.donnees or {}).get("par")} for v in evts],
    }


class Geste(BaseModel):
    confirmation: confirmations.Confirmation | None = None


class Suspension(Geste):
    motif: str = Field(min_length=3, max_length=200)


@r.post("/espaces/{espace_id}/suspension")
async def suspendre(espace_id: str, x: Suspension, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    if e.id == c.espace_id:
        raise HTTPException(409, "Vous ne pouvez pas suspendre votre propre espace.")
    if e.suspendu_le is not None:
        raise HTTPException(409, "Cet espace est déjà suspendu.")
    await _confirmer(s, c, x.confirmation, "suspendre", e.id)
    e.suspendu_le, e.suspendu_motif = maintenant(), " ".join(x.motif.split())
    # Les sessions ouvertes ne valent plus (auth.courant les refuse) ; on les ferme aussi pour ne rien laisser traîner.
    ids = select(Utilisateur.id).where(Utilisateur.espace_id == e.id)
    fermees = (await s.execute(delete(SessionOuverte).where(SessionOuverte.utilisateur_id.in_(ids)))).rowcount
    await journal.inscrire(s, e.id, "operateur.espace_suspendu", {**_auteur(c), "motif": e.suspendu_motif, "sessions_fermees": fermees})
    await s.commit()
    return {"etat": "suspendu", "sessions_fermees": fermees}


@r.post("/espaces/{espace_id}/reactivation")
async def reactiver(espace_id: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    if e.suspendu_le is None:
        raise HTTPException(409, "Cet espace n'est pas suspendu.")
    await _confirmer(s, c, x.confirmation, "reactiver", e.id)
    depuis, motif = e.suspendu_le, e.suspendu_motif
    e.suspendu_le = e.suspendu_motif = None
    await journal.inscrire(s, e.id, "operateur.espace_reactive", {**_auteur(c), "suspendu_le": depuis, "motif": motif})
    await s.commit()
    return {"etat": _etat_espace(e)}


class ChangementFormule(Geste):
    formule: str = Field(max_length=16)
    raison: str = Field(min_length=3, max_length=200)


@r.post("/espaces/{espace_id}/formule")
async def changer_formule(espace_id: str, x: ChangementFormule, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    if x.formule not in formules.DROITS:
        raise HTTPException(422, "Formule inconnue.")
    if x.formule == e.formule:
        raise HTTPException(409, "L'espace a déjà cette formule.")
    await _confirmer(s, c, x.confirmation, "formule", e.id)
    # Même chemin que la commande d'administration du serveur : origine « administration », inscrite au journal.
    res = await formules.changer(s, e, x.formule, "administration", c.utilisateur.id, " ".join(x.raison.split()))
    await journal.inscrire(s, e.id, "operateur.formule", {**_auteur(c), "de": res["de"], "vers": res["vers"]})
    await s.commit()
    return res


class ProlongationEssai(Geste):
    jours: int = Field(ge=1, le=60)


@r.post("/espaces/{espace_id}/essai")
async def prolonger_essai(espace_id: str, x: ProlongationEssai, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    if not formules.en_essai(e):
        raise HTTPException(409, "Cet espace n'est pas en essai : rien à prolonger.")
    await _confirmer(s, c, x.confirmation, "essai", e.id)
    avant = e.essai_fin_le
    e.essai_fin_le = (avant or maintenant()) + x.jours * 86400
    await journal.inscrire(s, e.id, "operateur.essai_prolonge", {**_auteur(c), "avant": avant, "jusqua": e.essai_fin_le, "jours": x.jours})
    await s.commit()
    return {"essai_fin_le": e.essai_fin_le}


# ── Utilisateurs ────────────────────────────────────────────────────────────
@r.get("/utilisateurs")
async def utilisateurs(q: str = "", c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    req = select(Utilisateur).order_by(Utilisateur.cree_le.desc()).limit(200)
    if q.strip():
        motif = f"%{q.strip().lower()}%"
        req = req.where(or_(func.lower(Utilisateur.email).like(motif), func.lower(Utilisateur.nom).like(motif)))
    lignes = (await s.execute(req)).scalars().all()
    return {
        "utilisateurs": [
            {
                "id": u.id,
                "nom": u.nom,
                "email": u.email,
                "espace": {"id": u.espace.id, "slug": u.espace.slug},
                "role": u.role_espace,
                "etat": _etat_compte(u),
                "cree_le": u.cree_le,
            }
            for u in lignes
        ]
    }


def _etat_compte(u: Utilisateur) -> str:
    return "retire" if u.retire_le else "verrouille" if u.verrouille_le else "suspendu_scim" if u.suspendu_le else u.etat


async def _utilisateur(s: AsyncSession, uid: str) -> Utilisateur:
    u = await s.get(Utilisateur, uid)
    if u is None:
        raise HTTPException(404, "Compte introuvable.")
    return u


@r.get("/utilisateurs/{uid}")
async def utilisateur(uid: str, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    u = await _utilisateur(s, uid)
    t = maintenant()
    pks = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id).order_by(Passkey.rang))).scalars().all()
    sessions = (
        (await s.execute(select(SessionOuverte).where(SessionOuverte.utilisateur_id == u.id, SessionOuverte.expire_le > t).order_by(SessionOuverte.cree_le.desc())))
        .scalars()
        .all()
    )
    return {
        "id": u.id,
        "nom": u.nom,
        "email": u.email,
        "role": u.role_espace,
        "etat": _etat_compte(u),
        "cree_le": u.cree_le,
        "verrouille_le": u.verrouille_le,
        "espace": {"id": u.espace.id, "slug": u.espace.slug, "nom": u.espace.nom, "etat": _etat_espace(u.espace)},
        # Passkeys : seulement leur nombre, leur nom et leurs dates. La clé ne quitte jamais la base.
        "passkeys": [{"libelle": p.libelle, "cree_le": p.cree_le, "utilise_le": p.utilise_le, "suspendue": bool(p.suspendue_le)} for p in pks],
        "sessions": [
            {
                "cree_le": x.cree_le,
                "expire_le": x.expire_le,
                "mode": "secours" if x.passkey_id.startswith("secours:") else "sso" if x.passkey_id.startswith("sso:") else "passkey",
                "hote": x.hote,
            }
            for x in sessions
        ],
        "vous": u.id == c.utilisateur.id,
    }


@r.post("/utilisateurs/{uid}/revocation-sessions")
async def revoquer_sessions(uid: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    u = await _utilisateur(s, uid)
    if u.id == c.utilisateur.id:
        raise HTTPException(409, "Pour fermer vos propres sessions, déconnectez-vous.")
    await _confirmer(s, c, x.confirmation, "sessions", u.id)
    n = (await s.execute(delete(SessionOuverte).where(SessionOuverte.utilisateur_id == u.id))).rowcount
    await journal.inscrire(s, u.espace_id, "operateur.sessions_revoquees", {**_auteur(c), "utilisateur": u.id, "sessions": n})
    await s.commit()
    return {"sessions_fermees": n}


class Verrou(Geste):
    verrouille: bool


@r.post("/utilisateurs/{uid}/verrou")
async def verrouiller(uid: str, x: Verrou, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    u = await _utilisateur(s, uid)
    if u.id == c.utilisateur.id:
        raise HTTPException(409, "Vous ne pouvez pas verrouiller votre propre compte.")
    if x.verrouille == (u.verrouille_le is not None):
        raise HTTPException(409, "Le compte est déjà dans cet état.")
    await _confirmer(s, c, x.confirmation, "verrou", u.id)
    n = 0
    if x.verrouille:
        u.verrouille_le = maintenant()
        n = (await s.execute(delete(SessionOuverte).where(SessionOuverte.utilisateur_id == u.id))).rowcount
    else:
        u.verrouille_le = None
    await journal.inscrire(
        s, u.espace_id, "operateur.compte_verrouille" if x.verrouille else "operateur.compte_deverrouille", {**_auteur(c), "utilisateur": u.id, "sessions_fermees": n}
    )
    await s.commit()
    return {"etat": _etat_compte(u), "sessions_fermees": n}


# ── Agents ──────────────────────────────────────────────────────────────────
@r.get("/agents")
async def agents(hors_ligne: bool = False, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    req = select(Agent, Espace.slug).join(Espace, Espace.id == Agent.espace_id).order_by(Agent.dernier_signe.desc().nulls_last()).limit(500)
    if hors_ligne:
        req = req.where(Agent.statut == "approved", or_(Agent.dernier_signe.is_(None), Agent.dernier_signe < t - EN_LIGNE_S))
    return {
        "maintenant": t,
        "agents": [
            {
                "id": a.id,
                "espace": {"id": a.espace_id, "slug": slug},
                "hote": a.hote,
                "version": a.version,
                "systeme": a.systeme,
                "statut": a.statut,
                "dernier_signe": a.dernier_signe,
                "en_ligne": a.statut == "approved" and (a.dernier_signe or 0) >= t - EN_LIGNE_S,
            }
            for a, slug in (await s.execute(req)).all()
        ],
    }


# ── Facturation ─────────────────────────────────────────────────────────────
@r.get("/facturation")
async def facturation(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    debut = _debut_mois(maintenant())
    factures = (await s.execute(select(Facture, Espace.slug).join(Espace, Espace.id == Facture.espace_id).order_by(Facture.cree_le.desc()).limit(100))).all()
    paiements = (await s.execute(select(Paiement, Espace.slug).join(Espace, Espace.id == Paiement.espace_id).order_by(Paiement.cree_le.desc()).limit(100))).all()
    payees = (
        await s.execute(select(Facture.devise, func.sum(Facture.total), func.count()).where(Facture.etat == "payee", Facture.payee_le >= debut).group_by(Facture.devise))
    ).all()
    avoirs = (
        await s.execute(select(Facture.devise, func.sum(Facture.total), func.count()).where(Facture.etat == "avoir", Facture.emise_le >= debut).group_by(Facture.devise))
    ).all()
    a_regler = (await s.execute(select(Facture.devise, func.sum(Facture.total), func.count()).where(Facture.etat == "a_regler").group_by(Facture.devise))).all()
    return {
        "mois": {
            "payees": [{"devise": d, "total": int(n or 0), "factures": k} for d, n, k in payees],
            "a_regler": [{"devise": d, "total": int(n or 0), "factures": k} for d, n, k in a_regler],
            "avoirs": [{"devise": d, "total": int(n or 0), "factures": k} for d, n, k in avoirs],
        },
        "factures": [
            {
                "id": f.id,
                "espace": slug,
                "espace_id": f.espace_id,
                "genre": f.genre,
                "numero": f.numero,
                "etat": f.etat,
                "formule": f.formule,
                "total": f.total,
                "devise": f.devise,
                "cree_le": f.cree_le,
                "payee_le": f.payee_le,
            }
            for f, slug in factures
        ],
        "paiements": [
            {"id": p.id, "espace": slug, "prestataire": p.prestataire, "moyen": p.moyen, "etat": p.etat, "montant": p.montant, "devise": p.devise, "cree_le": p.cree_le}
            for p, slug in paiements
        ],
    }


# ── Journal plateforme ──────────────────────────────────────────────────────
@r.get("/journal")
async def journal_plateforme(
    operateur_seul: bool = True, type: str = "", espace: str = "", c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")
):
    req = select(Evenement, Espace.slug).join(Espace, Espace.id == Evenement.espace_id).order_by(Evenement.at.desc(), Evenement.id.desc()).limit(200)
    if operateur_seul:
        req = req.where(Evenement.type.like("operateur.%"))
    if type.strip():
        req = req.where(Evenement.type.like(f"{type.strip()}%"))
    if espace.strip():
        req = req.where(Espace.slug == espace.strip())
    lignes = (await s.execute(req)).all()
    return {
        "evenements": [
            {
                "espace": slug,
                "seq": v.seq,
                "type": v.type,
                "at": v.at,
                "par": (v.donnees or {}).get("par"),
                "operateur": (v.donnees or {}).get("operateur"),
                "motif": (v.donnees or {}).get("motif"),
            }
            for v, slug in lignes
        ]
    }


# ── Retours des clients ─────────────────────────────────────────────────────
@r.get("/retours")
async def retours(espace: str = "", c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    """Les « Retours » envoyés depuis le cadre de la console (POST /v1/retours), tous espaces confondus, les plus récents
    d'abord. Ils vivent dans le journal chaîné de chaque espace : on les lit là, sans copie."""
    req = (
        select(Evenement, Espace.slug, Espace.nom)
        .join(Espace, Espace.id == Evenement.espace_id)
        .where(Evenement.type == "retour.envoye")
        .order_by(Evenement.at.desc(), Evenement.id.desc())
        .limit(500)
    )
    if espace.strip():
        req = req.where(Espace.slug == espace.strip())
    lignes = (await s.execute(req)).all()
    depuis7 = maintenant() - 7 * 86400
    return {
        "sept_jours": sum(1 for v, _, _ in lignes if v.at >= depuis7),
        "retours": [
            {
                "espace": slug,
                "espace_nom": nom,
                "seq": v.seq,
                "at": v.at,
                "par": (v.donnees or {}).get("par"),
                "nom": (v.donnees or {}).get("nom"),
                "texte": (v.donnees or {}).get("texte") or "",
            }
            for v, slug, nom in lignes
        ],
    }


# ── Réglages ───────────────────────────────────────────────────────────────
@r.get("/reglages")
async def reglages_plateforme(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    return {"reglages": await lire_reglages(s), "operateurs": len({e for e in reglages().operateurs if e.strip()})}


class NouveauxReglages(Geste):
    inscriptions_ouvertes: bool | None = None
    annonce: str | None = Field(default=None, max_length=280)
    maintenance: bool | None = None
    maintenance_message: str | None = Field(default=None, max_length=280)
    agent_version_min: str | None = Field(default=None, max_length=16)


@r.put("/reglages")
async def regler(x: NouveauxReglages, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    changes = {}
    if x.inscriptions_ouvertes is not None:
        changes["inscriptions_ouvertes"] = x.inscriptions_ouvertes
    if x.annonce is not None:
        changes["annonce"] = " ".join(x.annonce.split())
    if x.maintenance is not None:
        changes["maintenance"] = x.maintenance
    if x.maintenance_message is not None:
        changes["maintenance_message"] = " ".join(x.maintenance_message.split())
    if x.agent_version_min is not None:
        v = x.agent_version_min.strip().lstrip("v")
        if v and not re.fullmatch(r"\d{1,4}(\.\d{1,4}){0,2}", v):
            raise HTTPException(422, {"champ": "agent_version_min", "message": "Version attendue sous la forme 1.4 ou 1.4.2 (vide : aucune exigence)."})
        changes["agent_version_min"] = v
    if not changes:
        raise HTTPException(422, "Aucun réglage à changer.")
    await _confirmer(s, c, x.confirmation, "reglages", "plateforme")
    t, avant = maintenant(), await lire_reglages(s)
    for k, v in changes.items():
        ligne = await s.get(ReglagePlateforme, k)
        if ligne is None:
            s.add(ReglagePlateforme(cle=k, valeur={"v": v}, maj_le=t, maj_par=c.utilisateur.id))
        else:
            ligne.valeur, ligne.maj_le, ligne.maj_par = {"v": v}, t, c.utilisateur.id
    await journal.inscrire(s, c.espace_id, "operateur.reglages", {**_auteur(c), "avant": {k: avant[k] for k in changes}, "apres": changes})
    await s.commit()
    plateforme.oublier()
    return {"reglages": await lire_reglages(s)}
