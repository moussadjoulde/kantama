"""Agents : codes d'enrôlement, enrôlement prouvé, approbation par empreinte, inventaire, ordres.

Le central ne peut rien ordonner seul : il relaie des enveloppes signées par passkey, que
l'agent vérifie contre SA liste de confiance (docs/protocole-ordres-signes.md).
"""

from __future__ import annotations

import json

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal
from .auth import Courant, courant
from .config import reglages
from .confirmations import Confirmation
from .confirmations import verifier as verifier_confirmation
from .connexions import registre
from .crypto import (
    DOMAINE_ENROLEMENT,
    DOMAINE_ETAT,
    b64,
    de64,
    egal,
    empreinte_agent,
    identifiant,
    maintenant,
    message,
    normaliser_code,
    nouveau_code,
    sha256,
    verifier_agent,
)
from .db import session
from .modeles import Agent, CodeEnrolement, Espace, Ordre, Passkey, Projet, Utilisateur
from .relais import transmettre

r = APIRouter(prefix="/v1/agents", tags=["agents"])


class Enrolement(BaseModel):
    code: str = Field(max_length=16)
    public_key: str = Field(max_length=64)
    fingerprint: str = Field(pattern=r"^[0-9a-f]{16}$")
    hostname: str = Field(min_length=1, max_length=253)
    version: str = Field(min_length=1, max_length=32)
    os: str = Field(min_length=1, max_length=32)
    proof: str = Field(max_length=128)
    # Planche v8 (C:enrol-verifs) : constat du serveur par l'agent (informatif, hors preuve).
    checks: dict | None = None


class Decision(BaseModel):
    fingerprint: str = Field(description="empreinte recopiée depuis la sortie de l'agent")
    # Planche v8 (C:enrol-approuver) : « Approuver avec ma passkey ». La console l'envoie toujours ; vérifiée si présente.
    confirmation: Confirmation | None = None


class EnveloppeEntrante(BaseModel):
    envelope: dict


def _projet(a: Agent) -> str | None:
    """Nom du projet que déclare le manifeste de l'agent (inventaire), borné ; None s'il est inconnu."""
    p = ((a.inventaire or {}).get("manifest") or {}).get("project")
    if isinstance(p, dict):
        p = p.get("name")
    return str(p)[:64] if isinstance(p, str) and p else None


def _vue(a: Agent) -> dict:
    connecte = registre.connecte(a.id)
    muet = a.dernier_signe is not None and maintenant() - a.dernier_signe > 3 * reglages().battement_s
    return {
        "id": a.id,
        "empreinte": a.empreinte,
        "empreinte_groupee": " ".join(a.empreinte[i : i + 4] for i in range(0, 16, 4)),
        "hote": a.hote,
        # Projet déclaré dans le manifeste (dernier inventaire) : plusieurs agents peuvent partager un serveur.
        "projet": _projet(a),
        "version": a.version,
        "systeme": a.systeme,
        "statut": a.statut,
        "cree_le": a.cree_le,
        "decide_le": a.decide_le,
        "connecte": connecte,
        "muet": bool(connecte and muet),
        "dernier_signe": a.dernier_signe,
        "inventaire_le": a.inventaire_le,
        # Vérifications annoncées à l'enrôlement (gardées jusqu'au premier inventaire).
        "verifications": (a.inventaire or {}).get("enrolement") if a.statut == "pending" or not a.inventaire_le else None,
        # Lot H (§46) : file d'envoi de l'agent, d'après son dernier battement (éléments en attente, plus ancien).
        # `persistent` faux ou absent : agent d'avant le lot H (file en mémoire, perdue s'il redémarre).
        "file": a.file_etat,
    }


def _verifications(checks: dict | None, t: int) -> dict | None:
    """Garde un constat d'enrôlement borné et typé (rien d'autre n'est conservé)."""
    if not isinstance(checks, dict):
        return None
    at = checks.get("at")
    sortie: dict = {"recu_le": t, "ecart_horloge_s": t - at if isinstance(at, int) else None}
    sha = checks.get("binary_sha256")
    if isinstance(sha, str) and len(sha) == 64 and all(c in "0123456789abcdef" for c in sha):
        sortie["binaire_sha256"] = sha
    d = checks.get("docker")
    if isinstance(d, dict):
        sortie["docker"] = {k: str(d[k])[:64] for k in ("version", "error") if isinstance(d.get(k), str)}
    m = checks.get("manifest")
    if isinstance(m, dict):
        sortie["manifeste"] = {
            "projet": str(m.get("project", ""))[:64],
            "actions": m.get("actions") if isinstance(m.get("actions"), int) else 0,
            "environnements": [str(x)[:32] for x in (m.get("environments") or [])[:10]] if isinstance(m.get("environments"), list) else [],
            "erreur": str(m["error"])[:200] if isinstance(m.get("error"), str) else None,
        }
    cs = checks.get("containers")
    if isinstance(cs, list):
        sortie["conteneurs"] = [
            {"nom": str(x.get("name", ""))[:128], "image": str(x.get("image", ""))[:200], "etat": str(x.get("state", ""))[:32]} for x in cs[:50] if isinstance(x, dict)
        ]
    return sortie


async def _agent_de(s: AsyncSession, c: Courant, agent_id: str) -> Agent:
    a = await s.get(Agent, agent_id)
    if a is None or a.espace_id != c.espace_id:
        raise HTTPException(404, "Agent inconnu.")
    return a


# ── Console (session requise) ───────────────────────────────────────────────
@r.post("/codes", status_code=201)
async def creer_code(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    # Formules (§36) : un code de plus ne sert qu'à ajouter un agent ; refusé (402) si la formule est pleine.
    await formules.verifier_ajout(s, c.espace_id, "agents")
    code, t = nouveau_code(), maintenant()
    s.add(
        CodeEnrolement(
            id=identifiant("cod"), espace_id=c.espace_id, code_sha256=sha256(code.encode()), cree_par=c.utilisateur.id, cree_le=t, expire_le=t + reglages().code_duree_s
        )
    )
    await journal.inscrire(s, c.espace_id, "agent.code_cree", {"par": c.utilisateur.id, "expire_le": t + reglages().code_duree_s})
    return {"code": code, "expire_le": t + reglages().code_duree_s, "commande": f"sudo kantama agent enroler --central {reglages().url_publique} --code {code}"}


@r.get("")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    lignes = (await s.execute(select(Agent).where(Agent.espace_id == c.espace_id).order_by(Agent.cree_le))).scalars().all()
    return [_vue(a) for a in lignes]


@r.get("/{agent_id}")
async def detail(agent_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    a = await _agent_de(s, c, agent_id)
    return {**_vue(a), "inventaire": a.inventaire}


@r.post("/{agent_id}/approbation")
async def approuver(agent_id: str, d: Decision, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    a = await _agent_de(s, c, agent_id)
    if a.statut != "pending":
        raise HTTPException(409, f"Agent déjà {a.statut}.")
    if d.confirmation is not None:
        await verifier_confirmation(s, c, d.confirmation, "agent.approbation", a.id)
    saisie = d.fingerprint.replace(" ", "").lower()
    if not egal(saisie, a.empreinte):
        await journal.inscrire(s, c.espace_id, "agent.empreinte_differente", {"agent": a.id, "par": c.utilisateur.id})
        await s.commit()  # l'événement doit rester au journal malgré le refus
        raise HTTPException(409, "Les empreintes diffèrent : n'approuvez pas cet agent.")
    a.statut, a.decide_le, a.decide_par = "approved", maintenant(), c.utilisateur.id
    await journal.inscrire(s, c.espace_id, "agent.approuve", {"agent": a.id, "empreinte": a.empreinte, "hote": a.hote, "par": c.utilisateur.id})
    return _vue(a)


@r.post("/{agent_id}/refus")
async def refuser(agent_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    a = await _agent_de(s, c, agent_id)
    if a.statut != "pending":
        raise HTTPException(409, f"Agent déjà {a.statut}.")
    a.statut, a.decide_le, a.decide_par = "refused", maintenant(), c.utilisateur.id
    await journal.inscrire(s, c.espace_id, "agent.refuse", {"agent": a.id, "empreinte": a.empreinte, "par": c.utilisateur.id})
    return _vue(a)


@r.post("/{agent_id}/revocation")
async def revoquer(agent_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    a = await _agent_de(s, c, agent_id)
    if a.statut != "approved":
        raise HTTPException(409, "Seul un agent approuvé peut être révoqué.")
    a.statut, a.decide_le, a.decide_par = "revoked", maintenant(), c.utilisateur.id
    await journal.inscrire(s, c.espace_id, "agent.revoque", {"agent": a.id, "par": c.utilisateur.id})
    await registre.envoyer(a.id, {"type": "revoked"})
    return _vue(a)


@r.post("/{agent_id}/ordres", status_code=202)
async def relayer(agent_id: str, e: EnveloppeEntrante, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Relaie une enveloppe signée. Le central lit l'ordre (il n'est pas secret) pour le classer,
    mais le transmet tel quel : c'est l'agent qui décide."""
    a = await _agent_de(s, c, agent_id)
    if a.statut != "approved":
        raise HTTPException(409, "Cet agent n'est pas approuvé.")
    try:
        octets = de64(str(e.envelope["order"]))
        o = json.loads(octets)
        approbations = e.envelope["approvals"]
        assert isinstance(approbations, list) and approbations
        assert isinstance(o, dict) and isinstance(o.get("id"), str)
    except Exception as err:
        raise HTTPException(422, "Enveloppe mal formée.") from err
    if o.get("agent") != a.empreinte:
        raise HTTPException(422, "Cet ordre est destiné à un autre agent.")
    if int(o.get("expires_at", 0)) <= maintenant():
        raise HTTPException(422, "Ordre déjà expiré.")
    if await s.get(Ordre, o["id"]):
        raise HTTPException(409, "Ordre déjà relayé (même identifiant).")
    t = maintenant()
    ordre = Ordre(
        id=o["id"],
        espace_id=c.espace_id,
        agent_id=a.id,
        octets_sha256=sha256(octets).hex(),
        enveloppe=e.envelope,
        action=str(o.get("action", ""))[:96],
        projet=str(o.get("project", ""))[:64],
        env=str(o.get("env", ""))[:32],
        expire_le=int(o["expires_at"]),
        statut="waiting",
        cree_le=t,
    )
    s.add(ordre)
    await journal.inscrire(
        s,
        c.espace_id,
        "ordre.recu",
        {
            "ordre": ordre.id,
            "agent": a.id,
            "action": ordre.action,
            "sha256": ordre.octets_sha256,
            "signataires": [str(x.get("credential_id", ""))[:16] for x in approbations],
            "par": c.utilisateur.id,
        },
    )
    return {"id": ordre.id, "statut": await transmettre(s, ordre)}


@r.get("/{agent_id}/ordres")
async def ordres(agent_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    a = await _agent_de(s, c, agent_id)
    lignes = (await s.execute(select(Ordre).where(Ordre.agent_id == a.id).order_by(Ordre.cree_le.desc()).limit(100))).scalars().all()
    return [
        {
            "id": o.id,
            "action": o.action,
            "projet": o.projet,
            "env": o.env,
            "statut": o.statut,
            "cree_le": o.cree_le,
            "transmis_le": o.transmis_le,
            "expire_le": o.expire_le,
            "recu": o.recu,
        }
        for o in lignes
    ]


# ── Agent (aucune session : prouvé par sa clé Ed25519) ──────────────────────
@r.post("/enrolement", status_code=201)
async def enroler(e: Enrolement, s: AsyncSession = Depends(session, scope="function")):
    code = normaliser_code(e.code)
    ligne = (await s.execute(select(CodeEnrolement).where(CodeEnrolement.code_sha256 == sha256(code.encode())).with_for_update())).scalar_one_or_none()
    t = maintenant()
    if ligne is None or ligne.utilise_le is not None or ligne.expire_le < t or ligne.tentatives >= reglages().code_tentatives_max:
        raise HTTPException(403, "Code d'enrôlement invalide, expiré ou déjà utilisé.")
    ligne.tentatives += 1

    async def refuser(statut: int, texte: str):
        # La tentative est comptée même en cas d'échec : au-delà de 5, le code est brûlé.
        await s.commit()
        raise HTTPException(statut, texte)

    try:
        cle = de64(e.public_key)
        preuve = de64(e.proof)
    except ValueError:
        await refuser(422, "Encodage invalide.")
    if len(cle) != 32 or empreinte_agent(cle) != e.fingerprint:
        await refuser(422, "L'empreinte ne correspond pas à la clé publique.")
    if not verifier_agent(cle, preuve, message(DOMAINE_ENROLEMENT, code.encode(), e.fingerprint.encode())):
        await refuser(403, "Preuve d'enrôlement invalide.")
    if (await s.execute(select(Agent).where(Agent.empreinte == e.fingerprint))).scalar_one_or_none():
        raise HTTPException(409, "Cette identité d'agent est déjà enrôlée.")
    if (esp := await s.get(Espace, ligne.espace_id)) is None or esp.resilie_le is not None:
        raise HTTPException(403, "Code d'enrôlement invalide, expiré ou déjà utilisé.")  # lot D : espace résilié
    # Formules (§36) : le code a pu être émis quand il restait une place. Refus sans brûler le code (la
    # transaction est annulée) : une place libérée, le même code sert encore jusqu'à son échéance.
    await formules.verifier_ajout(s, ligne.espace_id, "agents")
    a = Agent(
        id=identifiant("agt"),
        espace_id=ligne.espace_id,
        empreinte=e.fingerprint,
        cle_publique=cle,
        hote=e.hostname,
        version=e.version,
        systeme=e.os,
        statut="pending",
        cree_le=t,
        inventaire={"enrolement": v} if (v := _verifications(e.checks, t)) else {},
    )
    s.add(a)
    ligne.utilise_le, ligne.agent_id = t, a.id
    await journal.inscrire(s, ligne.espace_id, "agent.enrole", {"agent": a.id, "empreinte": a.empreinte, "hote": a.hote, "version": a.version})
    return {"agent_id": a.id, "status": "pending"}


@r.get("/enrolement/{agent_id}")
async def etat_enrolement(
    agent_id: str, x_kantama_agent_time: str = Header(), x_kantama_agent_proof: str = Header(), s: AsyncSession = Depends(session, scope="function")
):
    a = await s.get(Agent, agent_id)
    if a is None:
        raise HTTPException(404, "Agent inconnu.")
    try:
        horodatage = int(x_kantama_agent_time)
        preuve = de64(x_kantama_agent_proof)
    except ValueError as err:
        raise HTTPException(401, "Preuve invalide.") from err
    if abs(horodatage - maintenant()) > reglages().horloge_tolerance_s:
        raise HTTPException(401, "Horloge de l'agent décalée de plus de 60 s.")
    if not verifier_agent(a.cle_publique, preuve, message(DOMAINE_ETAT, a.id.encode(), str(horodatage).encode())):
        raise HTTPException(401, "Preuve invalide.")
    if a.statut != "approved":
        return {"status": a.statut}
    rep: dict = {"status": "approved", "policy": {"rp_id": reglages().rp_id, "origins": reglages().origines}}
    if a.rp_principal is None:
        # L'agent épingle cette politique à sa première réponse « approved » : on retient SON domaine principal, qui
        # restera le sien même si le principal de Kantama change (domaines.accepte).
        a.rp_principal = reglages().rp_id
    if not a.confiance_remise:
        # Liste initiale : les passkeys du PROPRIÉTAIRE de l'espace, au format confiance.json de l'agent (v1,
        # sans membre). Équipe (lot B) : les autres membres n'y entrent que par ordres signés (core.trust.add +
        # core.member.set), jamais par cette remise : un agent ancien les croirait au propriétaire.
        pks = (
            (
                await s.execute(
                    select(Passkey)
                    .join(Utilisateur, Passkey.utilisateur_id == Utilisateur.id)
                    .where(
                        Utilisateur.espace_id == a.espace_id,
                        Utilisateur.role_espace == "proprietaire",
                        Passkey.suspendue_le.is_(None),
                        Passkey.en_attente_le.is_(None),  # lot F : jamais une passkey en attente d'approbation
                        # Lot E : seulement les passkeys du RP ID principal (celui de la politique remise ici) ; celles
                        # d'un domaine personnalisé n'entrent qu'après core.rp.add, par core.trust.add {rp_id}.
                        Passkey.rp_id.is_(None),
                    )
                    .order_by(Passkey.rang)
                )
            )
            .scalars()
            .all()
        )
        rep["trust"] = {"version": 1, "keys": [{"id": p.id, "alg": p.alg, "public_key": p.cle_spki, "label": p.libelle, "added_at": p.cree_le} for p in pks]}
        a.confiance_remise = True
        await journal.inscrire(s, a.espace_id, "agent.confiance_remise", {"agent": a.id, "passkeys": [p.id[:16] for p in pks]})
    return rep


@r.get("/{agent_id}/projets")
async def projets(agent_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    a = await _agent_de(s, c, agent_id)
    lignes = (await s.execute(select(Projet).where(Projet.agent_id == a.id))).scalars().all()
    return [{"nom": p.nom, "manifeste_sha256": p.manifeste_sha256, "actions": p.actions, "maj_le": p.maj_le} for p in lignes]


_ = b64  # (réexport utilisé par les tests)
