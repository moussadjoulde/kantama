"""SCIM 2.0 (lot H, docs/protocole-central-agent.md §46, décisions D188 et suivantes). Formule Entreprise.

Le fournisseur d'identité de l'entreprise (Okta, Entra ID…) POUSSE la vie des membres :
  - création → membre « en attente » (lecteur partout, code d'approbation), comme le provisionnement juste à temps
    du SSO (§44.5) : personne n'entre sans qu'un gestionnaire compare un code et approuve avec sa passkey ;
  - désactivation (`active: false`) → « suspendu » TOUT DE SUITE : sessions fermées (et flux en direct coupés),
    jetons des assistants révoqués, téléphones oubliés pour les notifications, signatures retirées des brouillons ;
  - suppression → retrait, comme §37 (passkeys, sessions et rôles effacés).
Dans les deux derniers cas, l'ordre signé `core.member.remove` est PRÉPARÉ pour chaque agent qui connaît le membre,
avec une alerte « départ à signer ». Le central ne retire JAMAIS seul une passkey de la confiance d'un agent : un
gestionnaire relit et signe, l'agent revérifie (§38). SCIM ne signe rien et ne crée aucune passkey.

Points (`/v1/scim/v2`, relayés par la console comme tout `/v1`) : ServiceProviderConfig, ResourceTypes, Schemas,
Users (GET liste avec filtre `attr eq "valeur"` et pagination, POST, GET, PUT, PATCH, DELETE). Groups : non (les
rôles par environnement restent dans la console, §38). Authentification : jeton porteur propre à l'espace, montré
une seule fois, gardé haché (SHA-256). Erreurs au format SCIM (`urn:ietf:params:scim:api:messages:2.0:Error`).
"""

from __future__ import annotations

import json
import re
import secrets
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, equipe, formules, journal, surveillance, webhooks
from .auth import Courant, courant
from .config import reglages, url_console
from .crypto import b64, maintenant, sha256
from .db import session
from .modeles import Agent, AppareilPush, AppelScim, Espace, JetonMcp, JetonScim, Ordre, Passkey, Projet, Role, SessionOuverte, Utilisateur

r = APIRouter(prefix="/v1/scim", tags=["scim"])
SCHEMA_USER = "urn:ietf:params:scim:schemas:core:2.0:User"
SCHEMA_LISTE = "urn:ietf:params:scim:api:messages:2.0:ListResponse"
SCHEMA_ERREUR = "urn:ietf:params:scim:api:messages:2.0:Error"
SCHEMA_PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp"
TYPE = "application/scim+json"
PREFIXE = "kscim_"
_FILTRE = re.compile(r'^\s*([A-Za-z][A-Za-z0-9.]*)\s+(eq)\s+"((?:[^"\\]|\\.)*)"\s*$', re.IGNORECASE)
_EMAIL = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,253}\.[^@\s]{2,}$")


class ErreurScim(Exception):
    def __init__(self, statut: int, detail: str, scim_type: str | None = None):
        super().__init__(detail)
        self.statut, self.detail, self.scim_type = statut, detail, scim_type

    def corps(self) -> dict:
        c = {"schemas": [SCHEMA_ERREUR], "status": str(self.statut), "detail": self.detail}
        if self.scim_type:
            c["scimType"] = self.scim_type
        return c


def _rep(statut: int, corps: dict | None) -> Response:
    if corps is None:
        return Response(status_code=statut, headers={"Cache-Control": "no-store"})
    return Response(json.dumps(corps, ensure_ascii=False), status_code=statut, media_type=TYPE, headers={"Cache-Control": "no-store"})


def adresse() -> str:
    """Adresse de base SCIM à donner au fournisseur (la console relaie /v1 au central)."""
    from .domaines import courant as rp_courant

    rp = rp_courant()
    if rp.domaine:
        return f"{reglages().domaine_origine_modele.replace('{domaine}', rp.domaine).rstrip('/')}/v1/scim/v2"
    return f"{url_console()}/v1/scim/v2"


def droit(e: Espace) -> bool:
    return formules.droits(e).scim


def _iso(t: int | None) -> str | None:
    return datetime.fromtimestamp(t, UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if t else None


def vue_user(u: Utilisateur) -> dict:
    return {
        "schemas": [SCHEMA_USER],
        "id": u.id,
        **({"externalId": u.scim_externe} if u.scim_externe else {}),
        "userName": u.email,
        "name": {"formatted": u.nom},
        "displayName": u.nom,
        "emails": [{"value": u.email, "type": "work", "primary": True}],
        "active": u.suspendu_le is None,
        "meta": {
            "resourceType": "User",
            "created": _iso(u.cree_le),
            "lastModified": _iso(u.suspendu_le or u.approuve_le or u.scim_le or u.cree_le),
            "location": f"{adresse()}/Users/{u.id}",
        },
    }


# ── Authentification et journal des appels ─────────────────────────────────
async def _espace(req: Request, s: AsyncSession) -> Espace:
    h = req.headers.get("authorization", "")
    if not h.lower().startswith("bearer ") or not h[7:].strip():
        raise ErreurScim(401, "Jeton porteur attendu (Authorization: Bearer …).")
    jeton = h[7:].strip()
    j = (await s.execute(select(JetonScim).where(JetonScim.jeton_sha256 == sha256(jeton.encode())))).scalar_one_or_none()
    if j is None:
        raise ErreurScim(401, "Jeton inconnu ou révoqué.")
    e = await s.get(Espace, j.espace_id)
    from .domaines import courant as rp_courant

    if e is None or e.supprime_le is not None or rp_courant().espace_id not in (None, e.id):
        raise ErreurScim(401, "Jeton inconnu ou révoqué.")
    j.utilise_le = maintenant()
    return e


async def _noter(s: AsyncSession, e: Espace, req: Request, statut: int, resume: str) -> None:
    chemin = req.url.path.removeprefix("/v1/scim/v2") or "/"
    if req.url.query:
        chemin += "?" + req.url.query
    s.add(AppelScim(espace_id=e.id, at=maintenant(), methode=req.method[:8], chemin=chemin[:200], statut=statut, resume=resume[:300]))
    await s.flush()
    anciens = select(AppelScim.id).where(AppelScim.espace_id == e.id).order_by(AppelScim.id.desc()).offset(reglages().scim_appels_gardes)
    await s.execute(delete(AppelScim).where(AppelScim.id.in_(anciens)))


async def _appel(req: Request, s: AsyncSession, faire) -> Response:
    """Authentifie, exécute `faire(espace) → (statut, corps, résumé)`, inscrit l'appel ; erreurs au format SCIM. En cas
    d'erreur, rien de ce que `faire` avait commencé n'est gardé (seule la ligne du journal des appels l'est)."""
    try:
        e = await _espace(req, s)
    except ErreurScim as err:
        return _rep(err.statut, err.corps())
    espace_id = e.id
    effets: surveillance.Effets = []
    try:
        statut, corps, resume = await faire(e, effets)
    except ErreurScim as err:
        await s.rollback()
        e = await s.get(Espace, espace_id)
        await _noter(s, e, req, err.statut, err.detail)
        await s.commit()
        return _rep(err.statut, err.corps())
    await _noter(s, e, req, statut, resume)
    await s.commit()
    webhooks.notifier(effets)
    return _rep(statut, corps)


async def _corps(req: Request) -> dict:
    try:
        d = json.loads(await req.body() or b"{}")
    except ValueError as err:
        raise ErreurScim(400, "Corps JSON illisible.", "invalidSyntax") from err
    if not isinstance(d, dict):
        raise ErreurScim(400, "Objet JSON attendu.", "invalidSyntax")
    return d


# ── Membres : lecture ───────────────────────────────────────────────────────
async def _user(s: AsyncSession, e: Espace, user_id: str) -> Utilisateur:
    u = await s.get(Utilisateur, user_id)
    if u is None or u.espace_id != e.id or u.retire_le is not None:
        raise ErreurScim(404, f"Membre {user_id[:40]} inconnu.")
    return u


def _cle_filtre(attr: str, valeur: str):
    a = attr.lower()
    if a in ("username", "emails.value", "emails"):
        return Utilisateur.email == valeur.strip().lower()
    if a == "externalid":
        return Utilisateur.scim_externe == valeur
    if a == "id":
        return Utilisateur.id == valeur
    if a == "displayname":
        return Utilisateur.nom == valeur
    raise ErreurScim(400, f"Filtre non pris en charge sur « {attr} » (userName, externalId, emails.value, id, displayName).", "invalidFilter")


def _entier(req: Request, nom: str, defaut: int) -> int:
    v = req.query_params.get(nom)
    if v is None:
        return defaut
    try:
        return int(v)
    except ValueError as err:
        raise ErreurScim(400, f"« {nom} » doit être un entier.", "invalidValue") from err


# ── Membres : écriture ──────────────────────────────────────────────────────
def _booleen(v: object) -> bool:
    """Entra ID envoie parfois "False" / "True" en texte."""
    if isinstance(v, bool):
        return v
    if isinstance(v, str) and v.strip().lower() in ("true", "false"):
        return v.strip().lower() == "true"
    raise ErreurScim(400, "« active » doit être vrai ou faux.", "invalidValue")


def _email_de(d: dict) -> str | None:
    emails = d.get("emails") if isinstance(d.get("emails"), list) else []
    primaire = next((x.get("value") for x in emails if isinstance(x, dict) and x.get("primary") in (True, "true", "True")), None)
    for v in (d.get("userName"), primaire, *(x.get("value") for x in emails if isinstance(x, dict))):
        if isinstance(v, str) and _EMAIL.match(v.strip()):
            return v.strip().lower()
    return None


def _nom_de(d: dict, defaut: str) -> str:
    n = d.get("name") if isinstance(d.get("name"), dict) else {}
    for v in (d.get("displayName"), n.get("formatted"), " ".join(x for x in (n.get("givenName"), n.get("familyName")) if isinstance(x, str))):
        if isinstance(v, str) and v.strip():
            return " ".join(v.split())[:120]
    return defaut


def _proteger(u: Utilisateur) -> None:
    if equipe.proprietaire(u):
        raise ErreurScim(403, "Le propriétaire de l'espace ne se gère pas par SCIM : il garde son accès quoi que dise le fournisseur.", "mutability")


async def _email_libre(s: AsyncSession, email: str, sauf: str | None = None) -> None:
    autre = (await s.execute(select(Utilisateur).where(Utilisateur.email == email))).scalar_one_or_none()
    if autre is not None and autre.id != sauf:
        raise ErreurScim(409, "Un compte existe déjà avec cette adresse.", "uniqueness")


def _pseudo(e: Espace) -> Courant:
    """Celui qui PRÉPARE les ordres de départ : le fournisseur (« scim »), avec les droits de préparation du
    propriétaire. Il ne signe rien : un gestionnaire relit et signe, l'agent revérifie."""
    u = Utilisateur(id="scim", espace_id=e.id, nom="Fournisseur d'identité (SCIM)", role_espace="proprietaire", etat="actif")
    return Courant(utilisateur=u, passkey_id=f"scim:{e.id}")


async def _retirer_signatures(s: AsyncSession, u: Utilisateur) -> None:
    ids = list((await s.execute(select(Passkey.id).where(Passkey.utilisateur_id == u.id))).scalars().all())
    for o in (await s.execute(select(Ordre).where(Ordre.espace_id == u.espace_id, Ordre.statut == "draft").with_for_update())).scalars().all():
        restantes = [a for a in o.approbations or [] if a.get("credential_id") not in ids]
        if len(restantes) != len(o.approbations or []):
            o.approbations = restantes
            o.enveloppe = {
                "order": o.octets,
                "approvals": [{k: a[k] for k in ("credential_id", "authenticator_data", "client_data_json", "signature")} for a in restantes],
            }


async def couper(s: AsyncSession, u: Utilisateur, par: str) -> dict:
    """Coupe TOUT DE SUITE l'accès au central : sessions (les flux en direct le voient à leur relecture suivante),
    jetons des assistants, notifications des téléphones, signatures des brouillons. Les passkeys restent au central
    (suspension réversible) mais n'ouvrent plus rien ; chez les agents, rien ne change sans ordre signé."""
    t = maintenant()
    n_sessions = (await s.execute(delete(SessionOuverte).where(SessionOuverte.utilisateur_id == u.id))).rowcount or 0
    n_jetons = (
        await s.execute(update(JetonMcp).where(JetonMcp.utilisateur_id == u.id, JetonMcp.revoque_le.is_(None)).values(revoque_le=t, revoque_par=par[:24]))
    ).rowcount or 0
    await s.execute(delete(AppareilPush).where(AppareilPush.utilisateur_id == u.id))
    await _retirer_signatures(s, u)
    return {"sessions": n_sessions, "jetons_assistants": n_jetons}


async def agents_qui_connaissent(s: AsyncSession, espace_id: str, membre_id: str) -> list[Agent]:
    """Agents approuvés dont l'inventaire (`trust`) annonce encore ce membre ou une de ses passkeys."""
    q = select(Agent).join(Projet, Projet.agent_id == Agent.id).where(Projet.espace_id == espace_id, Projet.retire_le.is_(None), Agent.statut == "approved")
    sortie, vus = [], set()
    for a in (await s.execute(q)).scalars().all():
        if a.id in vus:
            continue
        vus.add(a.id)
        t = (a.inventaire or {}).get("trust") or {}
        if any(m.get("id") == membre_id for m in t.get("members") or []) or any(k.get("member") == membre_id for k in t.get("keys") or []):
            sortie.append(a)
    return sortie


async def preparer_depart(s: AsyncSession, e: Espace, u: Utilisateur, effets: surveillance.Effets, raison: str) -> dict:
    """Prépare core.member.remove pour chaque agent qui connaît le membre, et ouvre l'alerte « départ à signer »
    (résolue quand plus aucun agent ne l'annonce). Rien n'est envoyé à un agent sans signature."""
    ordres, sans = await equipe.synchroniser(s, _pseudo(e), u, retrait=True)
    connaissent = await agents_qui_connaissent(s, e.id, u.id)
    if connaissent:
        n = len(connaissent)
        await surveillance.ouvrir(
            s,
            effets,
            e.id,
            f"depart:{u.id}",
            "depart",
            None,
            f"Départ à signer : {u.nom}",
            f"{raison} : plus aucun accès à la console. {n} agent{'s' if n > 1 else ''} le connai{'ssent' if n > 1 else 't'} encore : "
            "signez son retrait (core.member.remove) dans À signer.",
            "alerte",
            {"membre": u.id, "ordres": [o["id"] for o in ordres], "agents": [a.id for a in connaissent]},
        )
    return {"ordres": ordres, "sans_ordre": sans, "agents": len(connaissent)}


async def suspendre(s: AsyncSession, e: Espace, u: Utilisateur, effets: surveillance.Effets) -> dict:
    if u.suspendu_le is not None:
        return {}
    u.suspendu_le, u.etat, u.code_approbation = maintenant(), "suspendu", None
    coupe = await couper(s, u, "scim")
    depart = await preparer_depart(s, e, u, effets, "Désactivé par le fournisseur d'identité")
    await journal.inscrire(s, e.id, "membre.suspendu", {"membre": u.id, "nom": u.nom, "via": "scim", **coupe, "ordres": [o["id"] for o in depart["ordres"]]})
    return {**coupe, **depart}


async def reactiver(s: AsyncSession, e: Espace, u: Utilisateur) -> None:
    """Réactivation par le fournisseur : le membre redevient « en attente » (nouveau code) ; un gestionnaire
    l'approuve avec sa passkey, et seulement alors les ordres des agents sont préparés de nouveau (§37)."""
    if u.suspendu_le is None:
        return
    if not droit(e):
        # D197 (révisée le 2026-11-17) : le chemin existe désormais (POST /v1/membres/{id}/reactivation, gestionnaire).
        raise ErreurScim(403, "La formule de l'espace ne comprend plus SCIM : la réactivation se fait dans la console (Membres, « Réactiver »).")
    u.suspendu_le, u.etat, u.code_approbation = None, "en_attente", f"{secrets.randbelow(10**6):06d}"
    await journal.inscrire(s, e.id, "membre.reactive", {"membre": u.id, "nom": u.nom, "via": "scim", "etat": "en_attente"})


async def retirer(s: AsyncSession, e: Espace, u: Utilisateur, effets: surveillance.Effets) -> dict:
    """Suppression par le fournisseur : comme le retrait d'un membre (§37), sans confirmation (le fournisseur fait foi
    pour l'accès à la console ; la confiance des agents attend toujours une signature)."""
    coupe = await couper(s, u, "scim")
    depart = await preparer_depart(s, e, u, effets, "Supprimé par le fournisseur d'identité")
    await s.execute(delete(Passkey).where(Passkey.utilisateur_id == u.id))
    await s.execute(delete(Role).where(Role.utilisateur_id == u.id))
    u.retire_le, u.etat, u.code_approbation = maintenant(), "retire", None
    u.email = f"{u.id}@retire.invalid"
    u.sso_emetteur = u.sso_sub = None
    u.telephone = u.telephone_verifie_le = None
    await journal.inscrire(s, e.id, "membre.retire", {"membre": u.id, "nom": u.nom, "via": "scim", **coupe, "ordres": [o["id"] for o in depart["ordres"]]})
    return {**coupe, **depart}


async def _creer(s: AsyncSession, e: Espace, d: dict, effets: surveillance.Effets) -> Utilisateur:
    if not droit(e):
        raise ErreurScim(403, f"SCIM fait partie de la formule Entreprise (formule actuelle : {formules.droits(e).libelle}).")
    if e.resilie_le is not None:
        raise ErreurScim(403, "Espace résilié : plus personne n'y entre.")
    email = _email_de(d)
    if not email:
        raise ErreurScim(400, "Adresse e-mail attendue dans userName ou emails.", "invalidValue")
    await _email_libre(s, email)
    try:
        await formules.verifier_ajout(s, e.id, "membres")
    except HTTPException as err:
        raise ErreurScim(403, "La formule de l'espace n'a plus de place pour un membre.") from err
    t = maintenant()
    u = Utilisateur(
        id=f"usr_{secrets.token_hex(8)}",
        espace_id=e.id,
        nom=_nom_de(d, email.split("@")[0]),
        email=email,
        handle=secrets.token_bytes(32),
        cree_le=t,
        role_espace="membre",
        etat="en_attente",  # lot B : rien n'est lisible avant l'approbation d'un gestionnaire (code comparé)
        code_approbation=f"{secrets.randbelow(10**6):06d}",
        scim_externe=str(d["externalId"])[:255] if isinstance(d.get("externalId"), str) else None,
        scim_le=t,
    )
    s.add(u)
    await s.flush()
    await journal.inscrire(s, e.id, "membre.rejoint", {"membre": u.id, "nom": u.nom, "via": "scim", "email": email})
    if "active" in d and not _booleen(d["active"]):
        await suspendre(s, e, u, effets)
    return u


async def _appliquer(s: AsyncSession, e: Espace, u: Utilisateur, champs: dict, effets: surveillance.Effets) -> list[str]:
    """Applique des attributs (PUT, PATCH) ; renvoie ce qui a changé. `active` passe en dernier."""
    faits = []
    if "userName" in champs or "emails" in champs:
        email = _email_de({k: champs[k] for k in ("userName", "emails") if k in champs})
        if email and email != u.email:
            _proteger(u)
            await _email_libre(s, email, u.id)
            u.email = email
            faits.append("adresse")
    nom = _nom_de(champs, "")
    if nom and nom != u.nom:
        _proteger(u)
        u.nom = nom
        faits.append("nom")
    if isinstance(champs.get("externalId"), str) and champs["externalId"] != u.scim_externe:
        u.scim_externe = champs["externalId"][:255]
        faits.append("externalId")
    if "active" in champs:
        actif = _booleen(champs["active"])
        if actif != (u.suspendu_le is None):
            _proteger(u)
            if actif:
                await reactiver(s, e, u)
                faits.append("réactivé (en attente d'approbation)")
            else:
                await suspendre(s, e, u, effets)
                faits.append("désactivé")
    if u.scim_le is None:
        u.scim_le = maintenant()  # membre existant désormais tenu par le fournisseur
    return faits


def _operations(d: dict) -> dict:
    """PATCH (RFC 7644 §3.5.2) → attributs à appliquer. add/replace (sans casse) ; `remove` seulement sur
    externalId. Chemins pris en charge : active, userName, displayName, name.formatted, name.givenName,
    name.familyName, externalId, emails, emails[type eq "work"].value. Un chemin inconnu est ignoré (les
    fournisseurs envoient des attributs que Kantama ne tient pas : titre, téléphone…)."""
    ops = d.get("Operations")
    if not isinstance(ops, list) or not ops:
        raise ErreurScim(400, "« Operations » attendu.", "invalidSyntax")
    champs: dict = {}
    nom: dict = {}
    for op in ops:
        if not isinstance(op, dict):
            raise ErreurScim(400, "Opération illisible.", "invalidSyntax")
        genre = str(op.get("op", "")).lower()
        chemin = op.get("path")
        valeur = op.get("value")
        if genre not in ("add", "replace", "remove"):
            raise ErreurScim(400, f"Opération inconnue : {genre}.", "invalidSyntax")
        if genre == "remove":
            if isinstance(chemin, str) and chemin.lower() == "externalid":
                champs["externalId"] = ""
            continue
        if chemin is None:
            if not isinstance(valeur, dict):
                raise ErreurScim(400, "Sans « path », « value » doit être un objet.", "invalidValue")
            for k, v in valeur.items():
                if k.lower().startswith("name.") and isinstance(v, str):
                    nom[k.split(".", 1)[1]] = v
                elif k == "name" and isinstance(v, dict):
                    nom.update(v)
                else:
                    champs[k] = v
            continue
        c = str(chemin)
        cl = c.lower()
        if cl == "active":
            champs["active"] = valeur
        elif cl == "username":
            champs["userName"] = valeur
        elif cl == "displayname":
            champs["displayName"] = valeur
        elif cl == "externalid":
            champs["externalId"] = valeur
        elif cl.startswith("name."):
            nom[c.split(".", 1)[1]] = valeur
        elif cl == "name" and isinstance(valeur, dict):
            nom.update(valeur)
        elif cl == "emails" or (cl.startswith("emails[") and cl.endswith(".value")):
            champs["emails"] = valeur if isinstance(valeur, list) else [{"value": valeur, "primary": True}]
    if nom:
        champs["name"] = {k: v for k, v in nom.items() if isinstance(v, str)}
    return champs


# ── Points SCIM ─────────────────────────────────────────────────────────────
@r.get("/v2/ServiceProviderConfig")
async def configuration(req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        return (
            200,
            {
                "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
                "documentationUri": f"{url_console()}/documentation/scim",
                "patch": {"supported": True},
                "bulk": {"supported": False, "maxOperations": 0, "maxPayloadSize": 0},
                "filter": {"supported": True, "maxResults": reglages().scim_page_max},
                "changePassword": {"supported": False},
                "sort": {"supported": False},
                "etag": {"supported": False},
                "authenticationSchemes": [
                    {"type": "oauthbearertoken", "name": "Jeton porteur", "description": "Jeton SCIM de l'espace, créé dans la console.", "primary": True}
                ],
                "meta": {"resourceType": "ServiceProviderConfig", "location": f"{adresse()}/ServiceProviderConfig"},
            },
            "configuration lue",
        )

    return await _appel(req, s, faire)


@r.get("/v2/ResourceTypes")
async def types(req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        user = {
            "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
            "id": "User",
            "name": "User",
            "endpoint": "/Users",
            "schema": SCHEMA_USER,
            "meta": {"resourceType": "ResourceType", "location": f"{adresse()}/ResourceTypes/User"},
        }
        return 200, {"schemas": [SCHEMA_LISTE], "totalResults": 1, "startIndex": 1, "itemsPerPage": 1, "Resources": [user]}, "types lus"

    return await _appel(req, s, faire)


@r.get("/v2/Schemas")
async def schemas(req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        attr = [
            {
                "name": "userName",
                "type": "string",
                "multiValued": False,
                "required": True,
                "caseExact": False,
                "mutability": "readWrite",
                "returned": "default",
                "uniqueness": "server",
            },
            {"name": "displayName", "type": "string", "multiValued": False, "required": False, "mutability": "readWrite", "returned": "default"},
            {"name": "active", "type": "boolean", "multiValued": False, "required": False, "mutability": "readWrite", "returned": "default"},
            {"name": "externalId", "type": "string", "multiValued": False, "required": False, "mutability": "readWrite", "returned": "default"},
            {"name": "emails", "type": "complex", "multiValued": True, "required": False, "mutability": "readWrite", "returned": "default"},
            {"name": "name", "type": "complex", "multiValued": False, "required": False, "mutability": "readWrite", "returned": "default"},
        ]
        sch = {"id": SCHEMA_USER, "name": "User", "description": "Membre de l'espace Kantama", "attributes": attr, "meta": {"resourceType": "Schema"}}
        return 200, {"schemas": [SCHEMA_LISTE], "totalResults": 1, "startIndex": 1, "itemsPerPage": 1, "Resources": [sch]}, "schémas lus"

    return await _appel(req, s, faire)


@r.get("/v2/Users")
async def lister(req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        debut = max(1, _entier(req, "startIndex", 1))
        n = max(0, min(reglages().scim_page_max, _entier(req, "count", reglages().scim_page_max)))
        q = select(Utilisateur).where(Utilisateur.espace_id == e.id, Utilisateur.retire_le.is_(None))
        filtre = req.query_params.get("filter")
        if filtre:
            m = _FILTRE.match(filtre)
            if not m:
                raise ErreurScim(400, 'Filtre non pris en charge : seul « attribut eq "valeur" » est accepté.', "invalidFilter")
            q = q.where(_cle_filtre(m.group(1), m.group(3).replace('\\"', '"')))
        tous = (await s.execute(q.order_by(Utilisateur.cree_le, Utilisateur.id))).scalars().all()
        page = tous[debut - 1 : debut - 1 + n]
        corps = {"schemas": [SCHEMA_LISTE], "totalResults": len(tous), "startIndex": debut, "itemsPerPage": len(page), "Resources": [vue_user(u) for u in page]}
        return 200, corps, f"{len(page)} membre(s) sur {len(tous)}" + (f" · filtre {filtre[:80]}" if filtre else "")

    return await _appel(req, s, faire)


@r.post("/v2/Users")
async def creer(req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        d = await _corps(req)
        u = await _creer(s, e, d, effets)
        return 201, vue_user(u), f"créé : {u.nom} ({u.email}), en attente d'approbation" + (" · désactivé" if u.suspendu_le else "")

    return await _appel(req, s, faire)


@r.get("/v2/Users/{user_id}")
async def lire(user_id: str, req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        u = await _user(s, e, user_id)
        return 200, vue_user(u), f"lu : {u.nom}"

    return await _appel(req, s, faire)


@r.put("/v2/Users/{user_id}")
async def remplacer(user_id: str, req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        d = await _corps(req)
        u = await _user(s, e, user_id)
        faits = await _appliquer(s, e, u, d, effets)
        return 200, vue_user(u), f"remplacé : {u.nom} · " + (", ".join(faits) or "rien ne change")

    return await _appel(req, s, faire)


@r.patch("/v2/Users/{user_id}")
async def modifier(user_id: str, req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        d = await _corps(req)
        if SCHEMA_PATCH not in (d.get("schemas") or []):
            raise ErreurScim(400, f"Schéma {SCHEMA_PATCH} attendu.", "invalidSyntax")
        u = await _user(s, e, user_id)
        faits = await _appliquer(s, e, u, _operations(d), effets)
        return 200, vue_user(u), f"modifié : {u.nom} · " + (", ".join(faits) or "rien ne change")

    return await _appel(req, s, faire)


@r.delete("/v2/Users/{user_id}")
async def supprimer(user_id: str, req: Request, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        u = await _user(s, e, user_id)
        _proteger(u)
        nom = u.nom
        r_ = await retirer(s, e, u, effets)
        return 204, None, f"retiré : {nom} · {len(r_['ordres'])} ordre(s) de retrait à signer"

    return await _appel(req, s, faire)


@r.api_route("/v2/Groups", methods=["GET", "POST"])
@r.api_route("/v2/Groups/{groupe}", methods=["GET", "PUT", "PATCH", "DELETE"])
async def groupes(req: Request, groupe: str | None = None, s: AsyncSession = Depends(session, scope="function")):
    async def faire(e, effets):
        if req.method == "GET" and groupe is None:
            # Les fournisseurs sondent /Groups : liste vide plutôt qu'une erreur (les rôles restent dans la console).
            return 200, {"schemas": [SCHEMA_LISTE], "totalResults": 0, "startIndex": 1, "itemsPerPage": 0, "Resources": []}, "groupes : aucun"
        raise ErreurScim(501, "Les groupes ne sont pas pris en charge : les rôles par environnement se règlent dans la console (Membres).")

    return await _appel(req, s, faire)


# ── Console : jeton, adresse, journal des appels ────────────────────────────
class Geste(BaseModel):
    confirmation: confirmations.Confirmation


async def _vue(s: AsyncSession, c: Courant) -> dict:
    e = await s.get(Espace, c.espace_id)
    j = await s.get(JetonScim, c.espace_id)
    gestionnaire = await equipe.gestionnaire(s, c.utilisateur)
    appels = (
        (await s.execute(select(AppelScim).where(AppelScim.espace_id == c.espace_id).order_by(AppelScim.id.desc()).limit(50))).scalars().all() if gestionnaire else []
    )
    par = await s.get(Utilisateur, j.cree_par) if j else None
    tenus = (
        (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == c.espace_id, Utilisateur.scim_le.is_not(None), Utilisateur.retire_le.is_(None))))
        .scalars()
        .all()
    )
    return {
        "droit": droit(e),
        "formule": formules.droits(e).libelle,
        "fige": not droit(e) and j is not None,
        "gestionnaire": gestionnaire,
        "adresse": adresse(),
        "jeton": {"debut": j.debut, "cree_le": j.cree_le, "cree_par": par.nom if par else None, "utilise_le": j.utilise_le} if j else None,
        "appels": [{"id": a.id, "at": a.at, "methode": a.methode, "chemin": a.chemin, "statut": a.statut, "resume": a.resume} for a in appels],
        "membres": {"tenus": len(tenus), "suspendus": sum(1 for u in tenus if u.suspendu_le), "en_attente": sum(1 for u in tenus if u.etat == "en_attente")},
    }


@r.get("")
async def vue(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await _vue(s, c)


@r.post("/jeton", status_code=201)
async def creer_jeton(d: Geste, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Crée (ou remplace) le jeton SCIM : gestionnaire, passkey (il crée et désactive des membres). Montré une fois."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id)
    if not droit(e):
        raise HTTPException(
            402,
            {"code": "limite_formule", "ressource": "scim", "formule": formules.droits(e).nom, "message": "SCIM fait partie de la formule Entreprise."},
        )
    pk = await confirmations.verifier(s, c, d.confirmation, "scim.jeton", c.espace_id)
    jeton = PREFIXE + b64(secrets.token_bytes(32))
    ancien = await s.get(JetonScim, c.espace_id)
    if ancien is not None:
        await s.delete(ancien)
        await s.flush()
    s.add(JetonScim(espace_id=c.espace_id, jeton_sha256=sha256(jeton.encode()), debut=jeton[:12], cree_le=maintenant(), cree_par=c.utilisateur.id))
    await journal.inscrire(s, c.espace_id, "scim.jeton_cree", {"par": c.utilisateur.id, "via": pk.libelle, "remplace": ancien is not None})
    await s.flush()
    return {**(await _vue(s, c)), "jeton_clair": jeton}


@r.delete("/jeton")
async def revoquer_jeton(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Révoque le jeton (toutes les formules) : le fournisseur ne peut plus rien pousser."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    j = await s.get(JetonScim, c.espace_id)
    if j is None:
        raise HTTPException(404, "Aucun jeton SCIM.")
    await s.delete(j)
    await journal.inscrire(s, c.espace_id, "scim.jeton_revoque", {"par": c.utilisateur.id})
    await s.flush()
    return await _vue(s, c)


@r.post("/departs/{membre_id}")
async def depart(membre_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Prépare de nouveau core.member.remove pour un membre suspendu ou retiré (ordre échu, agent revenu)."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    u = await s.get(Utilisateur, membre_id)
    if u is None or u.espace_id != c.espace_id or (u.suspendu_le is None and u.retire_le is None):
        raise HTTPException(404, "Aucun départ en cours pour ce membre.")
    e = await s.get(Espace, c.espace_id)
    effets: surveillance.Effets = []
    d = await preparer_depart(s, e, u, effets, "Parti")
    await s.flush()
    webhooks.notifier(effets)
    return {"membre": u.id, **d}


async def departs() -> None:
    """Boucle du central : une alerte « départ à signer » se résout quand plus aucun agent n'annonce le membre."""
    from .db import fabrique
    from .modeles import Alerte

    effets: surveillance.Effets = []
    async with fabrique()() as s:
        ouvertes = (await s.execute(select(Alerte).where(Alerte.regle == "depart", Alerte.etat.in_(surveillance.ACTIVES)))).scalars().all()
        for a in ouvertes:
            membre = (a.donnees or {}).get("membre")
            if membre and not await agents_qui_connaissent(s, a.espace_id, membre):
                await surveillance.resoudre(s, effets, a.espace_id, a.cle, "retire_des_agents")
        await s.commit()
    webhooks.notifier(effets)
