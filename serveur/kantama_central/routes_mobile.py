"""App mobile (planche v8, écrans M:) : liaison du téléphone, notifications, refus et signalement d'un ordre,
suspension et réactivation d'une passkey. Voir docs/protocole-central-agent.md §32 à §35.

Liaison du téléphone (M:lier ↔ C:appareil-ajout) :
  1. Console (session) : POST /v1/liaisons → ticket à usage unique, valable 5 min, gardé haché, lié à
     l'utilisateur ; la console l'affiche en QR (`kantama://lier?c=<adresse du central>&t=<ticket>`).
  2. Téléphone (sans session) : POST /v1/liaisons/scan {ticket, libelle, plateforme} → le ticket est brûlé
     (un seul scan) ; le téléphone reçoit un secret (gardé haché ici) et un code d'appairage à 6 chiffres.
  3. Console : le même code s'affiche ; l'humain compare, puis approuve par passkey (confirmation forte,
     but « liaison.approbation », cible = la liaison) ou refuse.
  4. Téléphone : POST /v1/liaisons/telephone/etat {secret} → une fois approuvée, options d'inscription
     WebAuthn ; il crée SA passkey (native) ; POST /v1/liaisons/telephone/verifier → passkey ajoutée au
     compte, session ouverte pour le téléphone. Les agents ne la connaissent qu'après core.trust.add,
     signé par deux appareils qu'ils connaissent déjà (planche : « Deux appareils de confiance signent l'ajout »).
"""

from __future__ import annotations

import secrets
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, domaines, journal, passkeys, surveillance, webhooks
from .auth import Courant, courant, ouvrir
from .config import reglages, url_mobile
from .crypto import ALPHABET_CODE, b64, identifiant, maintenant, sha256
from .db import session
from .modeles import AppareilPush, Defi, Liaison, Ordre, Passkey, Utilisateur
from .notifications import jeton_valide

r = APIRouter(prefix="/v1", tags=["app mobile"])
_ESSAIS: dict[str, list[int]] = {}  # adresse → horodatages des tickets présentés (anti-force brute, en mémoire)


# ── Liaison : côté console ──────────────────────────────────────────────────
def _nouveau_ticket() -> str:
    brut = "".join(secrets.choice(ALPHABET_CODE) for _ in range(12))
    return f"{brut[:4]}-{brut[4:8]}-{brut[8:]}"


def _normal(ticket: str) -> str:
    return "".join(c for c in ticket.upper() if c in ALPHABET_CODE)


def _vue_liaison(x: Liaison, t: int) -> dict:
    etat = x.etat if x.etat in ("terminee", "refusee") or x.expire_le > t else "expiree"
    return {
        "id": x.id,
        "etat": etat,
        "cree_le": x.cree_le,
        "expire_le": x.expire_le,
        # Rien du téléphone avant qu'il ait scanné ; le code n'apparaît qu'une fois tiré, des deux côtés.
        "libelle": x.libelle,
        "plateforme": x.plateforme,
        "code": x.code,
        "scannee_le": x.scannee_le,
        "approuvee_par": x.approuvee_par,
        "passkey": x.passkey_id[:16] if x.passkey_id else None,
    }


@r.post("/liaisons", status_code=201)
async def creer_liaison(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    ticket = _nouveau_ticket()
    x = Liaison(
        id=identifiant("lia"),
        espace_id=c.espace_id,
        utilisateur_id=c.utilisateur.id,
        ticket_sha256=sha256(_normal(ticket).encode()),
        etat="attente",
        cree_le=t,
        expire_le=t + reglages().liaison_duree_s,
    )
    s.add(x)
    await journal.inscrire(s, c.espace_id, "liaison.creee", {"liaison": x.id, "par": c.utilisateur.id, "expire_le": x.expire_le})
    central = url_mobile()
    from urllib.parse import quote

    # Le ticket n'est montré qu'ici, une fois : il n'est gardé que haché.
    return {**_vue_liaison(x, t), "ticket": ticket, "central": central, "qr": f"kantama://lier?c={quote(central, safe='')}&t={ticket}"}


async def _liaison(s: AsyncSession, c: Courant, liaison_id: str, verrou: bool = False) -> Liaison:
    q = select(Liaison).where(Liaison.id == liaison_id)
    x = (await s.execute(q.with_for_update() if verrou else q)).scalar_one_or_none()
    if x is None or x.espace_id != c.espace_id or x.utilisateur_id != c.utilisateur.id:
        raise HTTPException(404, "Liaison inconnue.")
    return x


@r.get("/liaisons/{liaison_id}")
async def lire_liaison(liaison_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return _vue_liaison(await _liaison(s, c, liaison_id), maintenant())


class ApprobationLiaison(BaseModel):
    confirmation: confirmations.Confirmation | None = None


@r.post("/liaisons/{liaison_id}/approbation")
async def approuver_liaison(liaison_id: str, d: ApprobationLiaison, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Approuver avec ma passkey » : l'humain a comparé le code d'appairage des deux côtés."""
    x = await _liaison(s, c, liaison_id, verrou=True)
    if x.etat != "scannee" or x.expire_le <= maintenant():
        raise HTTPException(409, "Cette liaison n'attend pas d'approbation (pas encore scannée, déjà traitée ou expirée).")
    secours = c.passkey_id.startswith("secours:")
    if d.confirmation is None and not secours:
        raise HTTPException(422, "Approbation par passkey requise.")
    if d.confirmation is not None:
        pk = await confirmations.verifier(s, c, d.confirmation, "liaison.approbation", x.id)
        x.approuvee_par = pk.libelle
    else:
        # Session ouverte par un code de secours (tous les appareils perdus) : elle sert justement à ajouter un appareil.
        x.approuvee_par = "code de secours"
    x.etat = "approuvee"
    await journal.inscrire(s, c.espace_id, "liaison.approuvee", {"liaison": x.id, "libelle": x.libelle, "par": c.utilisateur.id, "via": x.approuvee_par})
    return _vue_liaison(x, maintenant())


@r.post("/liaisons/{liaison_id}/refus")
async def refuser_liaison(liaison_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    x = await _liaison(s, c, liaison_id, verrou=True)
    if x.etat in ("terminee", "refusee"):
        raise HTTPException(409, "Cette liaison est déjà terminée.")
    x.etat = "refusee"
    await journal.inscrire(s, c.espace_id, "liaison.refusee", {"liaison": x.id, "libelle": x.libelle, "par": c.utilisateur.id})
    return _vue_liaison(x, maintenant())


# ── Liaison : côté téléphone (sans session) ─────────────────────────────────
class Scan(BaseModel):
    ticket: str = Field(max_length=32)
    libelle: str = Field(min_length=1, max_length=80)
    plateforme: Literal["ios", "android"]


class Secret(BaseModel):
    secret: str = Field(max_length=64)


class VerificationTelephone(BaseModel):
    secret: str = Field(max_length=64)
    defi_id: str = Field(max_length=64)
    credential: dict


def _limiter(req: Request) -> None:
    t = maintenant()
    ip = req.client.host if req.client else "?"
    essais = [x for x in _ESSAIS.get(ip, []) if x > t - 900]
    if len(essais) >= reglages().liaison_essais_min:
        raise HTTPException(429, "Trop d'essais : réessayez dans quelques minutes.")
    _ESSAIS[ip] = [*essais, t]


@r.post("/liaisons/scan")
async def scanner(d: Scan, req: Request, s: AsyncSession = Depends(session, scope="function")):
    _limiter(req)
    t = maintenant()
    x = (await s.execute(select(Liaison).where(Liaison.ticket_sha256 == sha256(_normal(d.ticket).encode())).with_for_update())).scalar_one_or_none()
    if x is None or x.expire_le <= t:
        raise HTTPException(404, "Code inconnu ou expiré : affichez un nouveau code dans la console.")
    if x.etat != "attente":
        # Usage unique : un second téléphone (ou une photo du QR) ne peut pas reprendre la liaison.
        raise HTTPException(409, "Ce code a déjà été utilisé : affichez un nouveau code dans la console.")
    secret = b64(secrets.token_bytes(32))
    x.etat, x.secret_sha256, x.scannee_le = "scannee", sha256(secret.encode()), t
    x.libelle, x.plateforme = " ".join(d.libelle.split())[:80], d.plateforme
    x.code = f"{secrets.randbelow(10**6):06d}"
    u = await s.get(Utilisateur, x.utilisateur_id)
    await journal.inscrire(s, x.espace_id, "liaison.scannee", {"liaison": x.id, "libelle": x.libelle, "plateforme": x.plateforme})
    return {"liaison": x.id, "secret": secret, "code": x.code, "expire_le": x.expire_le, "espace": u.espace.slug if u else None, "nom": u.nom if u else None}


async def _par_secret(s: AsyncSession, secret: str, verrou: bool = False) -> Liaison:
    q = select(Liaison).where(Liaison.secret_sha256 == sha256(secret.encode()))
    x = (await s.execute(q.with_for_update() if verrou else q)).scalar_one_or_none()
    if x is None:
        raise HTTPException(401, "Liaison inconnue.")
    return x


@r.post("/liaisons/telephone/etat")
async def etat_telephone(d: Secret, s: AsyncSession = Depends(session, scope="function")):
    """Le téléphone attend l'approbation ; approuvée, il reçoit les options d'inscription de SA passkey."""
    x = await _par_secret(s, d.secret, verrou=True)
    t = maintenant()
    vue = {"etat": _vue_liaison(x, t)["etat"], "code": x.code, "expire_le": x.expire_le, "approuvee_par": x.approuvee_par}
    if x.etat == "approuvee" and x.expire_le > t:
        u = await s.get(Utilisateur, x.utilisateur_id)
        existantes = (await s.execute(select(Passkey.id).where(Passkey.utilisateur_id == u.id))).scalars().all()
        d_ = await passkeys.nouveau_defi(s, "liaison", {"liaison": x.id, "utilisateur": u.id})
        x.defi_id = d_.id
        vue["inscription"] = passkeys.options_inscription(d_, u.handle, u.email, u.nom, list(existantes))
    return vue


@r.post("/liaisons/telephone/verifier", status_code=201)
async def verifier_telephone(d: VerificationTelephone, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    x = await _par_secret(s, d.secret, verrou=True)
    t = maintenant()
    if x.etat != "approuvee" or x.expire_le <= t:
        raise HTTPException(409, "Cette liaison n'est pas approuvée, ou elle a expiré.")
    if d.defi_id != x.defi_id:
        raise HTTPException(400, "Défi inconnu.")
    # Lot E : l'app mobile garde le RP ID principal (son domaine associé est compilé dans l'app).
    domaines.exiger_principal("La liaison d'un téléphone")
    df = await passkeys.consommer_defi(s, d.defi_id, "liaison")
    if df.donnees.get("liaison") != x.id:
        raise HTTPException(403, "Ce défi appartient à une autre liaison.")
    u = await s.get(Utilisateur, x.utilisateur_id)
    from . import routes_sso

    if u is not None and await routes_sso.obligatoire_pour(s, u):
        # Révision du 2026-11-17 (D167) : l'app mobile ne connecte pas un membre tant que le SSO est obligatoire ; la
        # liaison ouvrait pourtant une session de 12 h par passkey seule, hors du fournisseur.
        raise routes_sso.refus_obligatoire(await routes_sso.fournisseur(s, u.espace_id))
    pk = passkeys.verifier_inscription(df, d.credential)
    if await s.get(Passkey, pk["id"]):
        raise HTTPException(409, "Cette passkey est déjà enregistrée.")
    s.add(
        Passkey(
            id=pk["id"],
            utilisateur_id=u.id,
            cle_cose=pk["cose"],
            cle_spki=pk["spki"],
            alg=pk["alg"],
            libelle=x.libelle or "Téléphone",
            compteur=pk["compteur"],
            cree_le=t,
            utilise_le=t,
        )
    )
    x.etat, x.passkey_id, x.secret_sha256 = "terminee", pk["id"], None
    await s.flush()
    await journal.inscrire(
        s, x.espace_id, "passkey.ajoutee", {"passkey": pk["id"][:16], "libelle": x.libelle, "par": u.id, "via": f"liaison du téléphone, approuvée par {x.approuvee_par}"}
    )
    jeton = await ouvrir(s, reponse, u.id, pk["id"])
    return {
        "jeton": jeton,
        "passkey": {"id": pk["id"], "libelle": x.libelle},
        "utilisateur": {"id": u.id, "nom": u.nom, "espace": {"id": u.espace.id, "slug": u.espace.slug, "nom": u.espace.nom}},
        "rp_id": domaines.rp_id_courant(),
    }


# ── Notifications (jeton Expo du téléphone) ─────────────────────────────────
class JetonPush(BaseModel):
    jeton: str = Field(max_length=200)
    plateforme: Literal["ios", "android"]


def _passkey_de_session(c: Courant) -> str:
    if c.sans_passkey:
        raise HTTPException(403, "Une session ouverte sans passkey (code de secours, SSO) ne reçoit pas de notification.")
    return c.passkey_id


@r.put("/notifications/appareil")
async def enregistrer_jeton(d: JetonPush, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Le téléphone (session ouverte avec SA passkey) enregistre son jeton : un jeton par passkey."""
    pid = _passkey_de_session(c)
    if not jeton_valide(d.jeton):
        raise HTTPException(422, "Jeton de notification Expo attendu (ExponentPushToken[…]).")
    t = maintenant()
    # Un jeton déjà attaché à une autre passkey (réinstallation) change de propriétaire.
    await s.execute(delete(AppareilPush).where(AppareilPush.jeton == d.jeton, AppareilPush.passkey_id != pid))
    x = await s.get(AppareilPush, pid)
    if x is None:
        s.add(AppareilPush(passkey_id=pid, utilisateur_id=c.utilisateur.id, jeton=d.jeton, plateforme=d.plateforme, cree_le=t, maj_le=t))
        await journal.inscrire(s, c.espace_id, "notifications.activees", {"passkey": pid[:16], "plateforme": d.plateforme, "par": c.utilisateur.id})
    else:
        x.jeton, x.plateforme, x.maj_le = d.jeton, d.plateforme, t
    return {"ok": True}


@r.delete("/notifications/appareil", status_code=204)
async def retirer_jeton(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    pid = _passkey_de_session(c)
    if (await s.execute(delete(AppareilPush).where(AppareilPush.passkey_id == pid))).rowcount:
        await journal.inscrire(s, c.espace_id, "notifications.desactivees", {"passkey": pid[:16], "par": c.utilisateur.id})


@r.get("/notifications/appareil")
async def lire_jeton(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    x = await s.get(AppareilPush, c.passkey_id)
    return {"actives": x is not None, "plateforme": x.plateforme if x else None, "maj_le": x.maj_le if x else None}


# ── Refuser / signaler un ordre (M:refuser, M:refuse, M:signaler, M:refuse-signale) ─
class Refus(BaseModel):
    signaler: bool = False
    suspendre: bool = True  # M:signaler : l'interrupteur « Suspendre la passkey du … » (actif par défaut)
    remarque: str = Field(default="", max_length=500)


@r.post("/ordres/{ordre_id}/refus")
async def refuser_ordre(ordre_id: str, d: Refus, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Refuser un ordre qui attend une signature : il ne pourra plus être signé (statut « abandoned »).
    `signaler` (« Je n'ai pas demandé cela ») : en plus, chaque passkey qui l'a déjà signé est SUSPENDUE au
    central et une alerte « panne » s'ouvre (webhook de l'espace et téléphones liés)."""
    from .routes_ordres import _vue_ordre

    o = (await s.execute(select(Ordre).where(Ordre.id == ordre_id).with_for_update())).scalar_one_or_none()
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    t = maintenant()
    if o.statut != "draft" or o.expire_le <= t:
        raise HTTPException(409, f"Cet ordre n'attend plus de signature ({'expired' if o.statut == 'draft' else o.statut}).")
    moi = None if c.sans_passkey else await s.get(Passkey, c.passkey_id)
    par = moi.libelle if moi else "session SSO" if c.connexion == "sso" else "code de secours"
    o.statut = "abandoned"
    o.refus = {"par": par, "passkey": c.passkey_id[:16], "at": t, "signale": d.signaler}
    await journal.inscrire(s, c.espace_id, "ordre.refuse", {"ordre": o.id, "par": c.utilisateur.id, "libelle": par, "signale": d.signaler})
    suspendues: list[dict] = []
    alerte = None
    effets: surveillance.Effets = []
    if d.signaler:
        for a in (o.approbations or []) if d.suspendre else []:
            pk = await s.get(Passkey, a["credential_id"])
            if pk is None or pk.id == c.passkey_id or pk.suspendue_le:
                continue
            from .routes_ordres import suspendre_passkey

            await suspendre_passkey(s, pk, t)
            suspendues.append({"passkey": pk.id[:16], "libelle": pk.libelle})
            await journal.inscrire(s, c.espace_id, "passkey.suspendue", {"passkey": pk.id[:16], "libelle": pk.libelle, "ordre": o.id, "par": par})
        remarque = " ".join(d.remarque.split())[:300]
        detail = (
            f"Refusé par « {par} »"
            + (f" : « {remarque} »" if remarque else "")
            + (f". Passkey suspendue : {', '.join(x['libelle'] for x in suspendues)}." if suspendues else ".")
        )
        alerte = await surveillance.ouvrir(
            s,
            effets,
            c.espace_id,
            f"signalement:{o.id}",
            "signalement",
            o.projet,
            f"Ordre signalé : {o.action} ({o.projet} · {o.env})",
            detail,
            "panne",
            {"ordre": o.id, "suspendues": suspendues, "par": par},
        )
        ev = await journal.inscrire(
            s, c.espace_id, "ordre.signale", {"ordre": o.id, "par": c.utilisateur.id, "libelle": par, "suspendues": [x["passkey"] for x in suspendues]}
        )
    proprietaire = (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == c.espace_id).order_by(Utilisateur.cree_le).limit(1))).scalar_one()
    vue = {
        **_vue_ordre(o, c.passkey_id),
        "refus": o.refus,
        "suspendues": suspendues,
        "alerte": alerte.id if alerte else None,
        "proprietaire": proprietaire.nom,
        "bloc": ev.seq if d.signaler else None,
    }
    await s.commit()
    webhooks.notifier(effets)
    return vue


# ── Réactiver une passkey suspendue (deux autres appareils de confiance) ────
async def demande_reactivation(s: AsyncSession, espace_id: str, passkey_id: str) -> Defi | None:
    """Réactivation en cours (premières confirmations), lisible depuis la console (GET /v1/passkeys)."""
    lignes = (await s.execute(select(Defi).where(Defi.but == "reactivation", Defi.expire_le > maintenant()))).scalars().all()
    return next((x for x in lignes if x.donnees.get("passkey") == passkey_id and x.donnees.get("espace") == espace_id), None)


class Reactivation(BaseModel):
    confirmation: confirmations.Confirmation


@r.post("/passkeys/{passkey_id}/reactivation")
async def reactiver(passkey_id: str, d: Reactivation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Planche M:signaler : « La passkey reste suspendue jusqu'à ce que deux appareils de confiance la
    réactivent » — min(2, autres passkeys actives) appareils DISTINCTS, jamais elle-même."""
    pk = await s.get(Passkey, passkey_id)
    if pk is None or pk.utilisateur_id != c.utilisateur.id:
        raise HTTPException(404, "Passkey inconnue.")
    if not pk.suspendue_le:
        raise HTTPException(409, "Cette passkey n'est pas suspendue.")
    actives = [
        p
        for p in (await s.execute(select(Passkey).where(Passkey.utilisateur_id == c.utilisateur.id).order_by(Passkey.rang))).scalars().all()
        if p.id != pk.id and not p.suspendue_le and not p.en_attente_le
    ]
    if not actives:
        raise HTTPException(409, "Aucun autre appareil de confiance actif : liez d'abord un autre appareil.")
    signe = await confirmations.verifier(s, c, d.confirmation, "passkey.reactivation", pk.id, exclure={pk.id})
    t = maintenant()
    demande = await demande_reactivation(s, c.espace_id, pk.id)
    if demande is None:
        demande = Defi(
            id=secrets.token_hex(16),
            but="reactivation",
            defi=secrets.token_bytes(32),
            donnees={"espace": c.espace_id, "passkey": pk.id, "requises": min(2, len(actives)), "signataires": []},
            expire_le=t + confirmations.DUREE_DEMANDE_S,
        )
        s.add(demande)
    signataires = list(demande.donnees.get("signataires", []))
    if any(x.get("passkey") == signe.id for x in signataires):
        raise HTTPException(409, "Cet appareil a déjà confirmé : il faut un autre appareil.")
    signataires.append({"passkey": signe.id, "libelle": signe.libelle})
    demande.donnees = {**demande.donnees, "signataires": signataires}
    if len(signataires) < demande.donnees["requises"]:
        await journal.inscrire(s, c.espace_id, "passkey.reactivation_signee", {"passkey": pk.id[:16], "par": signe.libelle, "signees": len(signataires)})
        return {"reactivee": False, "demande": confirmations.vue_demande(demande)}
    await s.delete(demande)
    pk.suspendue_le = None
    await journal.inscrire(s, c.espace_id, "passkey.reactivee", {"passkey": pk.id[:16], "libelle": pk.libelle, "signataires": [x["libelle"] for x in signataires]})
    return {"reactivee": True, "demande": None}
