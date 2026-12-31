"""Confirmations fortes et retrait d'une passkey (planche v8 : C:appareil-retrait, C:enrol-approuver).

Voir confirmations.py pour les règles. Le retrait au central coupe la passkey de la console (connexion,
signature d'ordres préparés ici) ; chaque agent, lui, ne l'oublie qu'en exécutant l'ordre signé
core.trust.remove préparé ici pour lui (docs/protocole-ordres-signes.md).
"""

from __future__ import annotations

import json
import secrets
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, journal
from .auth import Courant, courant, ouvrir
from .crypto import de64, maintenant, sha256
from .db import session
from .modeles import Agent, CodeSecours, Espace, Passkey, Projet, SessionOuverte, Utilisateur

r = APIRouter(prefix="/v1", tags=["confiance"])


class DemandeOptions(BaseModel):
    but: Literal[
        "agent.approbation",
        "passkey.retrait",
        "codes.regeneration",
        "liaison.approbation",
        "passkey.reactivation",
        "membre.approbation",
        "membre.retrait",
        "membre.reactivation",  # D197 (révisée le 2026-11-17) : annuler une désactivation SCIM, SCIM ne tenant plus les membres
        "espace.resiliation",
        "espace.reouverture",
        "domaine.activation",
        "domaine.arrivee",
        "domaine_principal.arrivee",  # changement de domaine principal : passkey sur le nouveau domaine
        "domaine.retrait",
        "sso.configuration",
        "passkey.approbation",
        "scim.jeton",  # lot H (§46) : créer le jeton SCIM de l'espace (il crée et désactive des membres)
        "projet.retrait",  # retirer de la console un projet dont l'agent est révoqué (aucun ordre possible)
    ]
    cible: str


class Retrait(BaseModel):
    confirmation: confirmations.Confirmation


@r.post("/confirmations/options")
async def options(d: DemandeOptions, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await confirmations.options(s, c, d.but, d.cible)


async def _passkey(s: AsyncSession, c: Courant, passkey_id: str) -> Passkey:
    pk = await s.get(Passkey, passkey_id)
    if pk is None or pk.utilisateur_id != c.utilisateur.id:
        raise HTTPException(404, "Passkey inconnue.")
    return pk


async def _restantes(s: AsyncSession, c: Courant, passkey_id: str) -> list[Passkey]:
    lignes = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == c.utilisateur.id).order_by(Passkey.rang))).scalars().all()
    return [p for p in lignes if p.id != passkey_id and not p.en_attente_le]  # lot F : une passkey en attente ne confirme rien


@r.get("/passkeys/{passkey_id}/retrait")
async def etat_retrait(passkey_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    pk = await _passkey(s, c, passkey_id)
    restantes = await _restantes(s, c, pk.id)
    return {
        "possible": len(restantes) >= 1,
        "requises": min(2, len(restantes)),
        "restantes": [{"id": p.id, "libelle": p.libelle, "cet_appareil": p.id == c.passkey_id} for p in restantes],
        "demande": confirmations.vue_demande(await confirmations.demande_retrait(s, c.espace_id, pk.id)),
    }


@r.post("/passkeys/{passkey_id}/retrait")
async def retirer(passkey_id: str, d: Retrait, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    pk = await _passkey(s, c, passkey_id)
    restantes = await _restantes(s, c, pk.id)
    if not restantes:
        raise HTTPException(409, "Jamais la dernière : ajoutez d'abord un autre appareil.")
    signe = await confirmations.verifier(s, c, d.confirmation, "passkey.retrait", pk.id, exclure={pk.id})
    demande = await confirmations.demande_retrait(s, c.espace_id, pk.id) or await confirmations.nouvelle_demande(s, c.espace_id, pk.id, min(2, len(restantes)))
    signataires = list(demande.donnees.get("signataires", []))
    if any(x.get("passkey") == signe.id for x in signataires):
        raise HTTPException(409, "Cet appareil a déjà signé ce retrait : il faut un autre appareil.")
    signataires.append({"passkey": signe.id, "libelle": signe.libelle})
    demande.donnees = {**demande.donnees, "signataires": signataires}
    await journal.inscrire(
        s,
        c.espace_id,
        "passkey.retrait_signe",
        {"passkey": pk.id[:16], "libelle": pk.libelle, "par": signe.libelle, "signees": len(signataires), "requises": demande.donnees["requises"]},
    )
    if len(signataires) < demande.donnees["requises"]:
        return {"retiree": False, "demande": confirmations.vue_demande(demande), "ordres": []}

    # Retrait au central : la passkey ne peut plus ouvrir de session ni signer d'ordre préparé ici.
    await s.delete(demande)
    await s.execute(delete(SessionOuverte).where(SessionOuverte.passkey_id == pk.id))
    libelle, cid = pk.libelle, pk.id
    await s.delete(pk)
    await journal.inscrire(
        s, c.espace_id, "passkey.retiree", {"passkey": cid[:16], "libelle": libelle, "par": c.utilisateur.id, "signataires": [x["libelle"] for x in signataires]}
    )
    # Puis un ordre core.trust.remove par agent approuvé (un par projet gardé) : à relire et signer.
    ordres, sans = await _preparer_pour_agents(s, c, "core.trust.remove", {"credential_id": cid})
    return {"retiree": True, "demande": None, "ordres": ordres, "sans_ordre": sans}


async def _preparer_pour_agents(s: AsyncSession, c: Courant, action: str, params: dict, membre: str | None = None, domaine: str | None = None) -> tuple[list, list]:
    """Prépare l'ordre `action` pour chaque agent approuvé (un ordre par agent, dans le projet qu'il garde)."""
    from .equipe import gere_les_membres
    from .routes_ordres import Preparation, preparer_ordre

    ordres, sans = [], []
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id).order_by(Projet.nom))).scalars().all()
    vus: set[str] = set()
    for p in projets:
        a = await s.get(Agent, p.agent_id) if p.agent_id else None
        if a is None or a.statut != "approved" or a.id in vus:
            continue
        vus.add(a.id)
        if membre and not gere_les_membres(p):
            sans.append({"projet": p.nom, "agent": a.id, "hote": a.hote, "raison": "Agent à mettre à jour : il ne connaît pas encore les membres."})
            continue
        if membre and not any(x.get("id") == membre for x in ((a.inventaire or {}).get("trust") or {}).get("members") or []):
            sans.append({"projet": p.nom, "agent": a.id, "hote": a.hote, "raison": "Ce membre ne signe pas sur cet agent (page Membres)."})
            continue
        params_a = {k: v for k, v in params.items() if k != "rp_id"}
        if domaine:
            # Lot E et changement de domaine principal : la passkey est rattachée chez l'agent au domaine où elle a été
            # créée. Son domaine épinglé : sans rp_id (il la vérifie contre lui) ; un autre domaine : rp_id, et
            # seulement s'il l'a déjà accepté par ordre signé (core.rp.add), sinon il refuserait l'ordre.
            from .domaines import agent_connait, agent_sait, principal_de_agent

            if domaine != principal_de_agent(a):
                if not agent_sait(a) or not agent_connait(a, domaine):
                    raison = (
                        "Agent à mettre à jour : il ne connaît pas les domaines personnalisés."
                        if not agent_sait(a)
                        else f"L'agent n'accepte pas encore {domaine} : signez d'abord l'ordre qui l'ajoute."
                    )
                    sans.append({"projet": p.nom, "agent": a.id, "hote": a.hote, "raison": raison})
                    continue
                params_a["rp_id"] = domaine
        elif "rp_id" in params:
            params_a["rp_id"] = params["rp_id"]
        try:
            o, _ = await preparer_ordre(s, c, Preparation(projet=p.nom, env=(p.environnements or [""])[0], action=action, params=params_a))
            ordres.append({"id": o.id, "projet": p.nom, "agent": a.id, "hote": a.hote})
        except HTTPException as e:
            sans.append({"projet": p.nom, "agent": a.id, "hote": a.hote, "raison": e.detail if isinstance(e.detail, str) else str(e.detail)})
    return ordres, sans


@r.post("/passkeys/{passkey_id}/diffusion")
async def diffuser(passkey_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Planche v8 (C:appareil-ajout) : la nouvelle passkey ne compte pour un agent qu'après l'ordre core.trust.add,
    signé par DEUX appareils qu'il connaît déjà. Prépare cet ordre pour chaque agent approuvé."""
    pk = await _passkey(s, c, passkey_id)
    if pk.en_attente_le:
        raise HTTPException(409, {"code": "passkey_en_attente", "message": "Cette passkey attend son approbation : aucun agent ne la reçoit avant."})
    params = {"credential_id": pk.id, "alg": "RS256" if pk.alg == -257 else "ES256", "public_key": pk.cle_spki, "label": pk.libelle[:64]}
    if c.utilisateur.role_espace != "proprietaire":
        # Équipe (lot B) : la passkey d'un membre est rattachée à lui ; un agent qui ne connaît pas encore les
        # membres ne la reçoit pas (il la croirait au propriétaire).
        params["member"] = c.utilisateur.id
    from .domaines import rp_effectif

    # Lot E / changement de domaine principal : rp_id ajouté agent par agent (absent sur son domaine épinglé).
    ordres, sans = await _preparer_pour_agents(s, c, "core.trust.add", params, membre=params.get("member"), domaine=rp_effectif(pk.rp_id))
    await journal.inscrire(s, c.espace_id, "passkey.diffusion_preparee", {"passkey": pk.id[:16], "libelle": pk.libelle, "ordres": len(ordres)})
    return {"ordres": ordres, "sans_ordre": sans}


@r.get("/confiance/agents")
async def confiance_des_agents(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Ce que chaque agent approuvé connaît des passkeys (planche v8, C:appareils « Agents qui connaissent ces
    passkeys ») : la liste remise à son approbation, puis les ordres core.trust.add / core.trust.remove qu'il a
    exécutés (résultats signés). Les identifiants sont tronqués à 16 caractères, comme dans le journal."""
    from .modeles import Evenement, Ordre

    agents = (await s.execute(select(Agent).where(Agent.espace_id == c.espace_id, Agent.statut == "approved"))).scalars().all()
    remises = (await s.execute(select(Evenement).where(Evenement.espace_id == c.espace_id, Evenement.type == "agent.confiance_remise"))).scalars().all()
    ordres = (
        (
            await s.execute(
                select(Ordre)
                .where(Ordre.espace_id == c.espace_id, Ordre.action.in_(("core.trust.add", "core.trust.remove")), Ordre.statut == "succeeded")
                .order_by(Ordre.cree_le)
            )
        )
        .scalars()
        .all()
    )
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id))).scalars().all()
    actuelles = {p.id[:16] for p in (await s.execute(select(Passkey).where(Passkey.utilisateur_id == c.utilisateur.id))).scalars().all()}
    sortie = []
    for a in agents:
        connues: list[str] = []
        for e in remises:
            if e.donnees.get("agent") == a.id:
                connues = list(e.donnees.get("passkeys") or [])
        for o in ordres:
            if o.agent_id != a.id:
                continue
            try:
                cid = str(json.loads(de64(o.octets or (o.enveloppe or {}).get("order", ""))).get("params", {}).get("credential_id", ""))[:16]
            except (ValueError, AttributeError):
                continue
            if o.action == "core.trust.add" and cid and cid not in connues:
                connues.append(cid)
            elif o.action == "core.trust.remove":
                connues = [x for x in connues if x != cid]
        p = next((x.nom for x in projets if x.agent_id == a.id), None)
        sortie.append(
            {
                "agent": a.id,
                "hote": a.hote,
                "projet": p,
                "muet": a.dernier_signe is None,
                "dernier_signe": a.dernier_signe,
                "passkeys": connues,
                "a_jour": set(connues) == actuelles,
            }
        )
    return sortie


# ── Codes de secours ────────────────────────────────────────────────────────
ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"  # sans 0/o, 1/l/i
NB_CODES = 10
_ESSAIS: dict[str, list[int]] = {}  # espace → horodatages des essais de code (anti-force brute, en mémoire)


class CodeEntre(BaseModel):
    espace: str = Field(max_length=40)
    code: str = Field(max_length=32)


class Regeneration(BaseModel):
    confirmation: confirmations.Confirmation


def _normal(code: str) -> str:
    return "".join(ch for ch in code.lower() if ch in ALPHABET)


@r.get("/codes-secours")
async def codes(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    lignes = (await s.execute(select(CodeSecours).where(CodeSecours.utilisateur_id == c.utilisateur.id).order_by(CodeSecours.rang))).scalars().all()
    return {
        "total": len(lignes),
        "restants": sum(1 for x in lignes if x.utilise_le is None),
        "cree_le": lignes[0].cree_le if lignes else None,
        "utilises": [{"rang": x.rang, "le": x.utilise_le} for x in lignes if x.utilise_le is not None],
    }


@r.post("/codes-secours", status_code=201)
async def regenerer(d: Regeneration, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Crée 10 nouveaux codes (les anciens ne valent plus rien) ; confirmé par passkey. Montrés une seule fois."""
    await confirmations.verifier(s, c, d.confirmation, "codes.regeneration", c.utilisateur.id)
    await s.execute(delete(CodeSecours).where(CodeSecours.utilisateur_id == c.utilisateur.id))
    t = maintenant()
    sortie = []
    for i in range(NB_CODES):
        brut = "".join(secrets.choice(ALPHABET) for _ in range(10))
        s.add(CodeSecours(utilisateur_id=c.utilisateur.id, code_sha256=sha256(brut.encode()), rang=i + 1, cree_le=t))
        sortie.append(f"{brut[:5]}-{brut[5:]}")
    await journal.inscrire(s, c.espace_id, "codes_secours.crees", {"par": c.utilisateur.id, "nombre": NB_CODES})
    return {"codes": sortie, "cree_le": t}


@r.post("/session/secours")
async def connexion_secours(e: CodeEntre, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    """« Appareil perdu ? » : un code de secours ouvre UNE session, sans passkey. Elle ne signe rien."""
    t = maintenant()
    essais = [x for x in _ESSAIS.get(e.espace, []) if x > t - 900]
    if len(essais) >= 10:
        raise HTTPException(429, "Trop d'essais : réessayez dans quelques minutes.")
    _ESSAIS[e.espace] = [*essais, t]
    esp = (await s.execute(select(Espace).where(Espace.slug == e.espace))).scalar_one_or_none()
    code = (
        (await s.execute(select(CodeSecours).where(CodeSecours.code_sha256 == sha256(_normal(e.code).encode()), CodeSecours.utilise_le.is_(None)))).scalar_one_or_none()
        if esp
        else None
    )
    u = await s.get(Utilisateur, code.utilisateur_id) if code else None
    if code is None or u is None or esp is None or u.espace_id != esp.id:
        from . import acces

        await acces.noter_refus("secours", "code inconnu ou utilisé", espace_id=esp.id if esp else None)
        raise HTTPException(401, "Code de secours inconnu ou déjà utilisé.")
    from . import equipe, routes_sso

    if await routes_sso.obligatoire_pour(s, u) and not await equipe.gestionnaire(s, u):
        # SSO obligatoire (lot F, D167) : les codes de secours restent la porte des gestionnaires (fournisseur en
        # panne), pas celle d'un membre que le fournisseur a suspendu.
        raise routes_sso.refus_obligatoire(await routes_sso.fournisseur(s, u.espace_id))
    code.utilise_le = t
    jeton = await ouvrir(s, reponse, u.id, f"secours:{code.rang}")
    await journal.inscrire(s, esp.id, "codes_secours.utilise", {"par": u.id, "rang": code.rang})
    return {"jeton": jeton}
