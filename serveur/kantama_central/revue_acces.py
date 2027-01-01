"""Revue des accès, recertification (lot L, docs/protocole-central-agent.md §50, décisions D259 et suivantes) — Équipe.

Une campagne périodique (trimestrielle par défaut, réglable) : pour chaque membre, ses rôles par environnement, ses
passkeys, ses jetons d'assistant (MCP), et le jeton SCIM de l'espace ; ce que chaque agent sait de lui (lot B) et son
état SCIM (lot H). Un gestionnaire CONFIRME ou RETIRE, ligne par ligne (jamais ses propres accès s'il y a un autre
gestionnaire). Ce qui est retiré :
  - un rôle : le rôle passe à « lecteur » au central, et les ordres signés `core.member.set` sont préparés ;
  - une passkey : suspendue au central (elle ne signe plus rien ici), et `core.trust.remove` est préparé pour chaque agent
    qui la connaît ;
  - un jeton d'assistant ou le jeton SCIM : révoqué (il ne sert qu'au central) ;
  - un départ (membre suspendu ou retiré qu'un agent connaît encore) : `core.member.remove` préparé.
Le central ne retire JAMAIS rien seul de la confiance d'un agent : un retrait chez l'agent reste un ordre signé. Un élément
non revu à l'échéance est SIGNALÉ (alerte « revue », jamais un retrait automatique). Signalements : passkey ou jeton
inutilisé depuis N jours (90 par défaut), membre sans connexion depuis N jours (60), départ à signer.

La campagne se clôt par un rapport de revue `kantama/revue-acces/v1` confirmé par la passkey du gestionnaire (assertion
WebAuthn sur SHA-256("kantama/revue-acces/v1" ‖ 0x00 ‖ octets)), son SHA-256 inscrit au journal chaîné ; il est versé au
rapport de conformité (lot K), où le vérificateur publié le relit hors ligne.
"""

from __future__ import annotations

import json
import secrets

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, formules, journal, passkeys, surveillance, webhooks
from .auth import Courant, courant
from .crypto import b64, de64, identifiant, maintenant, sha256
from .db import fabrique, session
from .modeles import Agent, Defi, ElementRevue, Espace, JetonMcp, JetonScim, Passkey, Projet, RevueAcces, Utilisateur

r = APIRouter(prefix="/v1", tags=["revue des accès"])

FORMAT = "kantama/revue-acces/v1"
DOMAINE = b"kantama/revue-acces/v1"
DEFAUTS = {"periodicite_j": 90, "duree_j": 14, "inutilise_j": 90, "sans_connexion_j": 60}
BORNES = {"periodicite_j": (30, 365), "duree_j": (3, 60), "inutilise_j": (14, 365), "sans_connexion_j": (14, 365)}
GENRES = ("role", "passkey", "jeton_mcp", "jeton_scim", "depart")
LIBELLES_SIGNALEMENTS = {
    "inutilisee": "inutilisée depuis {j} jours",
    "sans_connexion": "aucune connexion depuis {j} jours",
    "depart_a_signer": "parti, encore connu d'un agent : départ à signer",
    "suspendu": "suspendu par le fournisseur d'identité (SCIM)",
}


def reglages_de(e: Espace) -> dict:
    return {**DEFAUTS, **{k: v for k, v in (e.revue_acces or {}).items() if k in DEFAUTS and isinstance(v, int)}}


def defi_revue(octets: bytes) -> bytes:
    return sha256(DOMAINE + b"\x00" + octets)


def refus_formule(e: Espace) -> HTTPException:
    d = formules.droits(e)
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "revue_acces",
            "formule": d.nom,
            "message": f"La revue des accès vient avec Équipe (formule actuelle : {d.libelle}). Les campagnes déjà closes restent lisibles.",
        },
    )


# ── Inventaire des accès ──────────────────────────────────────────────────────
async def _derniere_connexion(s: AsyncSession, u: Utilisateur) -> int | None:
    dates = [p.utilise_le for p in (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id))).scalars().all() if p.utilise_le]
    return max(dates) if dates else None


def _agents_qui_connaissent_passkey(agents: list[tuple[Agent, Projet]], passkey_id: str) -> list[tuple[Agent, Projet]]:
    court = passkey_id[:16]
    return [(a, p) for a, p in agents if any(str(k.get("id", ""))[:16] == court for k in ((a.inventaire or {}).get("trust") or {}).get("keys") or [])]


async def _agents(s: AsyncSession, espace_id: str) -> list[tuple[Agent, Projet]]:
    vus, sortie = set(), []
    q = select(Agent, Projet).join(Projet, Projet.agent_id == Agent.id).where(Projet.espace_id == espace_id, Projet.retire_le.is_(None), Agent.statut == "approved")
    for a, p in (await s.execute(q.order_by(Projet.nom))).all():
        if a.id not in vus:
            vus.add(a.id)
            sortie.append((a, p))
    return sortie


async def inventaire(s: AsyncSession, e: Espace, t: int) -> list[dict]:
    """Les accès à revoir maintenant, avec leurs signalements (même calcul pour une campagne et pour l'écran)."""
    from .scim import agents_qui_connaissent

    rg = reglages_de(e)
    seuil_pk, seuil_cnx = t - rg["inutilise_j"] * 86400, t - rg["sans_connexion_j"] * 86400
    envs = await equipe.envs_espace(s, e.id)
    agents = await _agents(s, e.id)
    sortie: list[dict] = []
    utilisateurs = (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == e.id).order_by(Utilisateur.cree_le))).scalars().all()
    for u in utilisateurs:
        connus = await agents_qui_connaissent(s, e.id, u.id)
        if u.retire_le is not None or u.suspendu_le is not None:
            if connus and not equipe.proprietaire(u):
                sortie.append(
                    {
                        "membre_id": u.id,
                        "membre_nom": u.nom,
                        "genre": "depart",
                        "cible": u.id,
                        "libelle": f"{u.nom} : encore connu de {len(connus)} agent(s)",
                        "detail": {"agents": [a.hote for a in connus], "suspendu": u.suspendu_le is not None, "retire": u.retire_le is not None},
                        "signalements": ["depart_a_signer"] + (["suspendu"] if u.suspendu_le else []),
                    }
                )
            continue
        if u.etat != "actif":
            continue
        derniere = await _derniere_connexion(s, u)
        sig_membre = ["sans_connexion"] if (derniere or u.cree_le) < seuil_cnx else []
        if not equipe.proprietaire(u):
            roles = await equipe.roles_de(s, e.id, u.id)
            sur_agents = await equipe.etat_sur_agents(s, u)
            for env in envs:
                role = roles.get(env, "lecteur")
                if role == "lecteur":
                    continue
                sortie.append(
                    {
                        "membre_id": u.id,
                        "membre_nom": u.nom,
                        "genre": "role",
                        "cible": env,
                        "libelle": f"{equipe.LIBELLES[role]} en {env}",
                        "detail": {"role": role, "env": env, "agents": [x for x in sur_agents if env in x.get("signe", [])], "scim": u.scim_le is not None},
                        "signalements": list(sig_membre),
                    }
                )
        for p in (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id).order_by(Passkey.rang))).scalars().all():
            sig = list(sig_membre)
            if (p.utilise_le or p.cree_le) < seuil_pk:
                sig.append("inutilisee")
            sortie.append(
                {
                    "membre_id": u.id,
                    "membre_nom": u.nom,
                    "genre": "passkey",
                    "cible": p.id,
                    "libelle": p.libelle,
                    "detail": {
                        "cree_le": p.cree_le,
                        "utilise_le": p.utilise_le,
                        "suspendue": p.suspendue_le is not None,
                        "en_attente": p.en_attente_le is not None,
                        "agents": [a.hote for a, _p in _agents_qui_connaissent_passkey(agents, p.id)],
                    },
                    "signalements": sig,
                }
            )
        jetons = (
            await s.execute(select(JetonMcp).where(JetonMcp.utilisateur_id == u.id, JetonMcp.revoque_le.is_(None), JetonMcp.expire_le > t).order_by(JetonMcp.cree_le))
        ).scalars()
        for j in jetons:
            sortie.append(
                {
                    "membre_id": u.id,
                    "membre_nom": u.nom,
                    "genre": "jeton_mcp",
                    "cible": j.id,
                    "libelle": f"Jeton d'assistant « {j.nom} » ({j.portee})",
                    "detail": {"cree_le": j.cree_le, "utilise_le": j.utilise_le, "expire_le": j.expire_le, "portee": j.portee, "appels": j.appels},
                    "signalements": ["inutilisee"] if (j.utilise_le or j.cree_le) < seuil_pk else [],
                }
            )
    js = await s.get(JetonScim, e.id)
    if js is not None:
        createur = await s.get(Utilisateur, js.cree_par)
        sortie.append(
            {
                "membre_id": js.cree_par,
                "membre_nom": createur.nom if createur else "—",
                "genre": "jeton_scim",
                "cible": "scim",
                "libelle": f"Jeton SCIM de l'espace ({js.debut}…)",
                "detail": {"cree_le": js.cree_le, "utilise_le": js.utilise_le},
                "signalements": ["inutilisee"] if (js.utilise_le or js.cree_le) < seuil_pk else [],
            }
        )
    return sortie


# ── Vues ──────────────────────────────────────────────────────────────────────
def vue_element(x: ElementRevue) -> dict:
    return {
        "id": x.id,
        "membre": x.membre_id,
        "nom": x.membre_nom,
        "genre": x.genre,
        "cible": x.cible[:16] if x.genre == "passkey" else x.cible,
        "libelle": x.libelle,
        "detail": x.detail,
        "signalements": x.signalements,
        "decision": x.decision,
        "decide_par": x.decide_par_nom,
        "decide_le": x.decide_le,
        "non_revu_le": x.non_revu_le,
        "suite": x.suite,
    }


def resume_de(elements: list[ElementRevue] | list[dict]) -> dict:
    def g(x, k):
        return x[k] if isinstance(x, dict) else getattr(x, k)

    return {
        "elements": len(elements),
        "confirmes": sum(1 for x in elements if g(x, "decision") == "confirme"),
        "retires": sum(1 for x in elements if g(x, "decision") == "retire"),
        "a_revoir": sum(1 for x in elements if g(x, "decision") is None),
        "non_revus_a_echeance": sum(1 for x in elements if g(x, "non_revu_le")),
        "signales": sum(1 for x in elements if g(x, "signalements")),
    }


def vue_campagne(c: RevueAcces, elements: list[ElementRevue] | None = None, t: int | None = None) -> dict:
    t = maintenant() if t is None else t
    v = {
        "id": c.id,
        "ouverte_le": c.ouverte_le,
        "echeance": c.echeance,
        "ouverte_par": c.ouverte_par_nom,
        "statut": c.statut,
        "en_retard": c.statut == "en_cours" and (c.echeance <= t or c.en_retard_le is not None),
        "en_retard_le": c.en_retard_le,
        "close_le": c.close_le,
        "close_par": c.close_par_nom,
        "rapport_sha256": c.rapport_sha256,
        "resume": resume_de(elements) if elements is not None else c.resume,
    }
    if elements is not None:
        v["elements"] = [vue_element(x) for x in elements]
    return v


async def _elements(s: AsyncSession, revue_id: str) -> list[ElementRevue]:
    return list(
        (await s.execute(select(ElementRevue).where(ElementRevue.revue_id == revue_id).order_by(ElementRevue.membre_nom, ElementRevue.genre, ElementRevue.libelle)))
        .scalars()
        .all()
    )


async def en_cours(s: AsyncSession, espace_id: str) -> RevueAcces | None:
    return (await s.execute(select(RevueAcces).where(RevueAcces.espace_id == espace_id, RevueAcces.statut == "en_cours"))).scalar_one_or_none()


async def ouvrir(s: AsyncSession, e: Espace, par: Utilisateur | None, t: int) -> RevueAcces:
    rg = reglages_de(e)
    c = RevueAcces(
        id=identifiant("rva"),
        espace_id=e.id,
        ouverte_le=t,
        echeance=t + rg["duree_j"] * 86400,
        ouverte_par=par.id if par else None,
        ouverte_par_nom=par.nom if par else "planning de l'espace",
        statut="en_cours",
        resume={},
    )
    s.add(c)
    await s.flush()
    elements = []
    for x in await inventaire(s, e, t):
        el = ElementRevue(id=identifiant("rve"), revue_id=c.id, espace_id=e.id, **x)
        s.add(el)
        elements.append(el)
    c.resume = resume_de(elements)
    await journal.inscrire(
        s, e.id, "revue_acces.ouverte", {"revue": c.id, "echeance": c.echeance, "elements": len(elements), "par": par.id if par else None, "nom": c.ouverte_par_nom}
    )
    return c


async def _vue(s: AsyncSession, c: Courant) -> dict:
    e = await s.get(Espace, c.espace_id)
    t = maintenant()
    camp = await en_cours(s, e.id)
    historique = (
        (await s.execute(select(RevueAcces).where(RevueAcces.espace_id == e.id, RevueAcces.statut == "close").order_by(RevueAcces.close_le.desc()).limit(40)))
        .scalars()
        .all()
    )
    derniere = (await s.execute(select(RevueAcces.ouverte_le).where(RevueAcces.espace_id == e.id).order_by(RevueAcces.ouverte_le.desc()).limit(1))).scalar_one_or_none()
    rg = reglages_de(e)
    signalements = [
        {"genre": x["genre"], "membre": x["membre_id"], "nom": x["membre_nom"], "libelle": x["libelle"], "signalements": x["signalements"], "detail": x["detail"]}
        for x in await inventaire(s, e, t)
        if x["signalements"]
    ]
    return {
        "droit": formules.droits(e).revue_acces,
        "formule": formules.droits(e).libelle,
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
        "moi": c.utilisateur.id,
        "reglages": rg,
        "bornes": BORNES,
        "en_cours": vue_campagne(camp, await _elements(s, camp.id), t) if camp else None,
        "historique": [vue_campagne(x, t=t) for x in historique],
        "prochaine": None if camp else (derniere or e.cree_le) + rg["periodicite_j"] * 86400,
        "signalements": signalements,
        "libelles_signalements": {k: v.format(j=rg["inutilise_j"] if k == "inutilisee" else rg["sans_connexion_j"]) for k, v in LIBELLES_SIGNALEMENTS.items()},
        "maintenant": t,
    }


@r.get("/revue-acces")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await _vue(s, c)


class Reglages(BaseModel):
    periodicite_j: int | None = None
    duree_j: int | None = None
    inutilise_j: int | None = None
    sans_connexion_j: int | None = None


@r.put("/revue-acces/reglages")
async def regler(d: Reglages, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id)
    if not formules.droits(e).revue_acces:
        raise refus_formule(e)
    rg = reglages_de(e)
    for k, v in d.model_dump(exclude_none=True).items():
        lo, hi = BORNES[k]
        if not lo <= v <= hi:
            raise HTTPException(422, {"champ": k, "message": f"{k} : de {lo} à {hi} jours."})
        rg[k] = v
    e.revue_acces = rg
    await journal.inscrire(s, e.id, "revue_acces.reglages", {**rg, "par": c.utilisateur.id})
    return await _vue(s, c)


@r.post("/revue-acces/campagnes", status_code=201)
async def lancer(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Ouvre une campagne maintenant (gestionnaire), sans attendre le planning de l'espace."""
    from . import cycle

    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    if not formules.droits(e).revue_acces:
        raise refus_formule(e)
    if await en_cours(s, e.id) is not None:
        raise HTTPException(409, "Une campagne de revue est déjà en cours : terminez-la d'abord.")
    await ouvrir(s, e, c.utilisateur, maintenant())
    await s.flush()
    return await _vue(s, c)


class Decision(BaseModel):
    decision: str = Field(pattern="^(confirme|retire)$")


async def _preparer_retrait_passkey(s: AsyncSession, c: Courant, pk_id: str) -> tuple[list, list]:
    """core.trust.remove pour chaque agent qui annonce cette passkey : préparé, jamais transmis sans signature."""
    from .routes_ordres import Preparation, preparer_ordre

    ordres, sans = [], []
    for a, p in _agents_qui_connaissent_passkey(await _agents(s, c.espace_id), pk_id):
        try:
            o, _ = await preparer_ordre(s, c, Preparation(projet=p.nom, env=(p.environnements or [""])[0], action="core.trust.remove", params={"credential_id": pk_id}))
            ordres.append({"id": o.id, "projet": p.nom, "agent": a.id, "hote": a.hote})
        except HTTPException as err:
            sans.append({"projet": p.nom, "agent": a.id, "hote": a.hote, "raison": err.detail if isinstance(err.detail, str) else str(err.detail)})
    return ordres, sans


async def _retirer(s: AsyncSession, c: Courant, x: ElementRevue) -> dict:
    """Ce que « retirer » fait vraiment : au central tout de suite (ce qui ne sert qu'ici), chez les agents par des ordres
    signés préparés (jamais transmis sans signature)."""
    from .routes_equipe import _poser_roles

    t = maintenant()
    if x.genre == "role":
        u = await s.get(Utilisateur, x.membre_id)
        if u is None or u.retire_le is not None:
            return {"note": "membre déjà retiré"}
        changes = await _poser_roles(s, u, {x.cible: "lecteur"}, c.utilisateur.id)
        if changes:
            await journal.inscrire(s, c.espace_id, "membre.roles", {"membre": u.id, "nom": u.nom, "changes": changes, "par": c.utilisateur.id, "via": "revue_acces"})
        ordres, sans = await equipe.synchroniser(s, c, u) if u.etat == "actif" else ([], [])
        return {"role": "lecteur", "ordres": ordres, "sans_ordre": sans}
    if x.genre == "passkey":
        pk = await s.get(Passkey, x.cible)
        if pk is None:
            return {"note": "passkey déjà retirée"}
        from .routes_ordres import suspendre_passkey

        if pk.suspendue_le is None:
            await journal.inscrire(s, c.espace_id, "passkey.suspendue", {"passkey": pk.id[:16], "libelle": pk.libelle, "par": c.utilisateur.id, "via": "revue_acces"})
        # Révision du 2026-11-17 : sessions fermées et signatures retirées, comme un signalement (D97).
        await suspendre_passkey(s, pk, t)
        ordres, sans = await _preparer_retrait_passkey(s, c, pk.id)
        return {"suspendue": True, "ordres": ordres, "sans_ordre": sans}
    if x.genre == "jeton_mcp":
        j = await s.get(JetonMcp, x.cible)
        if j is not None and j.revoque_le is None:
            j.revoque_le, j.revoque_par = t, c.utilisateur.id
            await journal.inscrire(s, c.espace_id, "assistant.jeton_revoque", {"jeton": j.id, "nom": j.nom, "par": c.utilisateur.id, "via": "revue_acces"})
        return {"revoque": True}
    if x.genre == "jeton_scim":
        j = await s.get(JetonScim, c.espace_id)
        if j is not None:
            await s.delete(j)
            await journal.inscrire(s, c.espace_id, "scim.jeton_revoque", {"par": c.utilisateur.id, "via": "revue_acces"})
        return {"revoque": True}
    # depart : core.member.remove préparé pour chaque agent qui connaît encore le membre.
    u = await s.get(Utilisateur, x.membre_id)
    ordres, sans = await equipe.synchroniser(s, c, u, retrait=True) if u else ([], [])
    return {"ordres": ordres, "sans_ordre": sans}


@r.post("/revue-acces/elements/{element_id}")
async def decider(element_id: str, d: Decision, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Confirmer ou retirer un accès (gestionnaire). Une décision est définitive pour cette campagne."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    x = (await s.execute(select(ElementRevue).where(ElementRevue.id == element_id).with_for_update())).scalar_one_or_none()
    if x is None or x.espace_id != c.espace_id:
        raise HTTPException(404, "Élément inconnu.")
    camp = await s.get(RevueAcces, x.revue_id)
    if camp is None or camp.statut != "en_cours":
        raise HTTPException(409, "Cette campagne est close.")
    if x.decision is not None:
        raise HTTPException(409, f"Déjà décidé ({x.decision}) par {x.decide_par_nom}.")
    if x.membre_id == c.utilisateur.id:
        autres = [u for u in await equipe.membres_actifs(s, c.espace_id) if u.id != c.utilisateur.id and await equipe.gestionnaire(s, u)]
        if autres:
            raise HTTPException(409, {"code": "ses_propres_acces", "message": f"Vos propres accès sont revus par un autre gestionnaire ({autres[0].nom}…)."})
    if d.decision == "retire" and x.genre == "role" and x.membre_id and (u := await s.get(Utilisateur, x.membre_id)) is not None and equipe.proprietaire(u):
        raise HTTPException(409, "Le propriétaire a tous les droits, partout.")
    t = maintenant()
    x.decision, x.decide_par, x.decide_par_nom, x.decide_le = d.decision, c.utilisateur.id, c.utilisateur.nom, t
    if d.decision == "retire":
        x.suite = await _retirer(s, c, x)
    await journal.inscrire(
        s,
        c.espace_id,
        "revue_acces.decision",
        {
            "revue": x.revue_id,
            "element": x.id,
            "genre": x.genre,
            "membre": x.membre_id,
            "libelle": x.libelle,
            "decision": d.decision,
            "par": c.utilisateur.id,
            "ordres": [o["id"] for o in (x.suite or {}).get("ordres") or []],
        },
    )
    camp.resume = resume_de(await _elements(s, camp.id))
    await s.flush()
    return {"element": vue_element(x), "campagne": vue_campagne(camp, t=t)}


# ── Clôture : rapport de revue confirmé par passkey ───────────────────────────
def octets_rapport(e: Espace, camp: RevueAcces, elements: list[ElementRevue], par: Utilisateur, t: int) -> bytes:
    rapport = {
        "format": FORMAT,
        "id": camp.id,
        "espace": {"slug": e.slug, "nom": e.nom},
        "ouverte_le": camp.ouverte_le,
        "echeance": camp.echeance,
        "ouverte_par": camp.ouverte_par_nom,
        "close_le": t,
        "close_par": {"id": par.id, "nom": par.nom},
        "reglages": reglages_de(e),
        "elements": [
            {
                "id": x.id,
                "membre": x.membre_id,
                "nom": x.membre_nom,
                "genre": x.genre,
                "cible": x.cible[:16] if x.genre == "passkey" else x.cible,
                "libelle": x.libelle,
                "signalements": x.signalements,
                "decision": x.decision,
                "decide_par": x.decide_par_nom,
                "decide_le": x.decide_le,
                "non_revu_le": x.non_revu_le,
                "ordres": [o["id"] for o in (x.suite or {}).get("ordres") or []],
            }
            for x in elements
        ],
    }
    rapport["resume"] = resume_de(rapport["elements"])
    return json.dumps(rapport, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()


@r.post("/revue-acces/campagnes/{revue_id}/cloture/options")
async def options_cloture(revue_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Le rapport de revue (octets exacts) et le défi que la passkey du gestionnaire signera : la console relit le rapport
    et recalcule le défi avant de le signer."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    camp = await s.get(RevueAcces, revue_id)
    if camp is None or camp.espace_id != c.espace_id:
        raise HTTPException(404, "Campagne inconnue.")
    if camp.statut != "en_cours":
        raise HTTPException(409, "Cette campagne est déjà close.")
    elements = await _elements(s, camp.id)
    reste = [x for x in elements if x.decision is None]
    if reste:
        raise HTTPException(409, {"code": "a_revoir", "message": f"{len(reste)} élément(s) à revoir avant de clore.", "a_revoir": len(reste)})
    e = await s.get(Espace, c.espace_id)
    octets = octets_rapport(e, camp, elements, c.utilisateur, maintenant())
    d = Defi(
        id=secrets.token_hex(16),
        but="revue_acces",
        defi=defi_revue(octets),
        donnees={"revue": camp.id, "utilisateur": c.utilisateur.id, "octets": b64(octets)},
        expire_le=maintenant() + 300,
    )
    s.add(d)
    await s.flush()
    return {**passkeys.options_connexion(d), "rapport": b64(octets)}


class Cloture(BaseModel):
    defi_id: str = Field(max_length=64)
    credential: dict


@r.post("/revue-acces/campagnes/{revue_id}/cloture")
async def clore(revue_id: str, d: Cloture, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    camp = (await s.execute(select(RevueAcces).where(RevueAcces.id == revue_id).with_for_update())).scalar_one_or_none()
    if camp is None or camp.espace_id != c.espace_id:
        raise HTTPException(404, "Campagne inconnue.")
    if camp.statut != "en_cours":
        raise HTTPException(409, "Cette campagne est déjà close.")
    df = await passkeys.consommer_defi(s, d.defi_id, "revue_acces")
    if df.donnees.get("revue") != camp.id or df.donnees.get("utilisateur") != c.utilisateur.id:
        raise HTTPException(403, "Ce défi ne clôt pas cette campagne.")
    camp = (await s.execute(select(RevueAcces).where(RevueAcces.id == revue_id).with_for_update())).scalar_one()
    pk = await s.get(Passkey, str(d.credential.get("id", "")))
    if pk is None or pk.utilisateur_id != c.utilisateur.id:
        raise HTTPException(403, "Le rapport se confirme avec une de vos passkeys.")
    if pk.suspendue_le or pk.en_attente_le:
        raise HTTPException(403, "Cette passkey ne confirme rien (suspendue ou en attente).")
    pk.compteur = passkeys.verifier_connexion(df, d.credential, pk.cle_cose, pk.compteur)
    pk.utilise_le = maintenant()
    octets = de64(df.donnees["octets"])
    rapport = json.loads(octets)
    elements = await _elements(s, camp.id)
    if any(x.decision is None for x in elements) or len(elements) != len(rapport["elements"]):
        raise HTTPException(409, "La campagne a changé depuis la relecture : relisez le rapport.")
    rep = d.credential["response"]
    camp.statut, camp.close_le, camp.close_par, camp.close_par_nom = "close", rapport["close_le"], c.utilisateur.id, c.utilisateur.nom
    camp.rapport, camp.rapport_sha256 = b64(octets), sha256(octets).hex()
    camp.confirmation = {
        "credential_id": pk.id,
        "authenticator_data": rep["authenticatorData"],
        "client_data_json": rep["clientDataJSON"],
        "signature": rep["signature"],
        "libelle": pk.libelle,
    }
    camp.resume = rapport["resume"]
    await journal.inscrire(
        s,
        c.espace_id,
        "revue_acces.close",
        {"revue": camp.id, "sha256": camp.rapport_sha256, "par": c.utilisateur.id, "nom": c.utilisateur.nom, "passkey": pk.libelle, **camp.resume},
    )
    effets: surveillance.Effets = []
    await surveillance.resoudre(s, effets, c.espace_id, f"revue:{camp.id}", "close")
    await s.flush()
    webhooks.notifier(effets)
    return await _vue(s, c)


@r.get("/revue-acces/campagnes/{revue_id}")
async def campagne(revue_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    camp = await s.get(RevueAcces, revue_id)
    if camp is None or camp.espace_id != c.espace_id:
        raise HTTPException(404, "Campagne inconnue.")
    return {**vue_campagne(camp, await _elements(s, camp.id)), "rapport": camp.rapport, "confirmation": camp.confirmation}


# ── Boucle du central : planning et échéances ─────────────────────────────────
async def echeances(t: int | None = None, espaces: list[str] | None = None) -> list[dict]:
    """Ouvre la campagne d'un espace quand sa périodicité est atteinte ; à l'échéance d'une campagne en cours, SIGNALE
    chaque élément non revu (alerte « revue ») — sans jamais rien retirer. Horloge injectable (essais)."""
    t = maintenant() if t is None else t
    faits: list[dict] = []
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        for e in (await s.execute(select(Espace).where(Espace.resilie_le.is_(None), Espace.formule.in_(("equipe", "entreprise"))))).scalars().all():
            if not formules.droits(e).revue_acces or (espaces and e.slug not in espaces):
                continue
            camp = await en_cours(s, e.id)
            if camp is None:
                derniere = (
                    await s.execute(select(RevueAcces.ouverte_le).where(RevueAcces.espace_id == e.id).order_by(RevueAcces.ouverte_le.desc()).limit(1))
                ).scalar_one_or_none()
                if (derniere or e.cree_le) + reglages_de(e)["periodicite_j"] * 86400 <= t:
                    camp = await ouvrir(s, e, None, t)
                    faits.append({"espace": e.slug, "ouverte": camp.id})
                continue
            if camp.echeance <= t and camp.en_retard_le is None:
                elements = await _elements(s, camp.id)
                reste = [x for x in elements if x.decision is None]
                camp.en_retard_le = t
                for x in reste:
                    x.non_revu_le = camp.echeance
                camp.resume = resume_de(elements)
                if reste:
                    await surveillance.ouvrir(
                        s,
                        effets,
                        e.id,
                        f"revue:{camp.id}",
                        "revue",
                        None,
                        f"Revue des accès en retard · {len(reste)} élément(s) non revu(s)",
                        "L'échéance de la campagne est passée. Rien n'a été retiré : chaque accès non revu reste en place jusqu'à la décision d'un gestionnaire.",
                        "alerte",
                        {"revue": camp.id, "non_revus": len(reste)},
                    )
                await journal.inscrire(s, e.id, "revue_acces.echeance", {"revue": camp.id, "non_revus": len(reste)})
                faits.append({"espace": e.slug, "en_retard": camp.id, "non_revus": len(reste)})
        await s.commit()
    if effets:
        webhooks.notifier(effets)
    return faits


# ── Rapport de conformité (lot K) ─────────────────────────────────────────────
async def pour_conformite(s: AsyncSession, espace_id: str, debut: int, fin: int) -> list[dict]:
    """Campagnes ouvertes ou closes dans la période : rapport de revue (octets exacts) et confirmation par passkey."""
    lignes = (
        (
            await s.execute(
                select(RevueAcces)
                .where(RevueAcces.espace_id == espace_id, RevueAcces.ouverte_le <= fin)
                .where((RevueAcces.close_le.is_(None)) | (RevueAcces.close_le >= debut))
            )
        )
        .scalars()
        .all()
    )
    sortie = []
    for x in sorted(lignes, key=lambda y: y.ouverte_le):
        el = await _elements(s, x.id)
        sortie.append(
            {
                "id": x.id,
                "ouverte_le": x.ouverte_le,
                "echeance": x.echeance,
                "statut": x.statut,
                "en_retard_le": x.en_retard_le,
                "close_le": x.close_le,
                "close_par": x.close_par_nom,
                "resume": resume_de(el) if x.statut == "en_cours" else x.resume,
                "rapport": x.rapport,
                "rapport_sha256": x.rapport_sha256,
                "confirmation": {k: v for k, v in (x.confirmation or {}).items() if k != "credential_id"}
                | {"passkey": (x.confirmation or {}).get("credential_id", "")[:16]}
                if x.confirmation
                else None,
            }
        )
    return sortie


def constat(campagnes: list[dict]) -> dict:
    """Constat `revue_acces` du rapport de conformité (recalculé à l'identique par le vérificateur publié)."""
    closes = [x for x in campagnes if x["statut"] == "close"]
    return {
        "campagnes": len(campagnes),
        "closes": len(closes),
        "elements_revus": sum(x["resume"].get("confirmes", 0) + x["resume"].get("retires", 0) for x in closes),
        "retires": sum(x["resume"].get("retires", 0) for x in closes),
        "non_revus_a_echeance": sum(x["resume"].get("non_revus_a_echeance", 0) for x in campagnes),
        "en_retard": sum(1 for x in campagnes if x["statut"] == "en_cours" and x.get("en_retard_le")),
    }
