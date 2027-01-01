"""Back-office V3 : contrôle fin des comptes, des espaces, des ordres, des sessions, des intégrations et de la sécurité.

Mêmes règles que la V1/V2 (operateur.py) : 404 pour qui n'est pas opérateur, rôle « support » en lecture, gestes sur
les comptes et la sécurité réservés à « administrateur », chaque écriture confirmée par la passkey de l'opérateur et
inscrite au journal chaîné avec son auteur. Notes et étiquettes du support : tout opérateur (c'est son outil).

Ce que la V3 ne fait JAMAIS :
- entrer à la place d'un client (aucune session, aucun code, aucun jeton remis à l'opérateur) ;
- lire une clé de passkey, un secret, un jeton, la cible d'un canal ou le contenu d'un ordre ;
- toucher aux rôles de signataire d'un membre, ni à la confiance des agents : ceux-ci se changent par ordre signé
  (core.member.set, core.trust.remove) depuis l'espace lui-même. Désactiver une passkey ici ne vaut que pour le central.
"""

from __future__ import annotations

import ipaddress
import json
import re

from fastapi import Depends, HTTPException, Request
from pydantic import EmailStr, Field
from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import acces, cycle, journal
from .auth import Courant
from .crypto import identifiant, maintenant, sha256
from .db import session
from .modeles import (
    Alerte,
    AppareilPush,
    BlocageIp,
    Canal,
    CodeSecours,
    Connexion,
    Domaine,
    Espace,
    EtiquetteOperateur,
    Evenement,
    FournisseurSso,
    Invitation,
    JetonMcp,
    JetonScim,
    LivraisonWebhook,
    NoteOperateur,
    Operateur,
    Ordre,
    Passkey,
    ReglagePlateforme,
    SessionOuverte,
    Utilisateur,
    Webhook,
)
from .operateur import ADMIN, GESTES, Geste, _auteur, _confirmer, _espace, _etat_compte, _etat_espace, _utilisateur, operateur, r
from .operateur_commerce import _csv

GESTES.update(
    {
        "session", "passkey", "secours", "reenrolement", "email", "retrait", "anonymiser", "rgpd",
        "note", "etiquette", "resilier", "rouvrir", "adresse", "ordre", "sessions_masse", "jeton", "integration", "blocage",
    }
)  # fmt: skip
SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$")
ETIQUETTE = re.compile(r"^[a-z0-9][a-z0-9 _-]{0,30}$")
CIBLES = ("utilisateur", "espace")
BLOCABLES = ("draft", "waiting", "retenu")  # ordres pas encore remis à l'agent


async def suivi_depuis(s: AsyncSession) -> int | None:
    """Date à partir de laquelle connexions et adresses sont enregistrées (déploiement de la V3) ; rien avant."""
    x = await s.get(ReglagePlateforme, "suivi_acces_depuis")
    return (x.valeur or {}).get("v") if x else None


def _mode(passkey_id: str) -> str:
    return "secours" if passkey_id.startswith("secours:") else "sso" if passkey_id.startswith("sso:") else "passkey"


def _vue_session(so: SessionOuverte, courante: str | None = None) -> dict:
    sid = so.jeton_sha256.hex()
    return {
        "id": sid,
        "mode": _mode(so.passkey_id),
        "cree_le": so.cree_le,
        "expire_le": so.expire_le,
        "vu_le": so.vu_le,
        "ip": so.ip,
        "navigateur": so.navigateur,
        "hote": so.hote,
        "courante": sid == courante,
    }


def _session_courante(req: Request) -> str | None:
    """Empreinte de la session de l'opérateur (pour ne jamais la fermer par erreur)."""
    from .auth import _jeton
    from .crypto import de64

    j = _jeton(req)
    try:
        return sha256(de64(j)).hex() if j else None
    except ValueError:
        return None


async def _dernier_proprietaire(s: AsyncSession, u: Utilisateur) -> bool:
    """Le compte est-il le dernier propriétaire actif d'un espace encore actif ? (On ne le retire alors jamais.)"""
    if u.role_espace != "proprietaire" or u.espace.supprime_le is not None or u.espace.resilie_le is not None:
        return False
    autres = (
        await s.execute(
            select(func.count())
            .select_from(Utilisateur)
            .where(Utilisateur.espace_id == u.espace_id, Utilisateur.id != u.id, Utilisateur.role_espace == "proprietaire", Utilisateur.retire_le.is_(None))
        )
    ).scalar_one()
    return autres == 0


async def _notes(s: AsyncSession, genre: str, cid: str) -> dict:
    notes = (
        await s.execute(select(NoteOperateur).where(NoteOperateur.cible_type == genre, NoteOperateur.cible_id == cid).order_by(NoteOperateur.cree_le.desc()))
    ).scalars()
    auteurs = {}
    lignes = []
    for n in notes:
        if n.cree_par not in auteurs:
            a = await s.get(Utilisateur, n.cree_par)
            auteurs[n.cree_par] = a.nom if a else n.cree_par
        lignes.append({"id": n.id, "texte": n.texte, "cree_le": n.cree_le, "par": auteurs[n.cree_par]})
    etiquettes = (
        await s.execute(select(EtiquetteOperateur.etiquette).where(EtiquetteOperateur.cible_type == genre, EtiquetteOperateur.cible_id == cid).order_by(EtiquetteOperateur.etiquette))  # noqa: E501
    ).scalars().all()  # fmt: skip
    return {"notes": lignes, "etiquettes": list(etiquettes)}


# ── 1. Comptes : fiche complète ─────────────────────────────────────────────
@r.get("/utilisateurs/{uid}/fiche")
async def fiche_compte(uid: str, req: Request, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    u = await _utilisateur(s, uid)
    t = maintenant()
    pks = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id).order_by(Passkey.rang))).scalars().all()
    codes = (await s.execute(select(CodeSecours).where(CodeSecours.utilisateur_id == u.id))).scalars().all()
    sessions = (
        (await s.execute(select(SessionOuverte).where(SessionOuverte.utilisateur_id == u.id, SessionOuverte.expire_le > t).order_by(SessionOuverte.cree_le.desc())))
        .scalars()
        .all()
    )
    connexions = (await s.execute(select(Connexion).where(Connexion.utilisateur_id == u.id).order_by(Connexion.at.desc()).limit(50))).scalars().all()
    jetons = (await s.execute(select(JetonMcp).where(JetonMcp.utilisateur_id == u.id).order_by(JetonMcp.cree_le.desc()))).scalars().all()
    appareils = (
        await s.execute(select(AppareilPush, Passkey.libelle).join(Passkey, Passkey.id == AppareilPush.passkey_id).where(AppareilPush.utilisateur_id == u.id))
    ).all()
    op = await s.get(Operateur, u.id)
    return {
        "id": u.id,
        "nom": u.nom,
        "email": u.email,
        "etat": _etat_compte(u),
        "cree_le": u.cree_le,
        "verrouille_le": u.verrouille_le,
        "retire_le": u.retire_le,
        "reenrolement_le": u.reenrolement_le,
        "vous": u.id == c.utilisateur.id,
        "dernier_proprietaire": await _dernier_proprietaire(s, u),
        # Un compte appartient à un seul espace ; son rôle dans la CONSOLE (propriétaire, gestionnaire, membre). Les rôles
        # de signataire par environnement vivent chez l'agent (core.member.set) et ne se changent pas d'ici.
        "espaces": [{"id": u.espace.id, "slug": u.espace.slug, "nom": u.espace.nom, "etat": _etat_espace(u.espace), "role": u.role_espace, "membre": u.etat}],
        "operateur": op.role if op else None,
        "telephone": f"…{u.telephone[-2:]}" if u.telephone else None,
        "passkeys": [
            {
                "rang": p.rang,
                "libelle": p.libelle,
                "cree_le": p.cree_le,
                "utilise_le": p.utilise_le,
                "suspendue": bool(p.suspendue_le),
                "desactivee_le": p.desactivee_le,
                "desactivee_motif": p.desactivee_motif,
                "en_attente": bool(p.en_attente_le),
                "domaine": p.rp_id,
            }
            for p in pks
        ],
        "codes_secours": {"total": len(codes), "restants": sum(1 for x in codes if x.utilise_le is None), "cree_le": min((x.cree_le for x in codes), default=None)},
        "sessions": [_vue_session(x, _session_courante(req)) for x in sessions],
        "connexions": [{"at": x.at, "ip": x.ip, "navigateur": x.navigateur, "methode": x.methode, "succes": x.succes, "raison": x.raison} for x in connexions],
        "jetons_mcp": [
            {
                "id": j.id,
                "nom": j.nom,
                "portee": j.portee,
                "cree_le": j.cree_le,
                "expire_le": j.expire_le,
                "revoque_le": j.revoque_le,
                "utilise_le": j.utilise_le,
                "appels": j.appels,
            }
            for j in jetons
        ],
        "appareils": [{"passkey": lib, "plateforme": a.plateforme, "cree_le": a.cree_le, "maj_le": a.maj_le} for a, lib in appareils],
        "suivi_depuis": await suivi_depuis(s),
        **await _notes(s, "utilisateur", u.id),
    }


async def _fermer_sessions(s: AsyncSession, *conditions) -> int:
    return (await s.execute(delete(SessionOuverte).where(*conditions))).rowcount


def _sid(sid: str) -> bytes:
    try:
        b = bytes.fromhex(sid)
    except ValueError:
        raise HTTPException(404, "Session introuvable.") from None
    if len(b) != 32:
        raise HTTPException(404, "Session introuvable.")
    return b


@r.post("/utilisateurs/{uid}/sessions/{sid}/fermeture")
async def fermer_une_session(uid: str, sid: str, x: Geste, req: Request, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    u = await _utilisateur(s, uid)
    so = await s.get(SessionOuverte, _sid(sid))
    if so is None or so.utilisateur_id != u.id:
        raise HTTPException(404, "Session introuvable.")
    if sid == _session_courante(req):
        raise HTTPException(409, "C'est votre session en cours : déconnectez-vous.")
    await _confirmer(s, c, x.confirmation, "session", sid)
    await s.delete(so)
    await journal.inscrire(s, u.espace_id, "operateur.session_fermee", {**_auteur(c), "utilisateur": u.id, "ouverte_le": so.cree_le, "ip": so.ip})
    await s.commit()
    return {"fermee": True}


class Desactivation(Geste):
    desactivee: bool
    motif: str = Field(default="", max_length=200)


@r.post("/utilisateurs/{uid}/passkeys/{rang}/desactivation")
async def desactiver_passkey(uid: str, rang: int, x: Desactivation, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Désactivée POUR LE CENTRAL : plus de session, plus de confirmation, ses signatures ne passent plus par le central ;
    ses sessions ouvertes sont fermées et ses signatures retirées des ordres pas encore remis. La confiance des agents
    ne change pas (core.trust.remove, signé depuis l'espace, l'y retire)."""
    u = await _utilisateur(s, uid)
    pk = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id, Passkey.rang == rang))).scalar_one_or_none()
    if pk is None:
        raise HTTPException(404, "Passkey introuvable.")
    if x.desactivee == (pk.desactivee_le is not None):
        raise HTTPException(409, "Cette passkey est déjà dans cet état.")
    if x.desactivee:
        if len(x.motif.strip()) < 3:
            raise HTTPException(422, {"champ": "motif", "message": "Indiquez le motif (3 caractères au moins)."})
        actives = (
            await s.execute(
                select(func.count())
                .select_from(Passkey)
                .where(
                    Passkey.utilisateur_id == u.id, Passkey.id != pk.id, Passkey.desactivee_le.is_(None), Passkey.suspendue_le.is_(None), Passkey.en_attente_le.is_(None)
                )
            )
        ).scalar_one()
        if actives == 0 and u.verrouille_le is None:
            raise HTTPException(409, "C'est sa dernière passkey active : verrouillez d'abord le compte, ou exigez un nouvel enrôlement.")
    await _confirmer(s, c, x.confirmation, "passkey", f"{u.id}:{rang}")
    t = maintenant()
    fermees, retirees = 0, []
    if x.desactivee:
        pk.desactivee_le, pk.desactivee_motif = t, " ".join(x.motif.split())
        fermees = await _fermer_sessions(s, SessionOuverte.passkey_id == pk.id)
        ordres = (await s.execute(select(Ordre).where(Ordre.espace_id == u.espace_id, Ordre.statut.in_(BLOCABLES)).with_for_update())).scalars().all()
        from .routes_ordres import _enveloppe

        for o in ordres:
            restantes = [a for a in o.approbations or [] if a.get("credential_id") != pk.id]
            if len(restantes) != len(o.approbations or []):
                o.approbations = restantes
                o.enveloppe = _enveloppe(o)
                if o.statut != "draft":
                    o.statut = "draft"
                retirees.append(o.id)
    else:
        pk.desactivee_le = pk.desactivee_motif = None
    await journal.inscrire(
        s,
        u.espace_id,
        "operateur.passkey_desactivee" if x.desactivee else "operateur.passkey_reactivee",
        {**_auteur(c), "utilisateur": u.id, "passkey": pk.libelle, "motif": pk.desactivee_motif, "sessions_fermees": fermees, "signatures_retirees": retirees},
    )
    await s.commit()
    return {"desactivee": x.desactivee, "sessions_fermees": fermees, "signatures_retirees": retirees}


@r.post("/utilisateurs/{uid}/codes-secours/invalidation")
async def invalider_codes(uid: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    u = await _utilisateur(s, uid)
    await _confirmer(s, c, x.confirmation, "secours", u.id)
    n = (await s.execute(delete(CodeSecours).where(CodeSecours.utilisateur_id == u.id, CodeSecours.utilise_le.is_(None)))).rowcount
    fermees = await _fermer_sessions(s, SessionOuverte.utilisateur_id == u.id, SessionOuverte.passkey_id.like("secours:%"))
    await journal.inscrire(s, u.espace_id, "operateur.codes_secours_invalides", {**_auteur(c), "utilisateur": u.id, "codes": n, "sessions_fermees": fermees})
    await s.commit()
    return {"codes_invalides": n, "sessions_fermees": fermees}


class Reenrolement(Geste):
    exige: bool


@r.post("/utilisateurs/{uid}/reenrolement")
async def exiger_reenrolement(uid: str, x: Reenrolement, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """À sa prochaine requête, le compte ne peut plus qu'ajouter une passkey (auth.courant) ; ses sessions en cours sont
    fermées. Aucun moyen d'entrer n'est remis à l'opérateur : le membre se connecte comme d'habitude (passkey ou code de
    secours) puis enregistre son nouvel appareil."""
    u = await _utilisateur(s, uid)
    if u.id == c.utilisateur.id:
        raise HTTPException(409, "Ajoutez vous-même une passkey depuis Appareils.")
    if x.exige == (u.reenrolement_le is not None):
        raise HTTPException(409, "Le compte est déjà dans cet état.")
    await _confirmer(s, c, x.confirmation, "reenrolement", u.id)
    fermees = 0
    if x.exige:
        u.reenrolement_le = maintenant()
        fermees = await _fermer_sessions(s, SessionOuverte.utilisateur_id == u.id)
    else:
        u.reenrolement_le = None
    await journal.inscrire(
        s, u.espace_id, "operateur.reenrolement_exige" if x.exige else "operateur.reenrolement_leve", {**_auteur(c), "utilisateur": u.id, "sessions_fermees": fermees}
    )
    await s.commit()
    return {"reenrolement_le": u.reenrolement_le, "sessions_fermees": fermees}


class NouvelEmail(Geste):
    email: EmailStr


@r.post("/utilisateurs/{uid}/email")
async def changer_email(uid: str, x: NouvelEmail, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Changement direct (Kantama n'envoie pas d'e-mail de vérification) : ancienne et nouvelle adresse au journal.
    L'adresse ne sert qu'à se reconnaître : aucune connexion ne s'ouvre par e-mail."""
    u = await _utilisateur(s, uid)
    nouveau = str(x.email).lower()
    if nouveau == u.email:
        raise HTTPException(409, "C'est déjà son adresse.")
    if (await s.execute(select(Utilisateur.id).where(Utilisateur.email == nouveau))).scalar_one_or_none():
        raise HTTPException(409, "Un autre compte a déjà cette adresse.")
    await _confirmer(s, c, x.confirmation, "email", u.id)
    ancien, u.email = u.email, nouveau
    await journal.inscrire(s, u.espace_id, "operateur.email_change", {**_auteur(c), "utilisateur": u.id, "ancien": ancien, "nouveau": nouveau})
    await s.commit()
    return {"email": u.email}


@r.post("/utilisateurs/{uid}/retrait")
async def retirer_compte(uid: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Le compte ne s'ouvre plus (retire_le), ses sessions sont fermées. Ses passkeys restent connues des agents tant que
    l'espace ne signe pas core.member.remove : l'écran le rappelle."""
    u = await _utilisateur(s, uid)
    if u.id == c.utilisateur.id:
        raise HTTPException(409, "Vous ne pouvez pas retirer votre propre compte.")
    if u.retire_le is not None:
        raise HTTPException(409, "Ce compte est déjà retiré.")
    if await _dernier_proprietaire(s, u):
        raise HTTPException(
            409, "C'est le dernier propriétaire d'un espace actif : on ne le retire pas (résiliez l'espace, ou faites d'abord nommer un autre propriétaire)."
        )
    await _confirmer(s, c, x.confirmation, "retrait", u.id)
    u.retire_le = maintenant()
    fermees = await _fermer_sessions(s, SessionOuverte.utilisateur_id == u.id)
    await journal.inscrire(s, u.espace_id, "operateur.compte_retire", {**_auteur(c), "utilisateur": u.id, "sessions_fermees": fermees})
    await s.commit()
    return {"etat": _etat_compte(u), "sessions_fermees": fermees}


@r.post("/utilisateurs/{uid}/export-rgpd")
async def export_rgpd(uid: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Données personnelles et métadonnées du compte (droit d'accès) : jamais une clé, un jeton, une empreinte de code."""
    u = await _utilisateur(s, uid)
    await _confirmer(s, c, x.confirmation, "rgpd", u.id)
    pks = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id).order_by(Passkey.rang))).scalars().all()
    sessions = (await s.execute(select(SessionOuverte).where(SessionOuverte.utilisateur_id == u.id))).scalars().all()
    connexions = (await s.execute(select(Connexion).where(Connexion.utilisateur_id == u.id).order_by(Connexion.at))).scalars().all()
    jetons = (await s.execute(select(JetonMcp).where(JetonMcp.utilisateur_id == u.id))).scalars().all()
    appareils = (await s.execute(select(AppareilPush).where(AppareilPush.utilisateur_id == u.id))).scalars().all()
    evts = (
        await s.execute(select(Evenement.type, Evenement.at).where(Evenement.espace_id == u.espace_id, Evenement.donnees["par"].astext == u.id).order_by(Evenement.at))
    ).all()  # fmt: skip
    t = maintenant()
    donnees = {
        "export": {"genere_le": t, "par": "support Kantama", "format": "kantama/export-rgpd/v1"},
        "compte": {
            "id": u.id, "nom": u.nom, "email": u.email, "cree_le": u.cree_le, "espace": u.espace.slug, "role": u.role_espace, "etat": _etat_compte(u),
            "telephone": u.telephone, "telephone_verifie_le": u.telephone_verifie_le, "preferences_alertes": u.alertes,
            "sso": {"emetteur": u.sso_emetteur} if u.sso_emetteur else None, "retire_le": u.retire_le,
        },
        "passkeys": [{"libelle": p.libelle, "cree_le": p.cree_le, "utilise_le": p.utilise_le, "domaine": p.rp_id} for p in pks],
        "sessions": [{"cree_le": x.cree_le, "expire_le": x.expire_le, "ip": x.ip, "navigateur": x.navigateur, "mode": _mode(x.passkey_id)} for x in sessions],
        "connexions": [{"at": x.at, "ip": x.ip, "navigateur": x.navigateur, "methode": x.methode, "succes": x.succes} for x in connexions],
        "jetons_mcp": [{"nom": j.nom, "portee": j.portee, "cree_le": j.cree_le, "revoque_le": j.revoque_le} for j in jetons],
        "appareils_notifications": [{"plateforme": a.plateforme, "cree_le": a.cree_le} for a in appareils],
        "activite": [{"type": ty, "at": at} for ty, at in evts],
    }  # fmt: skip
    await journal.inscrire(s, u.espace_id, "operateur.export_rgpd", {**_auteur(c), "utilisateur": u.id})
    await s.commit()
    return donnees


class Anonymisation(Geste):
    email_saisi: str = Field(max_length=254)


@r.post("/utilisateurs/{uid}/anonymisation")
async def anonymiser(uid: str, x: Anonymisation, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """IRRÉVERSIBLE (double confirmation : l'adresse retapée + la passkey). Nom, adresse, téléphone, identités SSO/SCIM
    effacés ; compte retiré ; sessions fermées ; passkeys désactivées ; codes de secours, appareils et jetons supprimés ou
    révoqués. Le journal chaîné est conservé (preuve) ; il ne référence le compte que par son identifiant."""
    u = await _utilisateur(s, uid)
    if u.id == c.utilisateur.id:
        raise HTTPException(409, "Vous ne pouvez pas anonymiser votre propre compte.")
    if u.email.startswith("anonyme+"):
        raise HTTPException(409, "Ce compte est déjà anonymisé.")
    if await _dernier_proprietaire(s, u):
        raise HTTPException(409, "C'est le dernier propriétaire d'un espace actif : on ne l'anonymise pas.")
    if x.email_saisi.strip().lower() != u.email:
        raise HTTPException(422, {"champ": "email_saisi", "message": "Retapez exactement l'adresse actuelle du compte."})
    await _confirmer(s, c, x.confirmation, "anonymiser", u.id)
    t = maintenant()
    u.nom, u.email = "Compte anonymisé", f"anonyme+{u.id}@anonymise.invalid"
    u.telephone = u.telephone_verifie_le = u.alertes = None
    u.sso_emetteur = u.sso_sub = u.scim_externe = None
    u.retire_le = u.retire_le or t
    u.reenrolement_le = None
    for p in (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id))).scalars():
        p.libelle, p.desactivee_le, p.desactivee_motif = "appareil", p.desactivee_le or t, "anonymisation du compte"
    fermees = await _fermer_sessions(s, SessionOuverte.utilisateur_id == u.id)
    await s.execute(delete(CodeSecours).where(CodeSecours.utilisateur_id == u.id))
    await s.execute(delete(AppareilPush).where(AppareilPush.utilisateur_id == u.id))
    for j in (await s.execute(select(JetonMcp).where(JetonMcp.utilisateur_id == u.id, JetonMcp.revoque_le.is_(None)))).scalars():
        j.revoque_le, j.revoque_par = t, c.utilisateur.id
    await s.execute(delete(Connexion).where(Connexion.utilisateur_id == u.id))  # adresses IP : données personnelles
    await journal.inscrire(s, u.espace_id, "operateur.compte_anonymise", {**_auteur(c), "utilisateur": u.id, "sessions_fermees": fermees})
    await s.commit()
    return {"etat": _etat_compte(u), "nom": u.nom}


# ── Notes et étiquettes du support (tout opérateur) ─────────────────────────
class NouvelleNote(Geste):
    cible_type: str = Field(max_length=12)
    cible_id: str = Field(max_length=24)
    texte: str = Field(min_length=1, max_length=2000)


async def _cible(s: AsyncSession, genre: str, cid: str) -> str:
    """Espace (journal de la note) de la cible."""
    if genre == "utilisateur":
        return (await _utilisateur(s, cid)).espace_id
    if genre == "espace":
        return (await _espace(s, cid)).id
    raise HTTPException(422, "Cible inconnue.")


@r.post("/notes", status_code=201)
async def ajouter_note(x: NouvelleNote, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    esp = await _cible(s, x.cible_type, x.cible_id)
    await _confirmer(s, c, x.confirmation, "note", x.cible_id)
    n = NoteOperateur(id=identifiant("not"), cible_type=x.cible_type, cible_id=x.cible_id, texte=x.texte.strip(), cree_le=maintenant(), cree_par=c.utilisateur.id)
    s.add(n)
    await journal.inscrire(s, esp, "operateur.note", {**_auteur(c), "cible": x.cible_id, "note": n.id})
    await s.commit()
    return await _notes(s, x.cible_type, x.cible_id)


@r.post("/notes/{nid}/suppression")
async def supprimer_note(nid: str, x: Geste, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    n = await s.get(NoteOperateur, nid)
    if n is None:
        raise HTTPException(404, "Note introuvable.")
    esp = await _cible(s, n.cible_type, n.cible_id)
    await _confirmer(s, c, x.confirmation, "note", n.cible_id)
    await s.delete(n)
    await journal.inscrire(s, esp, "operateur.note_supprimee", {**_auteur(c), "cible": n.cible_id, "note": n.id})
    await s.commit()
    return await _notes(s, n.cible_type, n.cible_id)


class Etiquettes(Geste):
    cible_type: str = Field(max_length=12)
    cible_id: str = Field(max_length=24)
    etiquettes: list[str] = Field(max_length=12)


@r.put("/etiquettes")
async def regler_etiquettes(x: Etiquettes, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    esp = await _cible(s, x.cible_type, x.cible_id)
    voulues = sorted({" ".join(e.lower().split()) for e in x.etiquettes if e.strip()})
    for e in voulues:
        if not ETIQUETTE.match(e):
            raise HTTPException(422, {"champ": "etiquettes", "message": f"Étiquette « {e} » : 1 à 31 caractères, minuscules, chiffres, espace, tiret."})
    await _confirmer(s, c, x.confirmation, "etiquette", x.cible_id)
    await s.execute(delete(EtiquetteOperateur).where(EtiquetteOperateur.cible_type == x.cible_type, EtiquetteOperateur.cible_id == x.cible_id))
    t = maintenant()
    for e in voulues:
        s.add(EtiquetteOperateur(cible_type=x.cible_type, cible_id=x.cible_id, etiquette=e, cree_le=t, cree_par=c.utilisateur.id))
    await journal.inscrire(s, esp, "operateur.etiquettes", {**_auteur(c), "cible": x.cible_id, "etiquettes": voulues})
    await s.commit()
    return await _notes(s, x.cible_type, x.cible_id)


# ── 2. Espaces : compléments, résiliation, réouverture, adresse ─────────────
@r.get("/espaces/{espace_id}/complements")
async def complements_espace(espace_id: str, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    ordres = (await s.execute(select(Ordre).where(Ordre.espace_id == e.id).order_by(Ordre.cree_le.desc()).limit(50))).scalars().all()
    alertes = (await s.execute(select(Alerte).where(Alerte.espace_id == e.id).order_by(Alerte.ouverte_le.desc()).limit(50))).scalars().all()
    canaux = (await s.execute(select(Canal).where(Canal.espace_id == e.id).order_by(Canal.cree_le))).scalars().all()
    w = await s.get(Webhook, e.id)
    d = (await s.execute(select(Domaine).where(Domaine.espace_id == e.id))).scalar_one_or_none()
    sso = await s.get(FournisseurSso, e.id)
    scim = await s.get(JetonScim, e.id)
    evts = (await s.execute(select(Evenement).where(Evenement.espace_id == e.id).order_by(Evenement.seq.desc()).limit(100))).scalars().all()
    return {
        "ordres": [_vue_ordre(o, e.slug) for o in ordres],
        "alertes": [_vue_alerte(a, e.slug) for a in alertes],
        # Canaux : jamais leur cible (adresse, jeton), seulement leur état.
        "canaux": [
            {
                "id": k.id,
                "type": k.type,
                "libelle": k.libelle,
                "actif": k.actif,
                "dernier_envoi": k.dernier_envoi,
                "dernier_ok": k.dernier_ok,
                "derniere_erreur": k.derniere_erreur,
            }
            for k in canaux
        ],
        "webhook": {"cree_le": w.cree_le, "desactive_le": w.desactive_le} if w else None,
        "domaine": {"nom": d.nom, "verifie_le": d.verifie_le, "actif_le": d.actif_le} if d else None,
        "sso": {"nom": sso.nom, "actif": sso.actif, "obligatoire": sso.obligatoire, "provisionnement": sso.provisionnement} if sso else None,
        "scim": {"cree_le": scim.cree_le, "utilise_le": scim.utilise_le} if scim else None,
        "journal": [{"seq": v.seq, "type": v.type, "at": v.at, "par": (v.donnees or {}).get("par"), "resume": _resume(v.donnees)} for v in evts],
        "resilie_le": e.resilie_le,
        "lecture_jusqua": cycle.lecture_jusqua(e) if e.resilie_le else None,
        **await _notes(s, "espace", e.id),
    }


class Resiliation(Geste):
    adresse: str = Field(max_length=48)
    motif: str = Field(min_length=3, max_length=200)


@r.post("/espaces/{espace_id}/resiliation")
async def resilier_espace(espace_id: str, x: Resiliation, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Résiliation PAR L'EXPLOITANT : l'espace passe en lecture seule (lot D) pendant 30 jours, puis il est supprimé par
    la boucle du central. Ordres ouverts abandonnés, invitations révoquées, facturation arrêtée. Contrairement à la
    résiliation par le client, aucune fermeture n'est envoyée aux agents (core.space.close est un ordre signé par
    l'espace) : ils ne reçoivent simplement plus rien. Réversible pendant les 30 jours (réouverture)."""
    e = await _espace(s, espace_id)
    if e.id == c.espace_id:
        raise HTTPException(409, "Vous ne pouvez pas résilier votre propre espace.")
    if cycle.resilie(e):
        raise HTTPException(409, "Cet espace est déjà résilié.")
    if x.adresse.strip() != e.slug:
        raise HTTPException(422, {"champ": "adresse", "message": f"Tapez exactement l'adresse de l'espace : {e.slug}"})
    await _confirmer(s, c, x.confirmation, "resilier", e.id)
    t = maintenant()
    e.resilie_le, e.resilie_par = t, c.utilisateur.id
    e.formule_suivante = e.formule_suivante_le = None
    abandonnes = []
    for o in (await s.execute(select(Ordre).where(Ordre.espace_id == e.id, Ordre.statut.in_(cycle.OUVERTS)))).scalars():
        o.statut = "abandoned"
        abandonnes.append(o.id)
        await journal.inscrire(s, e.id, "ordre.abandonne", {"ordre": o.id, "par": c.utilisateur.id, "raison": "résiliation de l'espace par le support"})
    for inv in (await s.execute(select(Invitation).where(Invitation.espace_id == e.id, Invitation.utilisee_le.is_(None), Invitation.revoquee_le.is_(None)))).scalars():
        inv.revoquee_le = t
    facturation = await cycle._arreter_facturation(s, e, t)
    motif = " ".join(x.motif.split())
    await journal.inscrire(
        s, e.id, "espace.resilie",
        {"par": c.utilisateur.id, "nom": "support Kantama", "par_operateur": True, "motif": motif, "lecture_jusqua": cycle.lecture_jusqua(e), "ordres_abandonnes": abandonnes, **facturation},  # noqa: E501
    )  # fmt: skip
    await journal.inscrire(s, e.id, "operateur.espace_resilie", {**_auteur(c), "motif": motif})
    await s.commit()
    return {"etat": _etat_espace(e), "lecture_jusqua": cycle.lecture_jusqua(e), "ordres_abandonnes": abandonnes}


@r.post("/espaces/{espace_id}/reouverture")
async def rouvrir_espace(espace_id: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Même effet que la réouverture par le client (cycle.rouvrir) : retour en Solo, pendant les 30 jours de lecture."""
    e = await _espace(s, espace_id)
    if not cycle.resilie(e):
        raise HTTPException(409, "Cet espace n'est pas résilié.")
    await _confirmer(s, c, x.confirmation, "rouvrir", e.id)
    res = await cycle.rouvrir(s, c, e)
    await journal.inscrire(s, e.id, "operateur.espace_rouvert", {**_auteur(c)})
    await s.commit()
    return {"etat": _etat_espace(e), **res}


class Adresse(Geste):
    adresse: str = Field(max_length=48)


@r.post("/espaces/{espace_id}/adresse")
async def changer_adresse(espace_id: str, x: Adresse, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Nouvelle adresse (slug) : connexion par code de secours, SSO et invitations passent désormais par elle ; l'ancienne
    redevient libre. Les passkeys ne changent pas (elles ne dépendent pas de l'adresse)."""
    e = await _espace(s, espace_id)
    slug = x.adresse.strip().lower()
    if not SLUG.match(slug):
        raise HTTPException(422, {"champ": "adresse", "message": "Adresse d'espace : 3 à 32 caractères, minuscules, chiffres et tirets."})
    if slug == e.slug:
        raise HTTPException(409, "C'est déjà son adresse.")
    if (await s.execute(select(Espace.id).where(Espace.slug == slug))).scalar_one_or_none():
        raise HTTPException(409, "Cette adresse est déjà prise.")
    await _confirmer(s, c, x.confirmation, "adresse", e.id)
    ancienne, e.slug = e.slug, slug
    await journal.inscrire(s, e.id, "operateur.adresse_changee", {**_auteur(c), "ancienne": ancienne, "nouvelle": slug})
    await s.commit()
    return {"slug": e.slug}


# ── 3. Ordres de la plateforme ──────────────────────────────────────────────
def _vue_ordre(o: Ordre, slug: str | None) -> dict:
    """Métadonnées seulement : jamais les octets signés, l'enveloppe, les paramètres ni le résultat."""
    return {
        "id": o.id,
        "espace": slug,
        "espace_id": o.espace_id,
        "projet": o.projet,
        "env": o.env,
        "action": o.action,
        "statut": o.statut,
        "niveau": o.niveau,
        "cree_le": o.cree_le,
        "transmis_le": o.transmis_le,
        "expire_le": o.expire_le,
        "signatures": len(o.approbations or []),
        "prepare_par": o.prepare_par,
        "bloquable": o.statut in BLOCABLES,
    }


def _periode(du: int | None, au: int | None, colonne):
    conds = []
    if du:
        conds.append(colonne >= du)
    if au:
        conds.append(colonne <= au)
    return conds


@r.get("/ordres")
async def ordres_plateforme(
    espace: str = "", projet: str = "", action: str = "", statut: str = "", du: int | None = None, au: int | None = None,
    c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function"),
):  # fmt: skip
    q = select(Ordre, Espace.slug).join(Espace, Espace.id == Ordre.espace_id).order_by(Ordre.cree_le.desc()).limit(200)
    if espace.strip():
        q = q.where(Espace.slug == espace.strip())
    if projet.strip():
        q = q.where(Ordre.projet == projet.strip())
    if action.strip():
        q = q.where(Ordre.action.like(f"{action.strip()}%"))
    if statut.strip():
        q = q.where(Ordre.statut == statut.strip())
    q = q.where(*_periode(du, au, Ordre.cree_le))
    return {"ordres": [_vue_ordre(o, slug) for o, slug in (await s.execute(q)).all()], "bloquables": list(BLOCABLES)}


class Blocage(Geste):
    motif: str = Field(min_length=3, max_length=200)


@r.post("/ordres/{ordre_id}/blocage")
async def bloquer_ordre(ordre_id: str, x: Blocage, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Un ordre pas encore remis à l'agent (brouillon, en attente, retenu) est abandonné : il ne partira jamais (la remise
    ne prend que les ordres « waiting »). Un ordre déjà transmis ne se rattrape pas d'ici."""
    o = (await s.execute(select(Ordre).where(Ordre.id == ordre_id).with_for_update())).scalar_one_or_none()
    if o is None:
        raise HTTPException(404, "Ordre introuvable.")
    if o.statut not in BLOCABLES:
        raise HTTPException(409, "Cet ordre a déjà été transmis à l'agent (ou il est terminé) : il ne se bloque plus d'ici.")
    await _confirmer(s, c, x.confirmation, "ordre", o.id)
    avant, o.statut = o.statut, "abandoned"
    motif = " ".join(x.motif.split())
    await journal.inscrire(s, o.espace_id, "ordre.abandonne", {"ordre": o.id, "par": c.utilisateur.id, "raison": f"bloqué par le support de Kantama : {motif}"})
    await journal.inscrire(s, o.espace_id, "operateur.ordre_bloque", {**_auteur(c), "ordre": o.id, "statut_avant": avant, "motif": motif})
    await s.commit()
    return {"statut": o.statut}


# ── 4. Sessions de la plateforme ────────────────────────────────────────────
@r.get("/sessions")
async def sessions_plateforme(req: Request, espace: str = "", c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    q = (
        select(SessionOuverte, Utilisateur, Espace.slug)
        .join(Utilisateur, Utilisateur.id == SessionOuverte.utilisateur_id)
        .join(Espace, Espace.id == Utilisateur.espace_id)
        .where(SessionOuverte.expire_le > maintenant())
        .order_by(SessionOuverte.vu_le.desc().nulls_last(), SessionOuverte.cree_le.desc())
        .limit(500)
    )
    if espace.strip():
        q = q.where(Espace.slug == espace.strip())
    courante = _session_courante(req)
    return {
        "sessions": [
            {**_vue_session(so, courante), "compte": {"id": u.id, "nom": u.nom, "email": u.email}, "espace": slug} for so, u, slug in (await s.execute(q)).all()
        ],
        "suivi_depuis": await suivi_depuis(s),
    }


@r.post("/sessions/{sid}/fermeture")
async def fermer_session(sid: str, x: Geste, req: Request, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    so = await s.get(SessionOuverte, _sid(sid))
    if so is None:
        raise HTTPException(404, "Session introuvable.")
    if sid == _session_courante(req):
        raise HTTPException(409, "C'est votre session en cours : déconnectez-vous.")
    await _confirmer(s, c, x.confirmation, "session", sid)
    u = await s.get(Utilisateur, so.utilisateur_id)
    await s.delete(so)
    await journal.inscrire(s, u.espace_id, "operateur.session_fermee", {**_auteur(c), "utilisateur": u.id, "ouverte_le": so.cree_le, "ip": so.ip})
    await s.commit()
    return {"fermee": True}


class FermetureMasse(Geste):
    espace_id: str | None = Field(default=None, max_length=24)


@r.post("/sessions/fermeture-masse")
async def fermer_sessions_masse(x: FermetureMasse, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Toutes les sessions d'un espace, ou de toute la plateforme ; jamais celles de l'opérateur qui agit."""
    cible = x.espace_id or "plateforme"
    conds = [SessionOuverte.utilisateur_id != c.utilisateur.id]
    if x.espace_id:
        e = await _espace(s, x.espace_id)
        conds.append(SessionOuverte.utilisateur_id.in_(select(Utilisateur.id).where(Utilisateur.espace_id == e.id)))
    await _confirmer(s, c, x.confirmation, "sessions_masse", cible)
    n = await _fermer_sessions(s, *conds)
    await journal.inscrire(s, x.espace_id or c.espace_id, "operateur.sessions_fermees_masse", {**_auteur(c), "perimetre": cible, "sessions": n})
    await s.commit()
    return {"sessions_fermees": n}


# ── 5. Jetons et intégrations ───────────────────────────────────────────────
@r.get("/integrations")
async def integrations(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    jetons = (
        await s.execute(
            select(JetonMcp, Espace.slug, Utilisateur.nom)
            .join(Espace, Espace.id == JetonMcp.espace_id)
            .join(Utilisateur, Utilisateur.id == JetonMcp.utilisateur_id)
            .order_by(JetonMcp.revoque_le.is_not(None), JetonMcp.cree_le.desc())
            .limit(300)
        )
    ).all()
    webhooks = (await s.execute(select(Webhook, Espace.slug).join(Espace, Espace.id == Webhook.espace_id))).all()
    derniere = {}
    for w, _ in webhooks:
        lv = (
            await s.execute(select(LivraisonWebhook).where(LivraisonWebhook.espace_id == w.espace_id).order_by(LivraisonWebhook.at.desc()).limit(1))
        ).scalar_one_or_none()
        derniere[w.espace_id] = lv
    canaux = (
        await s.execute(select(Canal, Espace.slug).join(Espace, Espace.id == Canal.espace_id).order_by(Canal.dernier_ok.is_(False).desc(), Canal.cree_le.desc()))
    ).all()
    domaines = (await s.execute(select(Domaine, Espace.slug).join(Espace, Espace.id == Domaine.espace_id))).all()
    ssos = (await s.execute(select(FournisseurSso, Espace.slug).join(Espace, Espace.id == FournisseurSso.espace_id))).all()
    scims = (await s.execute(select(JetonScim, Espace.slug).join(Espace, Espace.id == JetonScim.espace_id))).all()
    return {
        "jetons_mcp": [
            {
                "id": j.id, "espace": slug, "compte": nom, "nom": j.nom, "portee": j.portee, "cree_le": j.cree_le, "expire_le": j.expire_le,
                "revoque_le": j.revoque_le, "utilise_le": j.utilise_le, "appels": j.appels, "actif": j.revoque_le is None and j.expire_le > t,
            }
            for j, slug, nom in jetons
        ],
        "webhooks": [
            {
                "espace_id": w.espace_id, "espace": slug, "cree_le": w.cree_le, "desactive_le": w.desactive_le,
                "derniere": {"at": derniere[w.espace_id].at, "ok": derniere[w.espace_id].ok, "statut_http": derniere[w.espace_id].statut_http} if derniere[w.espace_id] else None,  # noqa: E501
            }
            for w, slug in webhooks
        ],
        "canaux": [
            {
                "id": k.id, "espace": slug, "espace_id": k.espace_id, "type": k.type, "libelle": k.libelle, "actif": k.actif, "dernier_envoi": k.dernier_envoi,
                "dernier_ok": k.dernier_ok, "derniere_erreur": k.derniere_erreur, "en_erreur": k.actif and k.dernier_ok is False,
            }
            for k, slug in canaux
        ],
        "domaines": [{"espace_id": d.espace_id, "espace": slug, "nom": d.nom, "verifie_le": d.verifie_le, "actif_le": d.actif_le} for d, slug in domaines],
        "sso": [{"espace_id": f.espace_id, "espace": slug, "nom": f.nom, "actif": f.actif, "obligatoire": f.obligatoire, "provisionnement": f.provisionnement} for f, slug in ssos],  # noqa: E501
        "scim": [{"espace_id": j.espace_id, "espace": slug, "cree_le": j.cree_le, "utilise_le": j.utilise_le} for j, slug in scims],
    }  # fmt: skip


@r.post("/jetons-mcp/{jid}/revocation")
async def revoquer_jeton(jid: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    j = await s.get(JetonMcp, jid)
    if j is None:
        raise HTTPException(404, "Jeton introuvable.")
    if j.revoque_le is not None:
        raise HTTPException(409, "Ce jeton est déjà révoqué.")
    await _confirmer(s, c, x.confirmation, "jeton", j.id)
    j.revoque_le, j.revoque_par = maintenant(), c.utilisateur.id
    await journal.inscrire(s, j.espace_id, "operateur.jeton_mcp_revoque", {**_auteur(c), "jeton": j.id, "nom": j.nom})
    await s.commit()
    return {"revoque_le": j.revoque_le}


async def _integration(s: AsyncSession, c: Courant, conf, espace_id: str, evenement: str, detail: dict) -> None:
    await _confirmer(s, c, conf, "integration", espace_id)
    await journal.inscrire(s, espace_id, evenement, {**_auteur(c), **detail})


@r.post("/webhooks/{espace_id}/desactivation")
async def desactiver_webhook(espace_id: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    w = await s.get(Webhook, espace_id)
    if w is None:
        raise HTTPException(404, "Aucun webhook.")
    if w.desactive_le is not None:
        raise HTTPException(409, "Ce webhook est déjà désactivé.")
    await _integration(s, c, x.confirmation, espace_id, "operateur.webhook_desactive", {})
    w.desactive_le = maintenant()
    await s.commit()
    return {"desactive_le": w.desactive_le}


@r.post("/canaux/{canal_id}/desactivation")
async def desactiver_canal(canal_id: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    k = await s.get(Canal, canal_id)
    if k is None:
        raise HTTPException(404, "Canal introuvable.")
    if not k.actif:
        raise HTTPException(409, "Ce canal est déjà désactivé.")
    await _integration(s, c, x.confirmation, k.espace_id, "operateur.canal_desactive", {"canal": k.id, "libelle": k.libelle})
    k.actif = False
    await s.commit()
    return {"actif": False}


@r.post("/domaines/{espace_id}/retrait-verification")
async def retirer_domaine(espace_id: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Le domaine personnalisé n'est plus vérifié ni actif : il répond 421 (hôte inconnu) et ses sessions sont fermées ;
    l'espace le revérifie lui-même (nouvel enregistrement TXT)."""
    d = (await s.execute(select(Domaine).where(Domaine.espace_id == espace_id))).scalar_one_or_none()
    if d is None:
        raise HTTPException(404, "Aucun domaine personnalisé.")
    if d.verifie_le is None and d.actif_le is None:
        raise HTTPException(409, "Ce domaine n'est déjà plus vérifié.")
    await _integration(s, c, x.confirmation, espace_id, "operateur.domaine_retire", {"domaine": d.nom})
    d.verifie_le = d.actif_le = d.actif_par = None
    n = await _fermer_sessions(s, SessionOuverte.hote == d.nom)
    from . import domaines

    domaines.oublier()
    await s.commit()
    return {"retire": True, "sessions_fermees": n}


@r.post("/sso/{espace_id}/desactivation")
async def desactiver_sso(espace_id: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Incident chez le fournisseur : le SSO est coupé (ni connexion ni obligation). Les passkeys et codes de secours
    restent la porte des membres ; l'espace le réactive lui-même."""
    f = await s.get(FournisseurSso, espace_id)
    if f is None:
        raise HTTPException(404, "Aucun SSO.")
    if not f.actif and not f.obligatoire:
        raise HTTPException(409, "Le SSO est déjà désactivé.")
    await _integration(s, c, x.confirmation, espace_id, "operateur.sso_desactive", {"fournisseur": f.nom})
    f.actif, f.obligatoire = False, False
    n = await _fermer_sessions(s, SessionOuverte.passkey_id == f"sso:{espace_id}")
    await s.commit()
    return {"actif": False, "sessions_fermees": n}


@r.post("/scim/{espace_id}/revocation")
async def revoquer_scim(espace_id: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    j = await s.get(JetonScim, espace_id)
    if j is None:
        raise HTTPException(404, "Aucun jeton SCIM.")
    await _integration(s, c, x.confirmation, espace_id, "operateur.scim_revoque", {"debut": j.debut})
    await s.delete(j)
    await s.commit()
    return {"revoque": True}


# ── 6. Sécurité ─────────────────────────────────────────────────────────────
@r.get("/securite")
async def securite(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    echecs = (
        await s.execute(
            select(Connexion, Utilisateur.email, Espace.slug)
            .outerjoin(Utilisateur, Utilisateur.id == Connexion.utilisateur_id)
            .outerjoin(Espace, Espace.id == Connexion.espace_id)
            .where(Connexion.succes.is_(False))
            .order_by(Connexion.at.desc())
            .limit(100)
        )
    ).all()

    async def top(depuis: int) -> list[dict]:
        q = (
            select(Connexion.ip, func.count(), func.max(Connexion.at))
            .where(Connexion.succes.is_(False), Connexion.at >= depuis, Connexion.ip.is_not(None))
            .group_by(Connexion.ip)
            .order_by(func.count().desc())
            .limit(20)
        )
        return [{"ip": ip, "echecs": n, "dernier": d} for ip, n, d in (await s.execute(q)).all()]

    verrouilles = (await s.execute(select(Utilisateur, Espace.slug).join(Espace, Espace.id == Utilisateur.espace_id).where(Utilisateur.verrouille_le.is_not(None)))).all()
    desactivees = (
        await s.execute(
            select(Passkey, Utilisateur.email).join(Utilisateur, Utilisateur.id == Passkey.utilisateur_id).where(Passkey.desactivee_le.is_not(None)).order_by(Passkey.desactivee_le.desc())  # noqa: E501
        )
    ).all()  # fmt: skip
    blocages = (await s.execute(select(BlocageIp).order_by(BlocageIp.cree_le.desc()).limit(200))).scalars().all()
    return {
        "suivi_depuis": await suivi_depuis(s),
        "echecs": [
            {"at": x.at, "ip": x.ip, "navigateur": x.navigateur, "methode": x.methode, "raison": x.raison, "compte": email, "espace": slug} for x, email, slug in echecs
        ],
        "ip_24h": await top(t - 86400),
        "ip_7j": await top(t - 7 * 86400),
        "verrouilles": [{"id": u.id, "nom": u.nom, "email": u.email, "espace": slug, "verrouille_le": u.verrouille_le} for u, slug in verrouilles],
        "passkeys_desactivees": [{"compte": email, "libelle": p.libelle, "desactivee_le": p.desactivee_le, "motif": p.desactivee_motif} for p, email in desactivees],
        "blocages": [
            {
                "id": b.id, "plage": b.plage, "motif": b.motif, "agents": b.agents, "cree_le": b.cree_le, "fin_le": b.fin_le, "retire_le": b.retire_le, "refus": b.refus,
                "actif": b.retire_le is None and (b.fin_le is None or b.fin_le > t),
            }
            for b in blocages
        ],
    }  # fmt: skip


class NouveauBlocage(Geste):
    plage: str = Field(max_length=64)
    motif: str = Field(min_length=3, max_length=200)
    fin_le: int | None = None
    agents: bool = False


@r.post("/blocages", status_code=201)
async def bloquer_ip(x: NouveauBlocage, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    try:
        reseau = ipaddress.ip_network(x.plage.strip(), strict=False)
    except ValueError:
        raise HTTPException(422, {"champ": "plage", "message": "Adresse ou plage invalide (ex. 203.0.113.7 ou 203.0.113.0/24)."}) from None
    if reseau.prefixlen < (16 if reseau.version == 4 else 32):
        raise HTTPException(422, {"champ": "plage", "message": "Plage trop large (au plus /16 en IPv4, /32 en IPv6)."})
    if x.fin_le is not None and x.fin_le <= maintenant():
        raise HTTPException(422, {"champ": "fin_le", "message": "La date de fin doit être dans le futur."})
    mienne = acces.origine().ip
    if mienne and ipaddress.ip_address(mienne).version == reseau.version and ipaddress.ip_address(mienne) in reseau:
        raise HTTPException(409, "Cette plage contient votre propre adresse : vous vous bloqueriez.")
    plage = str(reseau)
    # Confirmée sur la saisie telle qu'elle est (ce que l'écran a montré à l'opérateur) ; enregistrée normalisée.
    await _confirmer(s, c, x.confirmation, "blocage", x.plage.strip())
    b = BlocageIp(id=identifiant("blq"), plage=plage, motif=" ".join(x.motif.split()), agents=x.agents, cree_le=maintenant(), cree_par=c.utilisateur.id, fin_le=x.fin_le)
    s.add(b)
    await journal.inscrire(s, c.espace_id, "operateur.ip_bloquee", {**_auteur(c), "plage": plage, "motif": b.motif, "agents": x.agents, "fin_le": x.fin_le})
    await s.commit()
    acces.oublier()
    return {"id": b.id, "plage": plage}


@r.post("/blocages/{bid}/retrait")
async def retirer_blocage(bid: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    b = await s.get(BlocageIp, bid)
    if b is None:
        raise HTTPException(404, "Blocage introuvable.")
    if b.retire_le is not None:
        raise HTTPException(409, "Ce blocage est déjà retiré.")
    await _confirmer(s, c, x.confirmation, "blocage", b.id)
    b.retire_le = maintenant()
    await journal.inscrire(s, c.espace_id, "operateur.ip_debloquee", {**_auteur(c), "plage": b.plage})
    await s.commit()
    acces.oublier()
    return {"retire_le": b.retire_le}


# ── 7. Alertes de la plateforme ─────────────────────────────────────────────
def _vue_alerte(a: Alerte, slug: str | None) -> dict:
    return {
        "id": a.id, "espace": slug, "espace_id": a.espace_id, "projet": a.projet, "regle": a.regle, "titre": a.titre, "gravite": a.gravite, "etat": a.etat,
        "ouverte_le": a.ouverte_le, "maj_le": a.maj_le, "resolue_le": a.resolue_le, "prise_par": a.prise_par_nom,
    }  # fmt: skip


@r.get("/alertes")
async def alertes_plateforme(
    etat: str = "ouvertes", espace: str = "", gravite: str = "", regle: str = "", du: int | None = None, au: int | None = None,
    c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function"),
):  # fmt: skip
    q = select(Alerte, Espace.slug).join(Espace, Espace.id == Alerte.espace_id).order_by(Alerte.ouverte_le.desc()).limit(300)
    if etat == "ouvertes":
        q = q.where(Alerte.resolue_le.is_(None))
    elif etat == "resolues":
        q = q.where(Alerte.resolue_le.is_not(None))
    if espace.strip():
        q = q.where(Espace.slug == espace.strip())
    if gravite.strip():
        q = q.where(Alerte.gravite == gravite.strip())
    if regle.strip():
        q = q.where(Alerte.regle == regle.strip())
    q = q.where(*_periode(du, au, Alerte.ouverte_le))
    lignes = (await s.execute(q)).all()
    return {"alertes": [_vue_alerte(a, slug) for a, slug in lignes]}


# ── 8. Journal : recherche avancée et export ────────────────────────────────
def _resume(donnees: dict | None) -> str:
    return json.dumps(donnees or {}, ensure_ascii=False, separators=(",", ":"))[:300]


def _requete_journal(espace: str, utilisateur: str, type: str, du: int | None, au: int | None, texte: str, operateur_seul: bool):
    q = select(Evenement, Espace.slug).join(Espace, Espace.id == Evenement.espace_id).order_by(Evenement.at.desc(), Evenement.id.desc())
    if operateur_seul:
        q = q.where(Evenement.type.like("operateur.%"))
    if espace.strip():
        q = q.where(Espace.slug == espace.strip())
    if utilisateur.strip():
        u = utilisateur.strip()
        q = q.where(or_(Evenement.donnees["par"].astext == u, Evenement.donnees["utilisateur"].astext == u))
    if type.strip():
        q = q.where(Evenement.type.like(f"{type.strip()}%"))
    if texte.strip():
        from sqlalchemy import String, cast

        q = q.where(cast(Evenement.donnees, String).ilike(f"%{texte.strip()}%"))
    return q.where(*_periode(du, au, Evenement.at))


@r.get("/journal/recherche")
async def rechercher_journal(
    espace: str = "", utilisateur: str = "", type: str = "", du: int | None = None, au: int | None = None, texte: str = "", operateur_seul: bool = False,
    c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function"),
):  # fmt: skip
    lignes = (await s.execute(_requete_journal(espace, utilisateur, type, du, au, texte, operateur_seul).limit(300))).all()
    return {
        "evenements": [
            {
                "espace": slug,
                "seq": v.seq,
                "type": v.type,
                "at": v.at,
                "par": (v.donnees or {}).get("par"),
                "operateur": (v.donnees or {}).get("operateur"),
                "resume": _resume(v.donnees),
            }
            for v, slug in lignes
        ]
    }


@r.get("/journal/export.csv")
async def exporter_journal(
    espace: str = "", utilisateur: str = "", type: str = "", du: int | None = None, au: int | None = None, texte: str = "", operateur_seul: bool = False,
    c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function"),
):  # fmt: skip
    lignes = (await s.execute(_requete_journal(espace, utilisateur, type, du, au, texte, operateur_seul).limit(20000))).all()
    return _csv(
        "journal-recherche",
        ["espace", "seq", "type", "at", "par", "operateur", "donnees"],
        [[slug, v.seq, v.type, v.at, (v.donnees or {}).get("par"), (v.donnees or {}).get("operateur"), _resume(v.donnees)] for v, slug in lignes],
    )
