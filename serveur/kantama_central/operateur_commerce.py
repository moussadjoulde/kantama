"""Back-office opérateur V2 : le commerce et l'exploitation de la plateforme.

Forfaits sur mesure (versionnés), contrats par espace, dérogations ponctuelles, prix publics, facturation manuelle
(factures, virements, avoirs), codes promo, création d'un espace pour un client, révocation d'agent, équipe
d'opérateurs et exports CSV. Mêmes règles que operateur.py : 404 hors opérateur, rôle vérifié sur chaque geste,
chaque geste confirmé par la passkey de l'opérateur et inscrit au journal chaîné avec son auteur. Rien ici ne lit un
secret chiffré de bout en bout, ne signe un ordre au nom d'un espace, ni ne permet de se faire passer pour quelqu'un :
le propriétaire d'un espace créé pour un client crée lui-même sa passkey.

Décisions :
- Versions de forfait : modifier un forfait crée une version ; un contrat reste FIGÉ sur la version signée (le client
  a accepté ces droits-là, à ce prix-là). Le passer à la dernière version est un geste explicite, confirmé et journalisé.
- Échéance d'un contrat sans renouvellement : formules.droits() rend aussitôt la formule `retour` (aucune tâche à
  attendre). Avec renouvellement automatique, le contrat reste actif au-delà de sa date de fin jusqu'à ce qu'on y mette
  fin. Mettre fin à un contrat pose la formule `retour` (même chemin que l'administration).
- Codes promo : appliqués au passage à Équipe (checkout carte ou mobile money) par une ligne de remise ; comptés au
  paiement VALIDÉ seulement, pas à l'ouverture de la page du prestataire.
"""

from __future__ import annotations

import csv
import io
import re
import secrets as _secrets
from urllib.parse import quote

from fastapi import Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import facturation, formules, journal, plateforme
from .auth import Courant
from .config import reglages, url_console
from .connexions import registre
from .crypto import identifiant, maintenant, sha256
from .db import session
from .modeles import (
    Agent,
    CodePromo,
    Contrat,
    Espace,
    Evenement,
    Facture,
    Forfait,
    ForfaitVersion,
    Invitation,
    Operateur,
    Paiement,
    Passkey,
    ReglagePlateforme,
    Utilisateur,
)
from .operateur import ADMIN, FINANCE, ROLES, Geste, _auteur, _confirmer, _espace, _etat_espace, operateur, r

DEVISES = ("EUR", "GNF", "USD")
PERIODES = ("mois", "an")
MODES = ("par_membre", "forfaitaire")
NOM = re.compile(r"^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$")
CODE = re.compile(r"^[A-Z0-9][A-Z0-9_-]{2,31}$")
SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$")


def _propre(x: str | None, n: int) -> str | None:
    v = " ".join((x or "").split())[:n]
    return v or None


def _droits_valides(d: dict) -> dict:
    try:
        return formules.valider_droits(d)
    except ValueError as e:
        raise HTTPException(422, {"champ": "droits", "message": str(e)}) from None


# ── Catalogue des droits (formulaire) ───────────────────────────────────────
LIBELLES = {
    "membres": ("Limites", "Membres"),
    "projets": ("Limites", "Projets"),
    "agents": ("Limites", "Agents (serveurs)"),
    "canaux_notification": ("Limites", "Canaux d'alerte"),
    "tableaux": ("Limites", "Tableaux enregistrés"),
    "retention_journaux_j": ("Journaux et sauvegardes", "Rétention de l'activité (jours)"),
    "restaurations": ("Journaux et sauvegardes", "Essais de restauration automatiques"),
    "export_activite": ("Journaux et sauvegardes", "Export de l'activité"),
    "roles_par_environnement": ("Équipe et accès", "Rôles par environnement"),
    "signataires_multiples": ("Équipe et accès", "Plusieurs signataires"),
    "sso": ("Équipe et accès", "Authentification unique (SSO)"),
    "scim": ("Équipe et accès", "Provisionnement SCIM"),
    "acces_urgence": ("Équipe et accès", "Accès d'urgence"),
    "revue_acces": ("Équipe et accès", "Revue des accès"),
    "domaine_personnalise": ("Équipe et accès", "Domaine et marque personnalisés"),
    "politiques": ("Contrôle", "Politiques de l'agent"),
    "procedures": ("Contrôle", "Procédures"),
    "ordres_planifies": ("Contrôle", "Ordres planifiés"),
    "hors_ligne": ("Contrôle", "Agent hors ligne (ordres en différé)"),
    "derive": ("Contrôle", "Dérive"),
    "conformite": ("Contrôle", "Rapport de conformité"),
    "budgets_couts": ("Contrôle", "Budgets et coûts"),
    "alertes_sms": ("Surveillance", "Alertes SMS et push"),
    "ressources_hote": ("Surveillance", "Ressources du serveur"),
    "branchements_suivi": ("Surveillance", "Branchements de suivi"),
    "securite_hote": ("Surveillance", "Sécurité de l'hôte"),
    "interrupteurs": ("Exploitation", "Interrupteurs"),
    "hebergeur": ("Exploitation", "Connecteur hébergeur"),
    "console_sql": ("Exploitation", "Console de base de données"),
    "conteneurs": ("Exploitation", "Conteneurs (arrêt, mise à l'échelle)"),
    "fichiers_config": ("Exploitation", "Fichiers de configuration"),
}


@r.get("/catalogue", dependencies=[Depends(formules.exiger_payante)])
async def catalogue(c: Courant = Depends(operateur)):
    """Champs des droits, groupés et libellés, et les formules modèles avec leurs valeurs : de quoi bâtir le formulaire."""
    from dataclasses import asdict

    champs = formules.champs_droits()
    return {
        "champs": [
            {"nom": k, "genre": g, "groupe": LIBELLES.get(k, ("Autres", k))[0], "libelle": LIBELLES.get(k, ("Autres", k))[1], "choix": list(formules.CHOIX.get(k, ()))}
            for k, g in champs.items()
        ],
        "modeles": [{"nom": n, "libelle": d.libelle, "droits": {k: v for k, v in asdict(d).items() if k in champs}} for n, d in formules.DROITS.items()],
        "devises": DEVISES,
        "periodes": PERIODES,
        "modes": MODES,
        "roles": ROLES,
    }


# ── Forfaits ────────────────────────────────────────────────────────────────
def _vue_forfait(f: Forfait, contrats: int = 0) -> dict:
    return {
        "id": f.id,
        "nom": f.nom,
        "libelle": f.libelle,
        "base": f.base,
        "version": f.version,
        "droits": f.droits,
        "prix": f.prix,
        "devise": f.devise,
        "periode": f.periode,
        "mode": f.mode,
        "cree_le": f.cree_le,
        "maj_le": f.maj_le,
        "archive_le": f.archive_le,
        "contrats_actifs": contrats,
    }


class SaisieForfait(Geste):
    nom: str = Field(max_length=48)
    libelle: str = Field(min_length=2, max_length=80)
    base: str = Field(max_length=16)
    droits: dict = Field(default_factory=dict)
    prix: int = Field(ge=0, le=10**12)
    devise: str = Field(max_length=3)
    periode: str = Field(max_length=8)
    mode: str = Field(max_length=16)


def _valider_forfait(x: SaisieForfait) -> dict:
    if x.base not in formules.DROITS:
        raise HTTPException(422, {"champ": "base", "message": "Formule modèle inconnue."})
    if x.devise not in DEVISES or x.periode not in PERIODES or x.mode not in MODES:
        raise HTTPException(422, {"champ": "prix", "message": "Devise, période ou mode de prix inconnu."})
    return _droits_valides(x.droits)


async def _actifs_par_forfait(s: AsyncSession) -> dict:
    t = maintenant()
    q = (
        select(Contrat.forfait_id, func.count())
        .where(Contrat.termine_le.is_(None), Contrat.debut <= t, (Contrat.fin.is_(None)) | (Contrat.fin > t) | Contrat.renouvellement)
        .group_by(Contrat.forfait_id)
    )
    return dict((await s.execute(q)).all())


@r.get("/forfaits", dependencies=[Depends(formules.exiger_payante)])
async def forfaits(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    n = await _actifs_par_forfait(s)
    lignes = (await s.execute(select(Forfait).order_by(Forfait.archive_le.is_not(None), Forfait.libelle))).scalars().all()
    return {"forfaits": [_vue_forfait(f, n.get(f.id, 0)) for f in lignes]}


@r.get("/forfaits/{fid}", dependencies=[Depends(formules.exiger_payante)])
async def forfait(fid: str, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    f = await _forfait(s, fid)
    versions = (await s.execute(select(ForfaitVersion).where(ForfaitVersion.forfait_id == f.id).order_by(ForfaitVersion.version.desc()))).scalars().all()
    contrats = (await s.execute(select(Contrat, Espace.slug).join(Espace, Espace.id == Contrat.espace_id).where(Contrat.forfait_id == f.id))).all()
    return {
        **_vue_forfait(f, (await _actifs_par_forfait(s)).get(f.id, 0)),
        "versions": [
            {
                "version": v.version,
                "libelle": v.libelle,
                "base": v.base,
                "droits": v.droits,
                "prix": v.prix,
                "devise": v.devise,
                "periode": v.periode,
                "mode": v.mode,
                "cree_le": v.cree_le,
            }
            for v in versions
        ],
        "contrats": [_vue_contrat(k, slug) for k, slug in contrats],
    }


async def _forfait(s: AsyncSession, fid: str) -> Forfait:
    f = await s.get(Forfait, fid)
    if f is None:
        raise HTTPException(404, "Forfait introuvable.")
    return f


def _version(f: Forfait, par: str, t: int) -> ForfaitVersion:
    return ForfaitVersion(
        forfait_id=f.id,
        version=f.version,
        libelle=f.libelle,
        base=f.base,
        droits=f.droits,
        prix=f.prix,
        devise=f.devise,
        periode=f.periode,
        mode=f.mode,
        cree_le=t,
        cree_par=par,
    )


@r.post("/forfaits", status_code=201, dependencies=[Depends(formules.exiger_payante)])
async def creer_forfait(x: SaisieForfait, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    if not NOM.match(x.nom):
        raise HTTPException(422, {"champ": "nom", "message": "Nom : 3 à 48 caractères, minuscules, chiffres et tirets."})
    droits = _valider_forfait(x)
    if (await s.execute(select(Forfait).where(Forfait.nom == x.nom))).scalar_one_or_none():
        raise HTTPException(409, {"champ": "nom", "message": "Un forfait porte déjà ce nom."})
    await _confirmer(s, c, x.confirmation, "forfait", x.nom)
    t = maintenant()
    f = Forfait(
        id=identifiant("frf"),
        nom=x.nom,
        libelle=_propre(x.libelle, 80),
        base=x.base,
        version=1,
        droits=droits,
        prix=x.prix,
        devise=x.devise,
        periode=x.periode,
        mode=x.mode,
        cree_le=t,
        cree_par=c.utilisateur.id,
        maj_le=t,
    )
    s.add(f)
    await s.flush()
    s.add(_version(f, c.utilisateur.id, t))
    await journal.inscrire(s, c.espace_id, "operateur.forfait_cree", {**_auteur(c), "forfait": f.id, "nom": f.nom, "base": f.base, "prix": f.prix, "devise": f.devise})
    await s.commit()
    return _vue_forfait(f)


@r.put("/forfaits/{fid}", dependencies=[Depends(formules.exiger_payante)])
async def modifier_forfait(fid: str, x: SaisieForfait, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    f = await _forfait(s, fid)
    if f.archive_le is not None:
        raise HTTPException(409, "Ce forfait est archivé : il ne se modifie plus.")
    droits = _valider_forfait(x)
    await _confirmer(s, c, x.confirmation, "forfait", f.id)
    t = maintenant()
    f.libelle, f.base, f.droits, f.prix, f.devise, f.periode, f.mode = _propre(x.libelle, 80), x.base, droits, x.prix, x.devise, x.periode, x.mode
    f.version, f.maj_le = f.version + 1, t
    s.add(_version(f, c.utilisateur.id, t))
    await journal.inscrire(s, c.espace_id, "operateur.forfait_modifie", {**_auteur(c), "forfait": f.id, "version": f.version})
    await s.commit()
    return _vue_forfait(f, (await _actifs_par_forfait(s)).get(f.id, 0))


@r.post("/forfaits/{fid}/archive", dependencies=[Depends(formules.exiger_payante)])
async def archiver_forfait(fid: str, x: Geste, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    """Archivé : plus proposé pour un nouveau contrat ; les contrats en cours continuent (rien n'est retiré à un client)."""
    f = await _forfait(s, fid)
    if f.archive_le is not None:
        raise HTTPException(409, "Ce forfait est déjà archivé.")
    await _confirmer(s, c, x.confirmation, "forfait", f.id)
    f.archive_le = maintenant()
    await journal.inscrire(s, c.espace_id, "operateur.forfait_archive", {**_auteur(c), "forfait": f.id})
    await s.commit()
    return _vue_forfait(f)


# ── Contrats ────────────────────────────────────────────────────────────────
def _vue_contrat(k: Contrat, slug: str | None = None) -> dict:
    t = maintenant()
    actif = k.termine_le is None and k.debut <= t and (k.renouvellement or k.fin is None or k.fin > t)
    return {
        "id": k.id,
        "espace": slug,
        "espace_id": k.espace_id,
        "forfait_id": k.forfait_id,
        "version": k.version,
        "debut": k.debut,
        "fin": k.fin,
        "renouvellement": k.renouvellement,
        "retour": k.retour,
        "reference": k.reference,
        "notes": k.notes,
        "cree_le": k.cree_le,
        "termine_le": k.termine_le,
        "etat": "termine" if k.termine_le else "actif" if actif else "a_venir" if k.debut > t else "echu",
    }


def _reflet(k: Contrat, v: ForfaitVersion) -> dict:
    """Ce que formules.droits() lit sur l'espace, sans requête."""
    return {
        "id": k.id,
        "forfait_id": k.forfait_id,
        "version": k.version,
        "libelle": v.libelle,
        "base": v.base,
        "droits": v.droits,
        "debut": k.debut,
        "fin": k.fin,
        "renouvellement": k.renouvellement,
        "retour": k.retour,
    }


class SaisieContrat(Geste):
    forfait_id: str = Field(max_length=24)
    debut: int | None = None
    fin: int | None = None
    renouvellement: bool = False
    retour: str | None = Field(default=None, max_length=16)
    reference: str | None = Field(default=None, max_length=80)
    notes: str | None = Field(default=None, max_length=500)


@r.post("/espaces/{espace_id}/contrats", status_code=201, dependencies=[Depends(formules.exiger_payante)])
async def attribuer_contrat(espace_id: str, x: SaisieContrat, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    f = await _forfait(s, x.forfait_id)
    if f.archive_le is not None:
        raise HTTPException(409, "Ce forfait est archivé : choisissez-en un autre.")
    t = maintenant()
    debut = x.debut or t
    if x.fin is not None and x.fin <= debut:
        raise HTTPException(422, {"champ": "fin", "message": "La fin doit suivre le début."})
    retour = x.retour or e.formule or "solo"
    if retour not in formules.DROITS:
        raise HTTPException(422, {"champ": "retour", "message": "Formule de retour inconnue."})
    await _confirmer(s, c, x.confirmation, "contrat", e.id)
    # Un seul contrat en cours par espace : le précédent s'arrête là.
    for ancien in (await s.execute(select(Contrat).where(Contrat.espace_id == e.id, Contrat.termine_le.is_(None)))).scalars():
        ancien.termine_le, ancien.termine_par = t, c.utilisateur.id
    k = Contrat(
        id=identifiant("ctr"),
        espace_id=e.id,
        forfait_id=f.id,
        version=f.version,
        debut=debut,
        fin=x.fin,
        renouvellement=x.renouvellement,
        retour=retour,
        reference=_propre(x.reference, 80),
        notes=_propre(x.notes, 500),
        cree_le=t,
        cree_par=c.utilisateur.id,
    )
    s.add(k)
    await s.flush()
    v = await s.get(ForfaitVersion, (f.id, f.version))
    e.contrat = _reflet(k, v)
    await journal.inscrire(
        s, e.id, "operateur.contrat_attribue", {**_auteur(c), "contrat": k.id, "forfait": f.nom, "version": k.version, "debut": debut, "fin": x.fin, "retour": retour}
    )
    if formules.droits(e).projets is None or formules.contrat_actif(e):
        await formules.admettre_projets(s, e.id)
    await s.commit()
    return _vue_contrat(k, e.slug)


async def _contrat(s: AsyncSession, cid: str) -> tuple[Contrat, Espace]:
    k = await s.get(Contrat, cid)
    if k is None:
        raise HTTPException(404, "Contrat introuvable.")
    return k, await _espace(s, k.espace_id)


@r.post("/contrats/{cid}/fin", dependencies=[Depends(formules.exiger_payante)])
async def terminer_contrat(cid: str, x: Geste, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    k, e = await _contrat(s, cid)
    if k.termine_le is not None:
        raise HTTPException(409, "Ce contrat est déjà terminé.")
    await _confirmer(s, c, x.confirmation, "contrat", e.id)
    t = maintenant()
    k.termine_le, k.termine_par = t, c.utilisateur.id
    if (e.contrat or {}).get("id") == k.id:
        e.contrat = None
    if e.formule != k.retour:
        await formules.changer(s, e, k.retour, "administration", c.utilisateur.id, f"fin du contrat {k.id}", t)
    await journal.inscrire(s, e.id, "operateur.contrat_termine", {**_auteur(c), "contrat": k.id, "retour": k.retour})
    await s.commit()
    return _vue_contrat(k, e.slug)


@r.post("/contrats/{cid}/version", dependencies=[Depends(formules.exiger_payante)])
async def mettre_a_jour_contrat(cid: str, x: Geste, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    """Passe un contrat à la dernière version de son forfait (geste explicite : par défaut, un contrat reste figé)."""
    k, e = await _contrat(s, cid)
    f = await _forfait(s, k.forfait_id)
    if k.termine_le is not None or k.version == f.version:
        raise HTTPException(409, "Ce contrat est terminé ou déjà sur la dernière version.")
    await _confirmer(s, c, x.confirmation, "contrat", e.id)
    avant, k.version = k.version, f.version
    if (e.contrat or {}).get("id") == k.id:
        e.contrat = _reflet(k, await s.get(ForfaitVersion, (f.id, f.version)))
    await journal.inscrire(s, e.id, "operateur.contrat_version", {**_auteur(c), "contrat": k.id, "de": avant, "vers": k.version})
    await s.commit()
    return _vue_contrat(k, e.slug)


# ── Dérogations ─────────────────────────────────────────────────────────────
class SaisieDerogation(Geste):
    droits: dict
    fin: int | None = None
    motif: str = Field(min_length=3, max_length=200)


@r.post("/espaces/{espace_id}/derogations", status_code=201, dependencies=[Depends(formules.exiger_payante)])
async def deroger(espace_id: str, x: SaisieDerogation, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    droits = _droits_valides(x.droits)
    if not droits:
        raise HTTPException(422, {"champ": "droits", "message": "Aucun droit à déroger."})
    t = maintenant()
    if x.fin is not None and x.fin <= t:
        raise HTTPException(422, {"champ": "fin", "message": "La fin d'une dérogation est dans le futur."})
    await _confirmer(s, c, x.confirmation, "derogation", e.id)
    d = {"id": identifiant("drg"), "droits": droits, "fin": x.fin, "motif": _propre(x.motif, 200), "par": c.utilisateur.id, "le": t}
    e.derogations = [*(e.derogations or []), d]
    await journal.inscrire(s, e.id, "operateur.derogation", {**_auteur(c), "derogation": d["id"], "droits": droits, "fin": x.fin, "motif": d["motif"]})
    await formules.admettre_projets(s, e.id)
    await s.commit()
    return d


@r.post("/espaces/{espace_id}/derogations/{did}/retrait", dependencies=[Depends(formules.exiger_payante)])
async def retirer_derogation(espace_id: str, did: str, x: Geste, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    e = await _espace(s, espace_id)
    if not any(d.get("id") == did for d in e.derogations or []):
        raise HTTPException(404, "Dérogation introuvable.")
    await _confirmer(s, c, x.confirmation, "derogation", e.id)
    e.derogations = [d for d in e.derogations or [] if d.get("id") != did]
    await journal.inscrire(s, e.id, "operateur.derogation_retiree", {**_auteur(c), "derogation": did})
    await s.commit()
    return {"derogations": e.derogations}


@r.get("/espaces/{espace_id}/commerce", dependencies=[Depends(formules.exiger_payante)])
async def commerce_espace(espace_id: str, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    """Contrats (historique), dérogations et droits effectifs d'un espace."""
    from dataclasses import asdict

    e = await _espace(s, espace_id)
    contrats = (await s.execute(select(Contrat).where(Contrat.espace_id == e.id).order_by(Contrat.cree_le.desc()))).scalars().all()
    noms = dict((await s.execute(select(Forfait.id, Forfait.libelle))).all())
    t = maintenant()
    return {
        "contrats": [{**_vue_contrat(k, e.slug), "forfait": noms.get(k.forfait_id)} for k in contrats],
        "derogations": [{**d, "active": d.get("fin") is None or d["fin"] > t} for d in e.derogations or []],
        "droits": asdict(formules.droits(e)),
        "contrat_actif": formules.contrat_actif(e),
    }


# ── Prix publics ────────────────────────────────────────────────────────────
@r.get("/prix", dependencies=[Depends(formules.exiger_payante)])
async def prix(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    v = await plateforme.lire(s, frais=True)
    rg = reglages()
    return {
        "prix": {k: {"pose": v.get(k), "configuration": getattr(rg, k), "effectif": v.get(k) if isinstance(v.get(k), int) else getattr(rg, k)} for k in plateforme.PRIX}
    }


class SaisiePrix(Geste):
    prix_eur_membre_mois: int | None = Field(default=None, ge=0, le=10**9)
    prix_eur_membre_an: int | None = Field(default=None, ge=0, le=10**10)
    prix_gnf_membre_mois: int | None = Field(default=None, ge=0, le=10**12)
    prix_gnf_membre_an: int | None = Field(default=None, ge=0, le=10**13)
    retablir: list[str] = Field(default_factory=list)  # clés rendues à la configuration du serveur


@r.put("/prix", dependencies=[Depends(formules.exiger_payante)])
async def regler_prix(x: SaisiePrix, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    changes = {k: getattr(x, k) for k in plateforme.PRIX if getattr(x, k) is not None}
    for k in x.retablir:
        if k not in plateforme.PRIX:
            raise HTTPException(422, "Prix inconnu.")
        changes[k] = None
    if not changes:
        raise HTTPException(422, "Aucun prix à changer.")
    await _confirmer(s, c, x.confirmation, "prix", "plateforme")
    t, avant = maintenant(), await plateforme.lire(s, frais=True)
    for k, v in changes.items():
        ligne = await s.get(ReglagePlateforme, k)
        if ligne is None:
            s.add(ReglagePlateforme(cle=k, valeur={"v": v}, maj_le=t, maj_par=c.utilisateur.id))
        else:
            ligne.valeur, ligne.maj_le, ligne.maj_par = {"v": v}, t, c.utilisateur.id
    await journal.inscrire(s, c.espace_id, "operateur.prix", {**_auteur(c), "avant": {k: avant.get(k) for k in changes}, "apres": changes})
    await s.commit()
    plateforme.oublier()
    return await prix(c, s)


# ── Facturation manuelle ────────────────────────────────────────────────────
class LigneManuelle(BaseModel):
    libelle: str = Field(min_length=2, max_length=200)
    quantite: int = Field(ge=1, le=100_000)
    unitaire: int = Field(ge=0, le=10**12)


class SaisieFacture(Geste):
    devise: str = Field(max_length=3)
    lignes: list[LigneManuelle] = Field(default_factory=list, max_length=50)
    depuis_contrat: bool = False
    remise_pourcentage: int | None = Field(default=None, ge=1, le=100)
    remise_montant: int | None = Field(default=None, ge=1, le=10**12)
    motif: str | None = Field(default=None, max_length=200)


@r.post("/espaces/{espace_id}/factures", status_code=201, dependencies=[Depends(formules.exiger_payante)])
async def facture_manuelle(espace_id: str, x: SaisieFacture, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    """Facture émise tout de suite (numérotée dans la même séquence F2026-xxxxx), à régler par virement."""
    e = await _espace(s, espace_id)
    if x.devise not in DEVISES:
        raise HTTPException(422, {"champ": "devise", "message": "Devise : EUR, GNF ou USD."})
    lignes = [
        {"genre": "libre", "libelle": _propre(li.libelle, 200), "quantite": li.quantite, "unitaire": li.unitaire, "montant": li.quantite * li.unitaire} for li in x.lignes
    ]
    if x.depuis_contrat:
        k = (e.contrat or {}).get("id") and await s.get(Contrat, e.contrat["id"])
        if not k or not formules.contrat_actif(e):
            raise HTTPException(409, "Cet espace n'a pas de contrat en cours.")
        v = await s.get(ForfaitVersion, (k.forfait_id, k.version))
        if v.devise != x.devise:
            raise HTTPException(409, f"Le forfait est en {v.devise} : facturez dans cette devise.")
        n = len(await facturation.membres_actifs(s, e.id)) if v.mode == "par_membre" else 1
        quoi = f" · {n} membre{'s' if n > 1 else ''}" if v.mode == "par_membre" else ""
        lignes.insert(
            0,
            {
                "genre": "contrat",
                "libelle": f"Forfait {v.libelle} ({'mensuel' if v.periode == 'mois' else 'annuel'}){quoi}",
                "quantite": n,
                "unitaire": v.prix,
                "montant": n * v.prix,
            },
        )
    brut = sum(li["montant"] for li in lignes)
    if x.remise_pourcentage:
        lignes.append(
            {
                "genre": "remise",
                "libelle": f"Remise {x.remise_pourcentage} %",
                "quantite": 1,
                "unitaire": -(brut * x.remise_pourcentage // 100),
                "montant": -(brut * x.remise_pourcentage // 100),
            }
        )
    if x.remise_montant:
        m = min(x.remise_montant, brut)
        lignes.append({"genre": "remise", "libelle": "Remise", "quantite": 1, "unitaire": -m, "montant": -m})
    total = sum(li["montant"] for li in lignes)
    if not lignes or total <= 0:
        raise HTTPException(422, {"champ": "lignes", "message": "Une facture compte au moins une ligne, pour un total positif."})
    await _confirmer(s, c, x.confirmation, "facture", e.id)
    t = maintenant()
    f = Facture(
        id=identifiant("fac"),
        espace_id=e.id,
        genre="manuelle",
        etat="a_regler",
        formule=formules.droits(e).nom,
        cycle="unique",
        devise=x.devise,
        total=total,
        lignes=lignes,
        membres=[],
        cree_le=t,
        motif=_propre(x.motif, 200),
    )
    s.add(f)
    await s.flush()
    await facturation.numeroter(s, f, e, t)
    await journal.inscrire(s, e.id, "operateur.facture_emise", {**_auteur(c), "facture": f.numero, "total": total, "devise": x.devise})
    await s.commit()
    return facturation.resume_facture(f)


async def _facture(s: AsyncSession, fid: str) -> tuple[Facture, Espace]:
    f = await s.get(Facture, fid, with_for_update=True)
    if f is None:
        raise HTTPException(404, "Facture introuvable.")
    return f, await _espace(s, f.espace_id)


class SaisieVirement(Geste):
    reference: str = Field(min_length=2, max_length=128)
    recu_le: int | None = None


@r.post("/factures/{fid}/virement", dependencies=[Depends(formules.exiger_payante)])
async def constater_virement(fid: str, x: SaisieVirement, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    """Virement reçu : la facture est réglée (une facture d'échéance passe par le même chemin que la commande
    d'administration : abonnement prolongé, impayé levé)."""
    f, e = await _facture(s, fid)
    if f.etat != "a_regler":
        raise HTTPException(409, f"Cette facture n'est pas à régler (état : {f.etat}).")
    await _confirmer(s, c, x.confirmation, "facture", e.id)
    t = maintenant()
    if f.genre == "manuelle":
        quand = x.recu_le or t
        s.add(
            Paiement(
                id=identifiant("pai"),
                espace_id=e.id,
                facture_id=f.id,
                prestataire="virement",
                moyen="virement",
                reference=x.reference[:128],
                etat="valide",
                montant=f.total,
                devise=f.devise,
                par=c.utilisateur.id,
                cree_le=t,
                maj_le=t,
                verifie_le=t,
            )
        )
        f.etat, f.payee_le = "payee", quand
    else:
        await facturation.virement(s, e, x.reference, f.numero, None, t)
    await journal.inscrire(s, e.id, "operateur.virement", {**_auteur(c), "facture": f.numero, "reference": x.reference[:128], "montant": f.total, "devise": f.devise})
    await s.commit()
    return facturation.resume_facture(f)


class SaisieAvoir(Geste):
    motif: str = Field(min_length=3, max_length=200)
    montant: int | None = Field(default=None, ge=1, le=10**12)


@r.post("/factures/{fid}/avoir", status_code=201, dependencies=[Depends(formules.exiger_payante)])
async def avoir(fid: str, x: SaisieAvoir, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    """Avoir : facture négative liée à une facture émise (total ou partiel), numérotée dans la même séquence."""
    f, e = await _facture(s, fid)
    if not f.numero or f.total <= 0 or f.genre == "avoir":
        raise HTTPException(409, "Un avoir corrige une facture émise et positive.")
    deja = (await s.execute(select(func.coalesce(func.sum(Facture.total), 0)).where(Facture.avoir_de == f.id))).scalar_one()
    reste = f.total + int(deja)
    montant = x.montant or reste
    if montant > reste:
        raise HTTPException(409, f"L'avoir dépasse ce qui reste de la facture ({reste}).")
    await _confirmer(s, c, x.confirmation, "facture", e.id)
    t = maintenant()
    a = Facture(
        id=identifiant("fac"),
        espace_id=e.id,
        genre="avoir",
        etat="avoir",
        formule=f.formule,
        cycle=f.cycle,
        devise=f.devise,
        total=-montant,
        lignes=[{"genre": "avoir", "libelle": f"Avoir sur la facture {f.numero} : {_propre(x.motif, 200)}", "quantite": 1, "unitaire": -montant, "montant": -montant}],
        membres=[],
        cree_le=t,
        motif=_propre(x.motif, 200),
        avoir_de=f.id,
    )
    s.add(a)
    await s.flush()
    await facturation.numeroter(s, a, e, t)
    if f.etat == "a_regler" and montant == reste:
        f.etat, f.annulee_le, f.motif = "annulee", t, f"annulée par l'avoir {a.numero}"
    await journal.inscrire(s, e.id, "operateur.avoir", {**_auteur(c), "avoir": a.numero, "facture": f.numero, "montant": montant, "devise": f.devise})
    await s.commit()
    return facturation.resume_facture(a)


# ── Codes promo ─────────────────────────────────────────────────────────────
def _vue_code(k: CodePromo) -> dict:
    return {
        "code": k.code,
        "genre": k.genre,
        "valeur": k.valeur,
        "devise": k.devise,
        "debut": k.debut,
        "fin": k.fin,
        "usages_max": k.usages_max,
        "usages": k.usages,
        "formules": k.formules,
        "cree_le": k.cree_le,
        "archive_le": k.archive_le,
    }


@r.get("/codes-promo", dependencies=[Depends(formules.exiger_payante)])
async def codes(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    return {"codes": [_vue_code(k) for k in (await s.execute(select(CodePromo).order_by(CodePromo.cree_le.desc()))).scalars()]}


class SaisieCode(Geste):
    code: str = Field(max_length=32)
    genre: str = Field(max_length=12)
    valeur: int = Field(ge=1, le=10**12)
    devise: str | None = Field(default=None, max_length=3)
    debut: int | None = None
    fin: int | None = None
    usages_max: int | None = Field(default=None, ge=1, le=1_000_000)
    formules: list[str] = Field(default_factory=list)


@r.post("/codes-promo", status_code=201, dependencies=[Depends(formules.exiger_payante)])
async def creer_code(x: SaisieCode, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    code = x.code.strip().upper()
    if not CODE.match(code):
        raise HTTPException(422, {"champ": "code", "message": "Code : 3 à 32 caractères, lettres capitales, chiffres, tirets."})
    if x.genre not in ("pourcentage", "montant"):
        raise HTTPException(422, {"champ": "genre", "message": "Réduction en pourcentage ou en montant."})
    if x.genre == "pourcentage" and x.valeur > 100:
        raise HTTPException(422, {"champ": "valeur", "message": "Un pourcentage va de 1 à 100."})
    if x.genre == "montant" and x.devise not in DEVISES:
        raise HTTPException(422, {"champ": "devise", "message": "Un montant a une devise : EUR, GNF ou USD."})
    if any(f not in formules.DROITS for f in x.formules):
        raise HTTPException(422, {"champ": "formules", "message": "Formule inconnue."})
    if x.fin is not None and x.debut is not None and x.fin <= x.debut:
        raise HTTPException(422, {"champ": "fin", "message": "La fin doit suivre le début."})
    if await s.get(CodePromo, code):
        raise HTTPException(409, {"champ": "code", "message": "Ce code existe déjà."})
    await _confirmer(s, c, x.confirmation, "promo", code)
    k = CodePromo(
        code=code,
        genre=x.genre,
        valeur=x.valeur,
        devise=x.devise if x.genre == "montant" else None,
        debut=x.debut,
        fin=x.fin,
        usages_max=x.usages_max,
        usages=0,
        formules=sorted(set(x.formules)),
        cree_le=maintenant(),
        cree_par=c.utilisateur.id,
    )
    s.add(k)
    await journal.inscrire(s, c.espace_id, "operateur.code_promo", {**_auteur(c), "code": code, "genre": x.genre, "valeur": x.valeur})
    await s.commit()
    return _vue_code(k)


@r.post("/codes-promo/{code}/archive", dependencies=[Depends(formules.exiger_payante)])
async def archiver_code(code: str, x: Geste, c: Courant = Depends(FINANCE), s: AsyncSession = Depends(session, scope="function")):
    k = await s.get(CodePromo, code.upper())
    if k is None:
        raise HTTPException(404, "Code introuvable.")
    if k.archive_le is not None:
        raise HTTPException(409, "Ce code est déjà archivé.")
    await _confirmer(s, c, x.confirmation, "promo", k.code)
    k.archive_le = maintenant()
    await journal.inscrire(s, c.espace_id, "operateur.code_promo_archive", {**_auteur(c), "code": k.code})
    await s.commit()
    return _vue_code(k)


# ── Création d'un espace pour un client ─────────────────────────────────────
class NouvelEspace(Geste):
    slug: str = Field(max_length=32)
    nom: str = Field(min_length=1, max_length=120)
    formule: str = Field(default="solo", max_length=16)
    forfait_id: str | None = Field(default=None, max_length=24)
    email_proprietaire: EmailStr
    nom_proprietaire: str | None = Field(default=None, max_length=120)


@r.post("/espaces", status_code=201)
async def creer_espace(x: NouvelEspace, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Crée l'espace et une invitation NOMINATIVE de son propriétaire : la personne ouvre le lien, crée SA passkey
    et entre propriétaire. L'exploitant ne voit jamais sa passkey et ne peut pas se connecter à sa place."""
    if not SLUG.match(x.slug):
        raise HTTPException(422, {"champ": "slug", "message": "Adresse d'espace : 3 à 32 caractères, minuscules, chiffres et tirets."})
    if x.formule not in formules.DROITS:
        raise HTTPException(422, {"champ": "formule", "message": "Formule inconnue."})
    if (await s.execute(select(Espace).where(Espace.slug == x.slug))).scalar_one_or_none():
        raise HTTPException(409, {"champ": "slug", "message": "Cette adresse d'espace est déjà prise."})
    email = x.email_proprietaire.lower()
    if (await s.execute(select(Utilisateur).where(Utilisateur.email == email))).scalar_one_or_none():
        raise HTTPException(409, {"champ": "email_proprietaire", "message": "Un compte existe déjà avec cet e-mail."})
    f = await _forfait(s, x.forfait_id) if x.forfait_id else None
    if f is not None and f.archive_le is not None:
        raise HTTPException(409, "Ce forfait est archivé.")
    await _confirmer(s, c, x.confirmation, "creation", x.slug)
    t = maintenant()
    e = Espace(id=identifiant("esp"), slug=x.slug, nom=_propre(x.nom, 120), cree_le=t, formule=x.formule, formule_origine="administration", formule_depuis=t)
    s.add(e)
    await s.flush()
    await journal.inscrire(s, e.id, "espace.cree", {"espace": e.slug, **_auteur(c), "pour": email})
    if f is not None:
        k = Contrat(
            id=identifiant("ctr"),
            espace_id=e.id,
            forfait_id=f.id,
            version=f.version,
            debut=t,
            fin=None,
            renouvellement=False,
            retour=x.formule,
            cree_le=t,
            cree_par=c.utilisateur.id,
        )
        s.add(k)
        await s.flush()
        e.contrat = _reflet(k, await s.get(ForfaitVersion, (f.id, f.version)))
        await journal.inscrire(s, e.id, "operateur.contrat_attribue", {**_auteur(c), "contrat": k.id, "forfait": f.nom, "version": k.version, "debut": t})
    code = "-".join(_secrets.token_hex(2).upper() for _ in range(3))
    from .routes_equipe import _normal

    inv = Invitation(
        id=identifiant("inv"),
        espace_id=e.id,
        code_sha256=sha256(_normal(code).encode()),
        nom_prevu=_propre(x.nom_proprietaire, 120),
        roles={},
        cree_par=c.utilisateur.id,
        cree_le=t,
        expire_le=t + reglages().invitation_duree_s,
        proprietaire=True,
        email_prevu=email,
    )
    s.add(inv)
    await journal.inscrire(s, e.id, "membre.invite", {"invitation": inv.id, "nom": inv.nom_prevu, "proprietaire": True, **_auteur(c), "expire_le": inv.expire_le})
    await s.commit()
    # Le code n'est montré qu'ici, une fois (gardé haché) : à transmettre au client, qui s'en sert avec SON e-mail.
    return {"espace": {"id": e.id, "slug": e.slug, "nom": e.nom}, "code": code, "lien": f"{url_console()}/invitation?code={quote(code)}", "expire_le": inv.expire_le}


# ── Agents ──────────────────────────────────────────────────────────────────
class Revocation(Geste):
    motif: str = Field(min_length=3, max_length=200)


@r.post("/agents/{agent_id}/revocation")
async def revoquer_agent(agent_id: str, x: Revocation, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    """Révoque un agent depuis le central (machine compromise, client parti) : connexion refusée dès maintenant."""
    a = await s.get(Agent, agent_id)
    if a is None:
        raise HTTPException(404, "Agent introuvable.")
    if a.statut not in ("approved", "pending"):
        raise HTTPException(409, f"Agent déjà {a.statut}.")
    await _confirmer(s, c, x.confirmation, "agent", a.id)
    a.statut, a.decide_le, a.decide_par = "revoked", maintenant(), c.utilisateur.id
    await journal.inscrire(s, a.espace_id, "operateur.agent_revoque", {**_auteur(c), "agent": a.id, "empreinte": a.empreinte, "motif": _propre(x.motif, 200)})
    await s.commit()
    await registre.envoyer(a.id, {"type": "revoked"})
    ferme = await registre.fermer(a.id, 4403, "agent revoque par l'exploitant")
    return {"statut": a.statut, "connexion_fermee": ferme}


# ── Équipe d'opérateurs ─────────────────────────────────────────────────────
@r.get("/operateurs")
async def equipe_operateurs(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    racine = sorted({e.strip().lower() for e in reglages().operateurs if e.strip()})
    lignes = (await s.execute(select(Operateur, Utilisateur).join(Utilisateur, Utilisateur.id == Operateur.utilisateur_id).order_by(Operateur.ajoute_le))).all()
    return {
        "racine": racine,
        "equipe": [{"id": u.id, "nom": u.nom, "email": u.email, "role": o.role, "ajoute_le": o.ajoute_le} for o, u in lignes],
        "roles": ROLES,
    }


class SaisieOperateur(Geste):
    email: EmailStr
    role: str = Field(max_length=16)


@r.post("/operateurs", status_code=201)
async def ajouter_operateur(x: SaisieOperateur, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    if x.role not in ROLES:
        raise HTTPException(422, {"champ": "role", "message": "Rôle : support, finance ou administrateur."})
    u = (await s.execute(select(Utilisateur).where(Utilisateur.email == x.email.lower(), Utilisateur.retire_le.is_(None)))).scalar_one_or_none()
    if u is None:
        raise HTTPException(404, {"champ": "email", "message": "Aucun compte avec cet e-mail : la personne crée d'abord son compte (avec sa passkey)."})
    if (await s.execute(select(func.count()).select_from(Passkey).where(Passkey.utilisateur_id == u.id))).scalar_one() == 0:
        raise HTTPException(409, "Ce compte n'a aucune passkey : le back-office ne s'ouvre qu'avec une passkey.")
    await _confirmer(s, c, x.confirmation, "operateurs", x.email.lower())  # cible : l'adresse saisie (la console ignore l'identifiant)
    o = await s.get(Operateur, u.id)
    avant = o.role if o else None
    if o is None:
        s.add(Operateur(utilisateur_id=u.id, role=x.role, ajoute_le=maintenant(), ajoute_par=c.utilisateur.id))
    else:
        o.role = x.role
    await journal.inscrire(s, c.espace_id, "operateur.equipe", {**_auteur(c), "membre": u.id, "email": u.email, "avant": avant, "role": x.role})
    await s.commit()
    return await equipe_operateurs(c, s)


@r.post("/operateurs/{uid}/retrait")
async def retirer_operateur(uid: str, x: Geste, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    o = await s.get(Operateur, uid)
    if o is None:
        raise HTTPException(404, "Cet opérateur n'est pas dans l'équipe (la racine KANTAMA_OPERATEURS se règle sur le serveur).")
    if uid == c.utilisateur.id:
        raise HTTPException(409, "Vous ne pouvez pas vous retirer vous-même.")
    await _confirmer(s, c, x.confirmation, "operateurs", uid)
    await s.delete(o)
    await journal.inscrire(s, c.espace_id, "operateur.equipe_retrait", {**_auteur(c), "membre": uid, "role": o.role})
    await s.commit()
    return await equipe_operateurs(c, s)


# ── Exports CSV ─────────────────────────────────────────────────────────────
def _csv(nom: str, entetes: list[str], lignes: list[list]) -> Response:
    """CSV pour Excel : BOM UTF-8, séparateur « ; » (réglages régionaux français), guillemets échappés par le module csv.
    Une cellule qui commencerait par = + - @ est préfixée d'une apostrophe (pas de formule exécutée à l'ouverture)."""
    tampon = io.StringIO()
    w = csv.writer(tampon, delimiter=";", quoting=csv.QUOTE_MINIMAL, lineterminator="\r\n")
    w.writerow(entetes)
    for ligne in lignes:
        w.writerow(["" if v is None else ("'" + v if isinstance(v, str) and v[:1] in "=+-@" else v) for v in ligne])
    return Response(
        content="﻿" + tampon.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="kantama-{nom}.csv"', "Cache-Control": "no-store"},
    )


def _peut_finance(req: Request) -> None:
    if req.state.role_operateur not in ("finance", "administrateur"):
        raise HTTPException(403, {"code": "role_operateur", "message": "Cet export demande le rôle « finance » au back-office."})


@r.get("/exports/{nom}.csv")
async def exporter(nom: str, req: Request, c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    if nom == "espaces":
        lignes = (await s.execute(select(Espace).where(Espace.supprime_le.is_(None)).order_by(Espace.cree_le))).scalars().all()
        return _csv(
            nom,
            ["id", "adresse", "nom", "formule", "contrat", "etat", "cree_le"],
            [[e.id, e.slug, e.nom, e.formule, (e.contrat or {}).get("libelle") if formules.contrat_actif(e) else None, _etat_espace(e), e.cree_le] for e in lignes],
        )
    if nom == "journal":
        lignes = (
            await s.execute(
                select(Evenement, Espace.slug)
                .join(Espace, Espace.id == Evenement.espace_id)
                .where(Evenement.type.like("operateur.%"))
                .order_by(Evenement.at.desc())
                .limit(5000)
            )
        ).all()
        return _csv(
            nom,
            ["espace", "rang", "type", "le", "operateur", "motif"],
            [[slug, v.seq, v.type, v.at, (v.donnees or {}).get("operateur"), (v.donnees or {}).get("motif")] for v, slug in lignes],
        )
    if nom == "factures":
        _peut_finance(req)
        lignes = (
            await s.execute(
                select(Facture, Espace.slug).join(Espace, Espace.id == Facture.espace_id).where(Facture.numero.is_not(None)).order_by(Facture.annee, Facture.rang)
            )
        ).all()
        return _csv(
            nom,
            ["numero", "espace", "genre", "etat", "formule", "devise", "total_unites_mineures", "emise_le", "payee_le", "avoir_de"],
            [[f.numero, slug, f.genre, f.etat, f.formule, f.devise, f.total, f.emise_le, f.payee_le, f.avoir_de] for f, slug in lignes],
        )
    if nom == "paiements":
        _peut_finance(req)
        lignes = (await s.execute(select(Paiement, Espace.slug).join(Espace, Espace.id == Paiement.espace_id).order_by(Paiement.cree_le))).all()
        return _csv(
            nom,
            ["id", "espace", "prestataire", "moyen", "etat", "devise", "montant_unites_mineures", "reference", "cree_le", "verifie_le"],
            [[p.id, slug, p.prestataire, p.moyen, p.etat, p.devise, p.montant, p.reference, p.cree_le, p.verifie_le] for p, slug in lignes],
        )
    raise HTTPException(404, "Export inconnu.")
