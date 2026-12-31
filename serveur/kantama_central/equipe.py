"""Équipe (lot B, docs/protocole-central-agent.md §37 à §40, décisions D114 et suivantes).

Membres :
  - le PROPRIÉTAIRE a créé l'espace ; il a tous les droits, partout, et ne se retire pas ;
  - un MEMBRE arrive par invitation (code à usage unique), crée SON compte avec SA passkey, puis attend
    l'approbation par passkey d'un gestionnaire (code comparé des deux côtés) ;
  - un GESTIONNAIRE (propriétaire, ou membre signataire dans tous les environnements de l'espace) invite,
    approuve, change les rôles et retire.

Rôles par environnement (lecteur < préparateur < signataire ; sans ligne : lecteur). Le central les applique
à la préparation et à la signature, pour un retour immédiat ; la GARANTIE est chez l'agent, qui applique sa
propre copie, reçue par ordre signé (core.member.set) : le central ne peut pas faire compter la signature
d'un membre que l'agent n'autorise pas.

Signataires multiples : une action peut exiger N membres distincts (kantama.yaml, `signers`), revérifié par
l'agent. La confiance de l'agent (core.trust.*, core.member.*) ne se signe que par un membre qui signe
partout (le propriétaire, ou un gestionnaire) : personne ne se donne un droit qu'il n'a pas.
"""

from __future__ import annotations

import json

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules
from .crypto import de64
from .modeles import Agent, Espace, Ordre, Passkey, Projet, Role, Utilisateur

ROLES = ("lecteur", "preparateur", "signataire")
RANG = {r: i for i, r in enumerate(ROLES)}
LIBELLES = {"lecteur": "lecteur", "preparateur": "préparateur", "signataire": "signataire"}
# Confiance des agents (lot B) et état de l'espace sur eux (résiliation, lot D) : signés par un gestionnaire.
GOUVERNANCE = ("core.trust.", "core.member.", "core.space.", "core.rp.", "core.freeze.", "core.policy.", "core.drift.")  # lot E : domaines ; lot I : politique


def gouvernance(action: str) -> bool:
    return action.startswith(GOUVERNANCE)


def proprietaire(u: Utilisateur) -> bool:
    return u.role_espace == "proprietaire"


def actif(u: Utilisateur) -> bool:
    return u.etat == "actif" and u.retire_le is None


async def envs_espace(s: AsyncSession, espace_id: str) -> list[str]:
    """Environnements connus de l'espace (projets non retirés), dans l'ordre où ils apparaissent."""
    vus: list[str] = []
    for envs in (await s.execute(select(Projet.environnements).where(Projet.espace_id == espace_id, Projet.retire_le.is_(None)).order_by(Projet.nom))).scalars():
        for e in envs or []:
            if isinstance(e, str) and e not in vus:
                vus.append(e)
    return vus


async def roles_de(s: AsyncSession, espace_id: str, utilisateur_id: str) -> dict[str, str]:
    lignes = (await s.execute(select(Role).where(Role.espace_id == espace_id, Role.utilisateur_id == utilisateur_id))).scalars().all()
    return {x.env: x.role for x in lignes}


async def role_en(s: AsyncSession, u: Utilisateur, env: str) -> str:
    if proprietaire(u):
        return "signataire"
    return (await roles_de(s, u.espace_id, u.id)).get(env, "lecteur")


async def gestionnaire(s: AsyncSession, u: Utilisateur) -> bool:
    """Le propriétaire, ou un membre actif signataire dans TOUS les environnements de l'espace."""
    if proprietaire(u):
        return True
    if not actif(u):
        return False
    envs = await envs_espace(s, u.espace_id)
    roles = await roles_de(s, u.espace_id, u.id)
    return bool(envs) and all(roles.get(e) == "signataire" for e in envs)


async def exiger_gestionnaire(s: AsyncSession, u: Utilisateur) -> None:
    if not await gestionnaire(s, u):
        raise HTTPException(403, "Réservé au propriétaire de l'espace et aux membres qui signent dans tous les environnements.")


def signataires_en(decl: dict | None, env: str) -> int:
    """Membres distincts exigés par l'action dans `env` (déclaration de l'agent, `signers`) ; 1 par défaut."""
    n = ((decl or {}).get("signers") or {}).get(env, 1) if isinstance((decl or {}).get("signers"), dict) else 1
    return n if isinstance(n, int) and 1 <= n <= 5 else 1


async def refus_signature(s: AsyncSession, u: Utilisateur, env: str, action: str, envs_projet: list[str]) -> str | None:
    """Raison pour laquelle `u` ne peut pas signer cet ordre ; None s'il le peut. Même règle que l'agent."""
    if not actif(u):
        return "Ce membre n'est pas encore approuvé."
    if proprietaire(u):
        return None
    roles = await roles_de(s, u.espace_id, u.id)
    if gouvernance(action):
        if not envs_projet or not all(roles.get(e) == "signataire" for e in envs_projet):
            return "Seuls le propriétaire et les membres qui signent dans tous les environnements signent la confiance des agents."
        return None
    if roles.get(env) != "signataire":
        return f"Votre rôle en {env} est « {LIBELLES[roles.get(env, 'lecteur')]} » : vous ne pouvez pas signer dans cet environnement."
    return None


async def exiger_preparation(s: AsyncSession, u: Utilisateur, env: str, action: str) -> None:
    """Un lecteur ne prépare rien ; la confiance des agents se prépare par tout membre actif (elle se SIGNE par
    un gestionnaire, et l'agent le revérifie)."""
    if not actif(u):
        raise HTTPException(403, "Votre accès attend l'approbation d'un gestionnaire de l'espace.")
    if proprietaire(u) or gouvernance(action):
        return
    if RANG[await role_en(s, u, env)] < RANG["preparateur"]:
        raise HTTPException(403, f"Votre rôle en {env} est « lecteur » : vous pouvez voir, pas préparer d'ordre.")


async def membres_actifs(s: AsyncSession, espace_id: str) -> list[Utilisateur]:
    q = select(Utilisateur).where(Utilisateur.espace_id == espace_id, Utilisateur.etat == "actif", Utilisateur.retire_le.is_(None))
    return list((await s.execute(q.order_by(Utilisateur.cree_le))).scalars().all())


async def signataires_possibles(s: AsyncSession, espace_id: str, env: str, action: str, envs_projet: list[str]) -> list[Utilisateur]:
    return [u for u in await membres_actifs(s, espace_id) if await refus_signature(s, u, env, action, envs_projet) is None]


async def controler_signataires(s: AsyncSession, espace_id: str, decl: dict, env: str, envs_projet: list[str]) -> None:
    """À la préparation : une action qui exige N membres distincts n'est préparée que si l'espace les a. Sans le
    drapeau de la formule (Solo jamais passé à Équipe), le refus dit de passer à Équipe (402) ; un espace revenu à
    Solo qui garde ses membres continue, lui, à préparer et signer comme avant (rien d'existant n'est bloqué)."""
    n = signataires_en(decl, env)
    if n <= 1:
        return
    possibles = await signataires_possibles(s, espace_id, env, decl.get("id", ""), envs_projet)
    if len(possibles) >= n:
        return
    d = formules.droits(await s.get(Espace, espace_id))
    if not d.signataires_multiples:
        raise HTTPException(
            402,
            {
                "code": "limite_formule",
                "ressource": "signataires",
                "formule": d.nom,
                "limite": 1,
                "usage": len(possibles),
                "message": f"Cette action demande {n} membres distincts en {env} ; la formule {d.libelle} n'a qu'un membre. "
                "Essayez Équipe 14 jours pour inviter d'autres signataires.",
            },
        )
    raise HTTPException(
        422,
        f"Cette action demande {n} membres distincts signataires en {env} ; l'espace en compte {len(possibles)}. Invitez un membre ou changez un rôle (page Membres).",
    )


def membres_de_l_ordre(o: Ordre) -> list[str]:
    """Membres distincts qui ont déjà signé (identifiant du membre gardé avec chaque approbation)."""
    vus: list[str] = []
    for a in o.approbations or []:
        m = a.get("membre")
        if m and m not in vus:
            vus.append(m)
    return vus


# ── Synchronisation avec les agents ─────────────────────────────────────────
def gere_les_membres(p: Projet) -> bool:
    """L'agent de ce projet connaît-il les membres ? (sa déclaration de core.member.set). Un agent plus ancien
    ne reçoit JAMAIS la passkey d'un membre : il la croirait au propriétaire et la laisserait signer partout."""
    return any(isinstance(a, dict) and a.get("id") == "core.member.set" for a in (p.actions or []))


def _cid(o: Ordre) -> dict:
    try:
        return json.loads(de64(o.octets or (o.enveloppe or {}).get("order", ""))).get("params", {}) or {}
    except (ValueError, AttributeError):
        return {}


async def _brouillons(s: AsyncSession, agent_id: str) -> list[dict]:
    """Ordres de confiance déjà préparés pour cet agent, encore signables : ne pas les préparer deux fois."""
    from .crypto import maintenant

    q = select(Ordre).where(Ordre.agent_id == agent_id, Ordre.statut.in_(("draft", "waiting", "sent")), Ordre.action.like("core.%"), Ordre.expire_le > maintenant())
    return [{"action": o.action, "params": _cid(o)} for o in (await s.execute(q)).scalars().all()]


async def synchroniser(s: AsyncSession, c, membre: Utilisateur, retrait: bool = False) -> tuple[list, list]:
    """Prépare, pour chaque agent approuvé, les ordres signés qui rendent SA liste de confiance conforme aux
    droits du membre : core.trust.add (ses passkeys, rattachées à lui) et core.member.set (environnements où il
    signe), ou core.member.remove (retrait). Le central ne change rien lui-même : il prépare, un gestionnaire
    relit et signe (deux appareils pour un ajout), l'agent revérifie et exécute."""
    from .routes_ordres import Preparation, preparer_ordre

    ordres, sans = [], []
    # Lot F : seulement les passkeys approuvées (jamais une passkey créée depuis une session SSO et pas encore approuvée).
    q = select(Passkey).where(Passkey.utilisateur_id == membre.id, Passkey.suspendue_le.is_(None), Passkey.en_attente_le.is_(None)).order_by(Passkey.rang)
    pks = [] if retrait else (await s.execute(q)).scalars().all()
    roles = {} if retrait else await roles_de(s, membre.espace_id, membre.id)
    projets = (await s.execute(select(Projet).where(Projet.espace_id == membre.espace_id, Projet.retire_le.is_(None)).order_by(Projet.nom))).scalars().all()
    vus: set[str] = set()
    for p in projets:
        a = await s.get(Agent, p.agent_id) if p.agent_id else None
        if a is None or a.statut != "approved" or a.id in vus:
            continue
        vus.add(a.id)
        confiance = (a.inventaire or {}).get("trust") or {}
        connues = {k.get("id"): k.get("member") for k in confiance.get("keys") or []}
        sur_agent = next((x for x in confiance.get("members") or [] if x.get("id") == membre.id), None)
        signe = [e for e in (p.environnements or []) if roles.get(e) == "signataire"]
        lieu = {"projet": p.nom, "agent": a.id, "hote": a.hote}
        if not gere_les_membres(p):
            if signe or retrait:
                sans.append({**lieu, "raison": "Agent à mettre à jour : il ne connaît pas encore les membres. Ce membre n'y signe pas (il n'y est pas)."})
            continue
        deja = await _brouillons(s, a.id)
        a_preparer: list[tuple[str, dict]] = []
        if retrait:
            if sur_agent is not None or membre.id in connues.values():
                a_preparer.append(("core.member.remove", {"member": membre.id}))
        elif signe or sur_agent is not None or membre.id in connues.values():
            for pk in pks:
                if pk.id[:16] not in connues:
                    a_preparer.append(
                        (
                            "core.trust.add",
                            {
                                "credential_id": pk.id,
                                "alg": "RS256" if pk.alg == -257 else "ES256",
                                "public_key": pk.cle_spki,
                                "label": pk.libelle[:64],
                                "member": membre.id,
                            },
                        )
                    )
            if sur_agent is None or sorted(sur_agent.get("sign") or []) != sorted(signe) or sur_agent.get("name") != membre.nom[:64]:
                params = {"member": membre.id, "name": membre.nom[:64]}
                if signe:
                    params["sign"] = ",".join(signe)
                a_preparer.append(("core.member.set", params))
        for action, params in a_preparer:
            cle = params.get("credential_id") or params.get("member")
            if any(d["action"] == action and (d["params"].get("credential_id") or d["params"].get("member")) == cle and d["params"] == params for d in deja):
                continue
            try:
                o, _ = await preparer_ordre(s, c, Preparation(projet=p.nom, env=(p.environnements or [""])[0], action=action, params=params))
                ordres.append({"id": o.id, "action": action, **lieu})
            except HTTPException as e:
                sans.append({**lieu, "raison": e.detail if isinstance(e.detail, str) else str(e.detail)})
    return ordres, sans


async def etat_sur_agents(s: AsyncSession, membre: Utilisateur) -> list[dict]:
    """Ce que chaque agent approuvé sait de ce membre (annoncé dans son inventaire) : à jour ou non."""
    sortie = []
    roles = await roles_de(s, membre.espace_id, membre.id)
    q = select(Passkey.id).where(Passkey.utilisateur_id == membre.id, Passkey.en_attente_le.is_(None))
    pks = {pid[:16] for pid in (await s.execute(q)).scalars().all()}
    projets = (await s.execute(select(Projet).where(Projet.espace_id == membre.espace_id, Projet.retire_le.is_(None)).order_by(Projet.nom))).scalars().all()
    vus: set[str] = set()
    for p in projets:
        a = await s.get(Agent, p.agent_id) if p.agent_id else None
        if a is None or a.statut != "approved" or a.id in vus:
            continue
        vus.add(a.id)
        confiance = (a.inventaire or {}).get("trust")
        if proprietaire(membre):
            continue
        signe = sorted(e for e in (p.environnements or []) if roles.get(e) == "signataire")
        if not gere_les_membres(p) or confiance is None:
            sortie.append({"agent": a.id, "hote": a.hote, "projet": p.nom, "gere": False, "a_jour": not signe, "signe": [], "passkeys": 0})
            continue
        sur = next((x for x in confiance.get("members") or [] if x.get("id") == membre.id), None)
        cles = {k.get("id") for k in confiance.get("keys") or [] if k.get("member") == membre.id}
        a_jour = (not signe and not cles) or (sur is not None and sorted(sur.get("sign") or []) == signe and pks <= cles)
        sortie.append(
            {"agent": a.id, "hote": a.hote, "projet": p.nom, "gere": True, "a_jour": a_jour, "signe": sorted(sur.get("sign") or []) if sur else [], "passkeys": len(cles)}
        )
    return sortie
