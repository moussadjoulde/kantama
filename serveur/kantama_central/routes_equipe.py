"""Équipe (lot B) : invitations, approbation des membres, rôles par environnement, retrait.
Voir equipe.py pour les règles et docs/protocole-central-agent.md §37 à §40.

Invitation (même patron que la liaison du téléphone, §32, et les codes d'enrôlement, §2) :
  1. Gestionnaire (session) : POST /v1/membres/invitations → code XXXX-XXXX-XXXX à usage unique, gardé haché,
     valable KANTAMA_INVITATION_DUREE_S (48 h), montré une seule fois, avec le lien de la console ;
     refusé (402) si la formule est pleine.
  2. Personne invitée (sans session) : consulter le code, puis créer SON compte avec SA passkey
     (options + vérification, comme l'inscription) ; le code est brûlé à ce moment ; le membre est « en attente »
     et reçoit un code d'approbation à 6 chiffres.
  3. Gestionnaire : compare le code des deux côtés, approuve par passkey (confirmation forte, D74). Alors
     seulement le membre peut préparer ou signer selon ses rôles ; les agents ne le connaissent qu'après les
     ordres signés core.trust.add (deux appareils) et core.member.set préparés ici.
"""

from __future__ import annotations

import secrets
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, equipe, formules, journal, passkeys
from .auth import Courant, courant, ouvrir
from .config import reglages, url_console
from .crypto import ALPHABET_CODE, identifiant, maintenant, sha256
from .db import session
from .modeles import Espace, Invitation, JetonMcp, JetonScim, Ordre, Passkey, Role, SessionOuverte, Utilisateur

r = APIRouter(prefix="/v1", tags=["équipe"])
_ESSAIS: dict[str, list[int]] = {}  # adresse → codes présentés (anti-force brute, en mémoire)


class NouvelleInvitation(BaseModel):
    nom: str | None = Field(default=None, max_length=120)
    roles: dict[str, str] = Field(default_factory=dict, max_length=32)


class CodeInvitation(BaseModel):
    code: str = Field(max_length=32)


class Rejoindre(BaseModel):
    code: str = Field(max_length=32)
    nom: str = Field(min_length=1, max_length=120)
    email: EmailStr
    libelle: str = Field(default="Premier appareil", min_length=1, max_length=120)


class Reponse(BaseModel):
    defi_id: str = Field(max_length=64)
    credential: dict


class Roles(BaseModel):
    roles: dict[str, str] = Field(max_length=32)


class Geste(BaseModel):
    confirmation: confirmations.Confirmation


def _nouveau_code() -> str:
    brut = "".join(secrets.choice(ALPHABET_CODE) for _ in range(12))
    return f"{brut[:4]}-{brut[4:8]}-{brut[8:]}"


def _normal(code: str) -> str:
    return "".join(ch for ch in code.upper() if ch in ALPHABET_CODE)


def _limiter(req: Request) -> None:
    t = maintenant()
    ip = req.client.host if req.client else "?"
    essais = [x for x in _ESSAIS.get(ip, []) if x > t - 900]
    if len(essais) >= reglages().liaison_essais_min:
        raise HTTPException(429, "Trop d'essais : réessayez dans quelques minutes.")
    _ESSAIS[ip] = [*essais, t]


def _valider_roles(roles: dict[str, str], envs: list[str]) -> dict[str, str]:
    for env, role in roles.items():
        if env not in envs:
            raise HTTPException(422, f"Environnement inconnu de l'espace : {env}.")
        if role not in equipe.ROLES:
            raise HTTPException(422, f"Rôle inconnu : {role} (lecteur, preparateur, signataire).")
    return dict(roles)


async def _membre(s: AsyncSession, c: Courant, membre_id: str) -> Utilisateur:
    u = await s.get(Utilisateur, membre_id)
    if u is None or u.espace_id != c.espace_id or u.retire_le is not None:
        raise HTTPException(404, "Membre inconnu.")
    return u


def _vue_invitation(x: Invitation, t: int) -> dict:
    etat = "revoquee" if x.revoquee_le else "utilisee" if x.utilisee_le else "expiree" if x.expire_le <= t else "attente"
    return {"id": x.id, "nom": x.nom_prevu, "roles": x.roles or {}, "cree_le": x.cree_le, "expire_le": x.expire_le, "etat": etat, "membre": x.utilisateur_id}


async def _poser_roles(s: AsyncSession, u: Utilisateur, roles: dict[str, str], par: str) -> dict:
    """Remplace les rôles du membre ; renvoie {env: (avant, après)} pour ce qui change."""
    avant = await equipe.roles_de(s, u.espace_id, u.id)
    t = maintenant()
    changes = {}
    for env, role in roles.items():
        if avant.get(env, "lecteur") != role:
            changes[env] = [avant.get(env, "lecteur"), role]
        ligne = await s.get(Role, (u.espace_id, u.id, env))
        if ligne is None:
            s.add(Role(espace_id=u.espace_id, utilisateur_id=u.id, env=env, role=role, maj_le=t, maj_par=par))
        else:
            ligne.role, ligne.maj_le, ligne.maj_par = role, t, par
    await s.flush()
    return changes


# ── Vue ─────────────────────────────────────────────────────────────────────
@r.get("/membres")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()
    e = await s.get(Espace, c.espace_id)
    d = formules.droits(e)
    envs = await equipe.envs_espace(s, c.espace_id)
    moi_gestionnaire = await equipe.gestionnaire(s, c.utilisateur)
    tenu_par_scim = await scim_en_vigueur(s, e)
    lignes = (
        (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == c.espace_id, Utilisateur.retire_le.is_(None)).order_by(Utilisateur.cree_le))).scalars().all()
    )
    membres = []
    for u in lignes:
        pks = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id).order_by(Passkey.rang))).scalars().all()
        roles = (
            {env: "signataire" for env in envs} if equipe.proprietaire(u) else {env: (await equipe.roles_de(s, c.espace_id, u.id)).get(env, "lecteur") for env in envs}
        )
        membres.append(
            {
                "id": u.id,
                "nom": u.nom,
                "email": u.email if moi_gestionnaire or u.id == c.utilisateur.id else None,
                "role_espace": u.role_espace,
                "etat": u.etat,
                "moi": u.id == c.utilisateur.id,
                "cree_le": u.cree_le,
                "approuve_le": u.approuve_le,
                # Le code d'approbation n'est montré qu'à ceux qui approuvent (et à l'intéressé, par /v1/moi).
                "code": u.code_approbation if moi_gestionnaire and u.etat == "en_attente" else None,
                "gestionnaire": await equipe.gestionnaire(s, u),
                "roles": roles,
                "appareils": [
                    {
                        "id": p.id[:16],
                        "libelle": p.libelle,
                        "suspendue": bool(p.suspendue_le),
                        # Lot F : créée depuis une session SSO, à approuver (code montré à qui approuve).
                        "en_attente": bool(p.en_attente_le),
                        "passkey": p.id if p.en_attente_le and moi_gestionnaire else None,
                        "code": p.code_approbation if p.en_attente_le and moi_gestionnaire else None,
                    }
                    for p in pks
                ],
                "sso": bool(u.sso_sub),
                # Lot H (§46) : tenu par le fournisseur d'identité (SCIM) ; désactivé par lui (suspendu, plus aucun accès).
                "scim": bool(u.scim_le),
                "suspendu_le": u.suspendu_le,
                # D197 (révisée le 2026-11-17) : désactivé, et SCIM ne le tient plus : un gestionnaire peut le réactiver ici.
                "reactivable": u.suspendu_le is not None and not tenu_par_scim,
                "agents": await equipe.etat_sur_agents(s, u) if u.etat == "actif" else [],
            }
        )
    invitations = []
    if moi_gestionnaire:
        q = select(Invitation).where(Invitation.espace_id == c.espace_id, Invitation.utilisee_le.is_(None), Invitation.revoquee_le.is_(None))
        invitations = [_vue_invitation(x, t) for x in (await s.execute(q.order_by(Invitation.cree_le.desc()))).scalars().all()]
    usage = (await formules.usage(s, c.espace_id))["membres"]
    return {
        "envs": envs,
        "moi": {"id": c.utilisateur.id, "gestionnaire": moi_gestionnaire, "proprietaire": equipe.proprietaire(c.utilisateur)},
        "formule": {
            "nom": d.nom,
            "libelle": d.libelle,
            "membres": d.membres,
            "usage": usage,
            "roles_par_environnement": d.roles_par_environnement,
            "signataires_multiples": d.signataires_multiples,
            "invitation_possible": d.membres is None or usage < d.membres,
            "depasse": d.membres is not None and usage > d.membres,
        },
        "membres": membres,
        "invitations": invitations,
        "invitation_duree_s": reglages().invitation_duree_s,
    }


# ── Invitations : côté gestionnaire ─────────────────────────────────────────
@r.post("/membres/invitations", status_code=201)
async def inviter(d: NouvelleInvitation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    await formules.verifier_ajout(s, c.espace_id, "membres")  # 402 au-delà de la formule (Solo : 1 membre)
    roles = _valider_roles(d.roles, await equipe.envs_espace(s, c.espace_id))
    if roles and not formules.droits(await s.get(Espace, c.espace_id)).roles_par_environnement:
        roles = {}
    t = maintenant()
    code = _nouveau_code()
    x = Invitation(
        id=identifiant("inv"),
        espace_id=c.espace_id,
        code_sha256=sha256(_normal(code).encode()),
        nom_prevu=" ".join((d.nom or "").split())[:120] or None,
        roles=roles,
        cree_par=c.utilisateur.id,
        cree_le=t,
        expire_le=t + reglages().invitation_duree_s,
    )
    s.add(x)
    await journal.inscrire(s, c.espace_id, "membre.invite", {"invitation": x.id, "nom": x.nom_prevu, "roles": roles, "par": c.utilisateur.id, "expire_le": x.expire_le})
    # Le code n'est montré qu'ici, une fois : il n'est gardé que haché.
    return {**_vue_invitation(x, t), "code": code, "lien": f"{url_console()}/invitation?code={quote(code)}"}


@r.delete("/membres/invitations/{invitation_id}")
async def revoquer(invitation_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    x = await s.get(Invitation, invitation_id)
    if x is None or x.espace_id != c.espace_id:
        raise HTTPException(404, "Invitation inconnue.")
    if x.utilisee_le or x.revoquee_le:
        raise HTTPException(409, "Cette invitation n'est plus en attente.")
    x.revoquee_le = maintenant()
    await journal.inscrire(s, c.espace_id, "membre.invitation_revoquee", {"invitation": x.id, "nom": x.nom_prevu, "par": c.utilisateur.id})
    return _vue_invitation(x, maintenant())


# ── Invitations : côté personne invitée (sans session) ──────────────────────
async def _invitation(s: AsyncSession, code: str, verrou: bool = False) -> Invitation:
    q = select(Invitation).where(Invitation.code_sha256 == sha256(_normal(code).encode()))
    x = (await s.execute(q.with_for_update() if verrou else q)).scalar_one_or_none()
    if x is None or x.revoquee_le or x.expire_le <= maintenant():
        raise HTTPException(404, "Invitation inconnue, révoquée ou expirée : demandez-en une nouvelle.")
    if x.utilisee_le:
        raise HTTPException(409, "Cette invitation a déjà servi : demandez-en une nouvelle.")
    return x


@r.post("/invitations/consulter")
async def consulter(d: CodeInvitation, req: Request, s: AsyncSession = Depends(session, scope="function")):
    _limiter(req)
    x = await _invitation(s, d.code)
    e = await s.get(Espace, x.espace_id)
    par = await s.get(Utilisateur, x.cree_par)
    return {"espace": {"slug": e.slug, "nom": e.nom}, "par": par.nom if par else None, "nom": x.nom_prevu, "expire_le": x.expire_le}


@r.post("/invitations/options")
async def rejoindre_options(d: Rejoindre, req: Request, s: AsyncSession = Depends(session, scope="function")):
    _limiter(req)
    x = await _invitation(s, d.code)
    if x.proprietaire and x.email_prevu and d.email.lower() != x.email_prevu:
        raise HTTPException(403, "Cette invitation est nominative : utilisez l'adresse e-mail à laquelle elle a été envoyée.")
    if (await s.execute(select(Utilisateur).where(Utilisateur.email == d.email.lower()))).scalar_one_or_none():
        raise HTTPException(409, "Un compte existe déjà avec cet e-mail.")
    handle = secrets.token_bytes(32)
    df = await passkeys.nouveau_defi(
        s, "invitation", {"invitation": x.id, "nom": " ".join(d.nom.split()), "email": d.email.lower(), "libelle": d.libelle, "handle": handle.hex()}
    )
    return passkeys.options_inscription(df, handle, d.email.lower(), d.nom, [])


@r.post("/invitations/verifier", status_code=201)
async def rejoindre(rep: Reponse, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    df = await passkeys.consommer_defi(s, rep.defi_id, "invitation")
    pk = passkeys.verifier_inscription(df, rep.credential)
    info, t = df.donnees, maintenant()
    x = (await s.execute(select(Invitation).where(Invitation.id == info["invitation"]).with_for_update())).scalar_one_or_none()
    if x is None or x.revoquee_le or x.expire_le <= t:
        raise HTTPException(404, "Invitation inconnue, révoquée ou expirée : demandez-en une nouvelle.")
    if x.utilisee_le:  # usage unique, même si deux navigateurs ont demandé des options en même temps
        raise HTTPException(409, "Cette invitation a déjà servi : demandez-en une nouvelle.")
    # Lot E : sur un domaine personnalisé, on ne rejoint que l'espace de ce domaine.
    from .domaines import courant as rp_courant

    if rp_courant().espace_id not in (None, x.espace_id):
        raise HTTPException(403, "Cette invitation concerne un autre espace : ouvrez le lien reçu tel quel.")
    # Lot A : la limite de la formule vaut aussi au moment de rejoindre (retour à Solo entre-temps → 402).
    await formules.verifier_ajout(s, x.espace_id, "membres")
    if (await s.execute(select(Utilisateur).where(Utilisateur.email == info["email"]))).scalar_one_or_none():
        raise HTTPException(409, "Un compte existe déjà avec cet e-mail.")
    if await s.get(Passkey, pk["id"]):
        raise HTTPException(409, "Cette passkey est déjà enregistrée.")
    if x.proprietaire and x.email_prevu and info["email"] != x.email_prevu:
        raise HTTPException(403, "Cette invitation est nominative : utilisez l'adresse e-mail à laquelle elle a été envoyée.")
    # Back-office V2 : espace créé par l'exploitant pour un client. Son propriétaire entre actif (il n'y a encore
    # personne pour l'approuver) ; il a créé SA passkey ici, l'exploitant ne l'a jamais vue.
    u = Utilisateur(
        id=identifiant("usr"),
        espace_id=x.espace_id,
        nom=info["nom"][:120],
        email=info["email"],
        handle=bytes.fromhex(info["handle"]),
        cree_le=t,
        role_espace="proprietaire" if x.proprietaire else "membre",
        etat="actif" if x.proprietaire else "en_attente",
        invite_par=x.cree_par,
        code_approbation=None if x.proprietaire else f"{secrets.randbelow(10**6):06d}",
    )
    s.add(u)
    await s.flush()
    s.add(
        Passkey(
            id=pk["id"],
            utilisateur_id=u.id,
            cle_cose=pk["cose"],
            cle_spki=pk["spki"],
            alg=pk["alg"],
            libelle=info["libelle"],
            compteur=pk["compteur"],
            cree_le=t,
            utilise_le=t,
            rp_id=pk["rp_id"],
        )
    )
    x.utilisee_le, x.utilisateur_id = t, u.id
    # Rôles proposés à l'invitation : posés tout de suite, appliqués seulement après l'approbation.
    if x.roles:
        await _poser_roles(s, u, x.roles, x.cree_par)
    await journal.inscrire(s, x.espace_id, "membre.rejoint", {"membre": u.id, "nom": u.nom, "invitation": x.id})
    await journal.inscrire(s, x.espace_id, "passkey.ajoutee", {"passkey": pk["id"][:16], "libelle": info["libelle"], "par": u.id, "via": "invitation"})
    jeton = await ouvrir(s, reponse, u.id, pk["id"])
    await s.refresh(u, ["espace"])
    return {
        "utilisateur": {"id": u.id, "nom": u.nom, "email": u.email, "espace": {"id": u.espace.id, "slug": u.espace.slug, "nom": u.espace.nom}},
        "jeton": jeton,
        "code": u.code_approbation,
        "etat": u.etat,
    }


# ── Approbation, rôles, retrait ─────────────────────────────────────────────
async def scim_en_vigueur(s: AsyncSession, e: Espace) -> bool:
    """Le fournisseur d'identité tient les membres : SCIM compris dans la formule ET un jeton existe."""
    return formules.droits(e).scim and await s.get(JetonScim, e.id) is not None


@r.post("/membres/{membre_id}/reactivation")
async def reactiver(membre_id: str, d: Geste, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """D197 (révisée le 2026-11-17) : annuler une désactivation (SCIM `active: false`) quand SCIM ne tient plus les
    membres (retour à une formule sans SCIM, ou jeton révoqué). Avant, plus aucun chemin : SCIM refusait la réactivation
    (403) et la console n'en avait pas. Comme une réactivation par le fournisseur, elle n'ouvre rien : le membre redevient
    « en attente » avec un nouveau code, et un gestionnaire l'approuve avec sa passkey (les ordres des agents suivent)."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    u = await _membre(s, c, membre_id)
    if u.suspendu_le is None:
        raise HTTPException(409, "Ce membre n'est pas désactivé.")
    e = await s.get(Espace, c.espace_id)
    if await scim_en_vigueur(s, e):
        raise HTTPException(409, {"code": "scim_en_vigueur", "message": "Ce membre est tenu par votre fournisseur d'identité (SCIM) : réactivez-le chez lui."})
    pk = await confirmations.verifier(s, c, d.confirmation, "membre.reactivation", u.id)
    u.suspendu_le, u.etat, u.code_approbation = None, "en_attente", f"{secrets.randbelow(10**6):06d}"
    await journal.inscrire(
        s, c.espace_id, "membre.reactive", {"membre": u.id, "nom": u.nom, "via": "console", "etat": "en_attente", "par": c.utilisateur.id, "passkey": pk.libelle}
    )
    return {"membre": u.id, "etat": u.etat}


@r.post("/membres/{membre_id}/approbation")
async def approuver(membre_id: str, d: Geste, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Approuver avec ma passkey » : le gestionnaire a comparé le code d'approbation avec la personne invitée."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    u = await _membre(s, c, membre_id)
    if u.etat != "en_attente":
        raise HTTPException(409, "Ce membre n'attend pas d'approbation.")
    pk = await confirmations.verifier(s, c, d.confirmation, "membre.approbation", u.id)
    t = maintenant()
    u.etat, u.approuve_le, u.approuve_par, u.code_approbation = "actif", t, c.utilisateur.id, None
    # Lot F : le code comparé couvre aussi les appareils créés par le membre en attente (venu par SSO).
    for p in (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id, Passkey.en_attente_le.is_not(None)))).scalars():
        p.en_attente_le = p.code_approbation = None
    await journal.inscrire(s, c.espace_id, "membre.approuve", {"membre": u.id, "nom": u.nom, "par": c.utilisateur.id, "via": pk.libelle})
    ordres, sans = await equipe.synchroniser(s, c, u)
    return {"membre": u.id, "etat": u.etat, "ordres": ordres, "sans_ordre": sans}


@r.post("/membres/{membre_id}/refus")
async def refuser(membre_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Le code ne correspond pas, ou ce n'est pas la bonne personne : le compte en attente est retiré."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    u = await _membre(s, c, membre_id)
    if u.etat != "en_attente":
        raise HTTPException(409, "Ce membre n'attend pas d'approbation : retirez-le plutôt.")
    await _retirer_au_central(s, u)
    await journal.inscrire(s, c.espace_id, "membre.refuse", {"membre": u.id, "nom": u.nom, "par": c.utilisateur.id})
    return {"membre": u.id, "retire": True}


@r.put("/membres/{membre_id}/roles")
async def changer_roles(membre_id: str, d: Roles, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Rôles par environnement (formules Équipe et Entreprise). Le central les applique tout de suite ; chaque
    agent seulement après l'ordre signé core.member.set préparé ici (deux appareils d'un gestionnaire)."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    u = await _membre(s, c, membre_id)
    if equipe.proprietaire(u):
        raise HTTPException(409, "Le propriétaire a tous les droits, partout.")
    d_ = formules.droits(await s.get(Espace, c.espace_id))
    if not d_.roles_par_environnement:
        # Retour à Solo : les rôles sont figés (ils continuent de s'appliquer) ; rien n'est supprimé.
        raise HTTPException(
            402,
            {
                "code": "limite_formule",
                "ressource": "roles",
                "formule": d_.nom,
                "message": f"Les rôles par environnement viennent avec Équipe ; en {d_.libelle}, ils restent tels quels et continuent de s'appliquer.",
            },
        )
    roles = _valider_roles(d.roles, await equipe.envs_espace(s, c.espace_id))
    changes = await _poser_roles(s, u, roles, c.utilisateur.id)
    if not changes:
        return {"membre": u.id, "changes": {}, "ordres": [], "sans_ordre": []}
    await journal.inscrire(s, c.espace_id, "membre.roles", {"membre": u.id, "nom": u.nom, "changes": changes, "par": c.utilisateur.id})
    ordres, sans = await equipe.synchroniser(s, c, u) if u.etat == "actif" else ([], [])
    return {"membre": u.id, "changes": changes, "ordres": ordres, "sans_ordre": sans}


@r.post("/membres/{membre_id}/diffusion")
async def diffuser(membre_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Prépare de nouveau les ordres qui mettent les agents à jour (agent enrôlé après, ordre expiré…)."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    u = await _membre(s, c, membre_id)
    if u.etat != "actif" or equipe.proprietaire(u):
        raise HTTPException(409, "Rien à diffuser pour ce membre.")
    ordres, sans = await equipe.synchroniser(s, c, u)
    return {"membre": u.id, "ordres": ordres, "sans_ordre": sans}


async def _retirer_au_central(s: AsyncSession, u: Utilisateur) -> int:
    """Le membre ne peut plus rien au central : passkeys, sessions et rôles effacés, ses signatures retirées des
    ordres encore en attente. Il reste lisible (nom) dans l'Activité et les reçus."""
    ids = list((await s.execute(select(Passkey.id).where(Passkey.utilisateur_id == u.id))).scalars().all())
    for o in (await s.execute(select(Ordre).where(Ordre.espace_id == u.espace_id, Ordre.statut == "draft").with_for_update())).scalars().all():
        restantes = [a for a in o.approbations or [] if a.get("credential_id") not in ids]
        if len(restantes) != len(o.approbations or []):
            o.approbations = restantes
            o.enveloppe = {
                "order": o.octets,
                "approvals": [{k: a[k] for k in ("credential_id", "authenticator_data", "client_data_json", "signature")} for a in restantes],
            }
    await s.execute(delete(SessionOuverte).where(SessionOuverte.utilisateur_id == u.id))
    # Révision du 2026-11-17 (D62, D123) : ses jetons d'assistant sont révoqués, comme par SCIM (avant : ils lisaient
    # encore l'espace par /mcp jusqu'à leur échéance).
    await s.execute(update(JetonMcp).where(JetonMcp.utilisateur_id == u.id, JetonMcp.revoque_le.is_(None)).values(revoque_le=maintenant(), revoque_par="retrait"))
    await s.execute(delete(Passkey).where(Passkey.utilisateur_id == u.id))
    await s.execute(delete(Role).where(Role.utilisateur_id == u.id))
    u.retire_le, u.etat, u.code_approbation = maintenant(), "retire", None
    u.email = f"{u.id}@retire.invalid"  # l'adresse peut resservir à un nouveau compte
    u.sso_emetteur = u.sso_sub = None  # lot F : l'identité SSO aussi (un retour passe par une nouvelle approbation)
    return len(ids)


@r.post("/membres/{membre_id}/retrait")
async def retirer(membre_id: str, d: Geste, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Retirer un membre (confirmation forte) : il perd tout accès au central tout de suite ; chaque agent qui
    le connaît l'oublie, avec toutes ses passkeys, en exécutant core.member.remove préparé ici et signé."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    u = await _membre(s, c, membre_id)
    if equipe.proprietaire(u):
        raise HTTPException(409, "Le propriétaire de l'espace ne se retire pas.")
    if u.id == c.utilisateur.id:
        raise HTTPException(409, "Un autre gestionnaire doit vous retirer.")
    pk = await confirmations.verifier(s, c, d.confirmation, "membre.retrait", u.id)
    ordres, sans = await equipe.synchroniser(s, c, u, retrait=True)
    n = await _retirer_au_central(s, u)
    await journal.inscrire(s, c.espace_id, "membre.retire", {"membre": u.id, "nom": u.nom, "passkeys": n, "par": c.utilisateur.id, "via": pk.libelle})
    return {"membre": u.id, "retire": True, "ordres": ordres, "sans_ordre": sans}
