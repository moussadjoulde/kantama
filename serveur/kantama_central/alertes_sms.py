"""Préférences d'alerte des membres et SMS d'alerte (lot H, docs/protocole-central-agent.md §46).

- chaque membre choisit : notifications push des alertes (oui par défaut) et SMS (non par défaut) ;
- un SMS ne part que vers un numéro VÉRIFIÉ par un code reçu par SMS (le numéro n'est gardé qu'après) ;
- ce qui part par SMS : les alertes GRAVES (gravité « panne » : service en panne, agent muet…) qui s'ouvrent,
  s'aggravent ou se réveillent, d'un environnement de production (KANTAMA_SMS_ENVIRONNEMENTS) ou sans
  environnement (agent muet) ; une fois par alerte et par membre ; texte fixe, sans contenu ni lien ;
- formule : droit `alertes_sms` (Équipe, Entreprise) ; ailleurs, rien ne part (préférences et numéro gardés) ;
- débit : par membre (KANTAMA_SMS_MEMBRE_HEURE, _JOUR), par espace (KANTAMA_SMS_ESPACE_JOUR), codes compris ;
  au-delà, l'envoi est noté « limite » et ne part pas : une avalanche d'alertes ne vide pas le crédit.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import secrets

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal, sms
from .auth import Courant, courant
from .config import reglages
from .crypto import identifiant, maintenant, sha256
from .db import fabrique, session
from .modeles import AppareilPush, Defi, EnvoiSms, Espace, Utilisateur

log = logging.getLogger("kantama.alertes_sms")
r = APIRouter(prefix="/v1/moi", tags=["alertes"])
_taches: set[asyncio.Task] = set()
EVENEMENTS = ("alerte.ouverte", "alerte.aggravee", "alerte.reveillee")


def preferences(u: Utilisateur) -> dict:
    p = u.alertes or {}
    return {"push": p.get("push") is not False, "sms": p.get("sms") is True and u.telephone_verifie_le is not None}


# ── Limites de débit ────────────────────────────────────────────────────────
async def _compte(s: AsyncSession, depuis: int, **filtres) -> int:
    q = select(func.count()).select_from(EnvoiSms).where(EnvoiSms.at > depuis, EnvoiSms.statut == "envoye")
    for k, v in filtres.items():
        q = q.where(getattr(EnvoiSms, k) == v)
    return (await s.execute(q)).scalar_one()


async def _limite(s: AsyncSession, u: Utilisateur, genre: str) -> str | None:
    """Raison du refus par une limite de débit (None : l'envoi peut partir)."""
    rg, t = reglages(), maintenant()
    if await _compte(s, t - 86400, espace_id=u.espace_id) >= rg.sms_espace_jour:
        return f"limite de l'espace atteinte ({rg.sms_espace_jour} SMS par jour)"
    if genre == "code":
        if await _compte(s, t - rg.sms_code_renvoi_s, utilisateur_id=u.id, genre="code"):
            return f"un code vient de partir : attendez {rg.sms_code_renvoi_s} secondes"
        if await _compte(s, t - 3600, utilisateur_id=u.id, genre="code") >= rg.sms_codes_heure:
            return f"trop de codes demandés ({rg.sms_codes_heure} par heure)"
        if await _compte(s, t - 86400, utilisateur_id=u.id, genre="code") >= rg.sms_codes_jour:
            return f"trop de codes demandés ({rg.sms_codes_jour} par jour)"
        return None
    if await _compte(s, t - 3600, utilisateur_id=u.id, genre="alerte") >= rg.sms_membre_heure:
        return f"limite du membre atteinte ({rg.sms_membre_heure} SMS d'alerte par heure)"
    if await _compte(s, t - 86400, utilisateur_id=u.id, genre="alerte") >= rg.sms_membre_jour:
        return f"limite du membre atteinte ({rg.sms_membre_jour} SMS d'alerte par jour)"
    return None


def _noter(
    s: AsyncSession, u: Utilisateur, numero: str, genre: str, statut: str, alerte_id: str | None = None, reference: str | None = None, detail: str | None = None
) -> None:
    s.add(
        EnvoiSms(
            id=identifiant("sms"),
            espace_id=u.espace_id,
            utilisateur_id=u.id,
            at=maintenant(),
            genre=genre,
            statut=statut,
            alerte_id=alerte_id,
            numero=sms.masquer(numero),
            reference=reference,
            detail=(detail or None) and detail[:200],
        )
    )


# ── Alertes graves → SMS ────────────────────────────────────────────────────
def a_envoyer(evenement: str, alerte: dict | None) -> bool:
    if evenement not in EVENEMENTS or not alerte or alerte.get("gravite") != "panne":
        return False
    if alerte.get("regle") == "urgence":
        # Lot L (§50) : l'accès d'urgence part par SMS dès sa demande, quel que soit l'environnement (une seule fois).
        return evenement == "alerte.ouverte"
    env = (alerte.get("donnees") or {}).get("env")
    return not env or env in reglages().sms_environnements


def plus_tard(espace_id: str, evenement: str, alerte: dict | None) -> None:
    """Appelé APRÈS la validation en base (webhooks.notifier) : l'envoi part en tâche de fond."""
    if not a_envoyer(evenement, alerte):
        return
    try:
        boucle = asyncio.get_running_loop()
    except RuntimeError:
        return
    t = boucle.create_task(envoyer_alerte(espace_id, alerte))
    _taches.add(t)
    t.add_done_callback(_taches.discard)


async def envoyer_alerte(espace_id: str, alerte: dict) -> dict:
    f = sms.fournisseur()
    if f is None:
        return {"envoyes": 0, "raison": "indisponible"}
    urgent = alerte.get("regle") == "urgence"
    texte = sms.TEXTES["agent" if alerte.get("regle") == "agent" else "urgence" if urgent else "budget" if alerte.get("regle") == "budget" else "panne"]
    alerte_id = str(alerte.get("id", ""))[:24]
    compte = {"envoyes": 0, "limites": 0, "erreurs": 0}
    async with fabrique()() as s:
        e = await s.get(Espace, espace_id)
        if e is None or e.resilie_le is not None or not formules.droits(e).alertes_sms:
            return {"envoyes": 0, "raison": "formule"}
        q = select(Utilisateur).where(
            Utilisateur.espace_id == espace_id,
            Utilisateur.etat == "actif",
            Utilisateur.retire_le.is_(None),
            Utilisateur.suspendu_le.is_(None),
            Utilisateur.telephone_verifie_le.is_not(None),
        )
        from .equipe import gestionnaire

        for u in (await s.execute(q)).scalars().all():
            if not preferences(u)["sms"] or not u.telephone:
                continue
            if urgent and not await gestionnaire(s, u):
                continue  # lot L : l'urgence part aux gestionnaires
            deja = await s.execute(select(EnvoiSms.id).where(EnvoiSms.utilisateur_id == u.id, EnvoiSms.alerte_id == alerte_id).limit(1))
            if deja.scalar_one_or_none() is not None:
                continue  # une fois par alerte et par membre (une aggravation ou un réveil ne renvoie rien)
            raison = await _limite(s, u, "alerte")
            if raison:
                _noter(s, u, u.telephone, "alerte", "limite", alerte_id, detail=raison)
                compte["limites"] += 1
                continue
            try:
                ref = await f.envoyer(u.telephone, texte)
                _noter(s, u, u.telephone, "alerte", "envoye", alerte_id, ref)
                compte["envoyes"] += 1
            except sms.ErreurSms as err:
                _noter(s, u, u.telephone, "alerte", "erreur", alerte_id, detail=str(err))
                compte["erreurs"] += 1
            await s.flush()  # la limite suivante compte cet envoi
        if any(compte.values()):
            await journal.inscrire(s, espace_id, "sms.alerte", {"alerte": alerte_id, **compte, "fournisseur": f.nom})
        await s.commit()
    return compte


async def attendre_tout() -> None:
    with contextlib.suppress(Exception):
        await asyncio.gather(*list(_taches), return_exceptions=True)


# ── Préférences du membre, vérification du numéro ───────────────────────────
class Preferences(BaseModel):
    push: bool | None = None
    sms: bool | None = None


class Numero(BaseModel):
    numero: str = Field(min_length=6, max_length=32)


class Code(BaseModel):
    defi_id: str = Field(max_length=32)
    code: str = Field(min_length=4, max_length=10)


def _refus_formule(e: Espace) -> HTTPException:
    d = formules.droits(e)
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "alertes_sms",
            "formule": d.nom,
            "message": f"Les alertes par SMS viennent avec Équipe (formule actuelle : {d.libelle}). Les notifications push restent disponibles.",
        },
    )


def _indisponible() -> HTTPException:
    return HTTPException(503, {"code": "sms_indisponible", "message": "Le SMS n'est pas configuré sur ce serveur : aucun SMS ne peut partir."})


async def _vue(s: AsyncSession, u: Utilisateur) -> dict:
    e = await s.get(Espace, u.espace_id)
    rg = reglages()
    envois = (await s.execute(select(EnvoiSms).where(EnvoiSms.utilisateur_id == u.id).order_by(EnvoiSms.at.desc()).limit(10))).scalars().all()
    telephones = (await s.execute(select(func.count()).select_from(AppareilPush).where(AppareilPush.utilisateur_id == u.id))).scalar_one()
    return {
        **preferences(u),
        "telephone": {"numero": u.telephone, "verifie_le": u.telephone_verifie_le} if u.telephone else None,
        "sms_disponible": sms.indisponible() is None,
        "droit": formules.droits(e).alertes_sms,
        "formule": formules.droits(e).libelle,
        "telephones_push": telephones,
        "environnements": rg.sms_environnements,
        "limites": {"membre_heure": rg.sms_membre_heure, "membre_jour": rg.sms_membre_jour, "espace_jour": rg.sms_espace_jour},
        "envois": [{"at": x.at, "genre": x.genre, "statut": x.statut, "numero": x.numero, "detail": x.detail} for x in envois],
    }


@r.get("/alertes")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await _vue(s, c.utilisateur)


@r.put("/alertes")
async def regler(d: Preferences, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    u = c.utilisateur
    p = dict(u.alertes or {})
    if d.push is not None:
        p["push"] = d.push
    if d.sms is not None:
        if d.sms:
            e = await s.get(Espace, u.espace_id)
            if not formules.droits(e).alertes_sms:
                raise _refus_formule(e)
            if sms.indisponible():
                raise _indisponible()
            if u.telephone_verifie_le is None:
                raise HTTPException(409, "Vérifiez d'abord votre numéro : un code vous sera envoyé par SMS.")
        p["sms"] = d.sms
    u.alertes = p
    await journal.inscrire(s, u.espace_id, "membre.alertes", {"membre": u.id, **preferences(u)})
    return await _vue(s, u)


@r.post("/telephone")
async def demander_code(d: Numero, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Envoie un code à 6 chiffres au numéro ; le numéro n'est gardé qu'une fois le code rendu."""
    u = c.utilisateur
    e = await s.get(Espace, u.espace_id)
    if not formules.droits(e).alertes_sms:
        raise _refus_formule(e)
    numero = sms.normaliser(d.numero)
    if numero is None:
        raise HTTPException(422, "Numéro au format international attendu, par exemple +224 621 00 00 00.")
    f = sms.fournisseur()
    if f is None:
        raise _indisponible()
    raison = await _limite(s, u, "code")
    if raison:
        raise HTTPException(429, f"Code non envoyé : {raison}.")
    try:
        code, ref = await f.code(numero)
    except sms.ErreurSms as err:
        _noter(s, u, numero, "code", "erreur", detail=str(err))
        await s.commit()
        raise HTTPException(502, "Le fournisseur SMS n'a pas pu envoyer le code : réessayez plus tard.") from err
    _noter(s, u, numero, "code", "envoye", reference=ref)
    defi_id = identifiant("sms", 12)
    s.add(
        Defi(
            id=defi_id,
            but="sms",
            defi=sha256(f"{defi_id}:{code}".encode()),
            donnees={"utilisateur": u.id, "numero": numero, "essais": 0},
            expire_le=maintenant() + reglages().sms_code_duree_s,
        )
    )
    del code
    await journal.inscrire(s, u.espace_id, "membre.telephone_code", {"membre": u.id, "numero": sms.masquer(numero)})
    return {"defi_id": defi_id, "numero": sms.masquer(numero), "expire_le": maintenant() + reglages().sms_code_duree_s}


@r.post("/telephone/verifier")
async def verifier_code(d: Code, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    u = c.utilisateur
    df = (await s.execute(select(Defi).where(Defi.id == d.defi_id, Defi.but == "sms").with_for_update())).scalar_one_or_none()
    if df is None or df.donnees.get("utilisateur") != u.id or df.expire_le < maintenant():
        raise HTTPException(404, "Code expiré ou inconnu : demandez-en un nouveau.")
    essais = int(df.donnees.get("essais", 0)) + 1
    if not secrets.compare_digest(sha256(f"{df.id}:{d.code.strip()}".encode()), df.defi):
        if essais >= reglages().sms_code_essais:
            await s.delete(df)
            await s.commit()
            raise HTTPException(429, "Trop d'essais : demandez un nouveau code.")
        df.donnees = {**df.donnees, "essais": essais}
        await s.commit()
        raise HTTPException(422, "Code incorrect.")
    numero = df.donnees["numero"]
    await s.delete(df)
    u.telephone, u.telephone_verifie_le = numero, maintenant()
    await journal.inscrire(s, u.espace_id, "membre.telephone_verifie", {"membre": u.id, "numero": sms.masquer(numero)})
    return await _vue(s, u)


@r.delete("/telephone")
async def oublier(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    u = c.utilisateur
    if u.telephone:
        await journal.inscrire(s, u.espace_id, "membre.telephone_retire", {"membre": u.id, "numero": sms.masquer(u.telephone)})
    u.telephone = u.telephone_verifie_le = None
    u.alertes = {**(u.alertes or {}), "sms": False}
    return await _vue(s, u)
