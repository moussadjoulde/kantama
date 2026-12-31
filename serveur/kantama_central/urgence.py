"""Accès d'urgence, bris de glace (lot L, docs/protocole-central-agent.md §50, décisions D259 et suivantes) — Entreprise.

En plein incident, pendant un gel ou face à une politique qui bloque, un ordre peut passer outre : à un prix élevé et
traçable. C'est l'AGENT qui décide, d'après la section `emergency` de SA politique signée (lot I) : environnements,
membres autorisés, gestionnaires distincts exigés, délai de carence, fenêtre, règles franchissables. Le central :
  - transforme un brouillon bloqué en ordre d'urgence (justification dans les octets signés, `emergency {reason,
    not_before}`) s'il voit que la politique de l'agent le prévoit ; la formule `acces_urgence` (Entreprise) ne joue
    qu'à ce moment-là (D108) ;
  - prévient AUSSITÔT tous les gestionnaires (alerte « urgence », gravité panne : push et SMS du lot H, même hors
    production), et garde l'alerte ouverte jusqu'à la revue après coup (commentaire d'un gestionnaire) ;
  - retient l'ordre signé jusqu'à la fin de sa carence (l'agent refuserait avant), puis le transmet ; prépare
    l'opposition (`core.emergency.veto`, une passkey) ;
  - ne peut ni fabriquer, ni avancer, ni élargir une urgence : tout est signé, et revérifié par l'agent.
"""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, formules, hors_ligne, journal, politiques, surveillance, webhooks
from .auth import Courant, courant
from .crypto import b64, maintenant, sha256
from .db import fabrique, session
from .modeles import Agent, Alerte, Espace, Ordre, Projet, Utilisateur

r = APIRouter(prefix="/v1", tags=["accès d'urgence"])

OPPOSER = "core.emergency.veto"
JUSTIFICATION_MIN, JUSTIFICATION_MAX = 10, 300  # ordre.JustificationMin / Max de l'agent
CARENCE_MAX_S = 24 * 3600  # politique.CarenceMax
FENETRE_MIN_S, FENETRE_MAX_S = 300, 3600  # politique.FenetreUrgenceMin / Max
FRANCHISSABLES = ("freeze", "windows", "deny")
PROPRIETAIRE = "owner"
FINS = ("succeeded", "failed", "refused", "expired", "abandoned", "cancelled")
LIBELLES_REGLES = {"freeze": "gel", "windows": "plages horaires", "deny": "action interdite"}
_CONTROLE = re.compile(r"[\x00-\x1f\x7f]")
# Une gouvernance quelconque : les signataires d'un ordre d'urgence sont ceux de la confiance de l'agent (gestionnaires).
_GOUVERNANCE = "core.trust.add"


# ── Lecture dans les octets signés ────────────────────────────────────────────
def urgence_de(o: Ordre) -> dict | None:
    """{justification, a, fin, carence_s, fenetre_s} lus dans les octets signés ; None pour un ordre ordinaire."""
    if not o.octets:
        return None
    c = hors_ligne.contenu_de(o)
    u = c.get("emergency")
    if not isinstance(u, dict) or not isinstance(u.get("not_before"), int):
        return None
    t0, fin = int(c.get("issued_at", 0)), int(c.get("expires_at", 0))
    return {"justification": str(u.get("reason", "")), "a": u["not_before"], "fin": fin, "carence_s": u["not_before"] - t0, "fenetre_s": fin - u["not_before"]}


def est_urgence(o: Ordre) -> bool:
    return urgence_de(o) is not None


def section_de(a: Agent | None) -> dict | None:
    """La section emergency de la politique annoncée par l'agent (None : pas d'urgence prévue)."""
    p = politiques.politique_de(a)
    u = (p or {}).get("emergency")
    return u if isinstance(u, dict) and not (p or {}).get("unreadable") else None


def agent_sait(a: Agent | None) -> bool:
    """L'agent du lot L l'annonce dans sa politique (`emergency_v`) ; un agent ancien refuserait l'ordre en entier."""
    return (politiques.politique_de(a) or {}).get("emergency_v") == 1


def vue(o: Ordre) -> dict | None:
    """Pour la vue d'un ordre : l'urgence signée, ce que l'agent dit avoir franchi, la revue après coup."""
    u = urgence_de(o)
    if u is None:
        return None
    franchi = ((o.recu or {}).get("urgence") or {}).get("bypassed")
    return {**u, "franchi": franchi if isinstance(franchi, list) else None, "revue": o.urgence_revue, "a_revoir": a_revoir(o, o.statut)}


def a_revoir(o: Ordre, statut: str) -> bool:
    """Revue à faire : l'ordre est terminé et personne ne l'a revu, ou un reçu « accepté » est arrivé APRÈS la revue
    (D269, révisée le 2026-11-17) : la revue doit être complétée."""
    if o.urgence_revue is None:
        return statut in FINS
    return bool(o.urgence_revue.get("a_completer"))


# ── Contrôles (les mêmes que l'agent, qui les refait) ─────────────────────────
def controler_section(u: object, envs: list[str], actions: set[str]) -> str | None:
    """Raison du refus d'une section emergency ; None si elle est bien formée pour cet agent."""
    if not isinstance(u, dict) or set(u) - {"envs", "members", "signers", "delay", "duration", "bypass", "actions"}:
        return "urgence : envs, members, signers, delay, duration, bypass, actions"
    e, m, a, b = u.get("envs"), u.get("members"), u.get("actions"), u.get("bypass")
    if not isinstance(e, list) or not e or len(set(e)) != len(e) or any(x not in envs for x in e):
        return "urgence : au moins un environnement de cet agent, sans doublon"
    n = u.get("signers")
    if not isinstance(n, int) or isinstance(n, bool) or not 2 <= n <= 5:
        return "urgence : de 2 à 5 gestionnaires distincts"
    d, f = u.get("delay"), u.get("duration")
    if not isinstance(d, int) or isinstance(d, bool) or not 0 <= d <= CARENCE_MAX_S:
        return "urgence : délai de carence de 0 à 24 h"
    if not isinstance(f, int) or isinstance(f, bool) or not FENETRE_MIN_S <= f <= FENETRE_MAX_S:
        return "urgence : fenêtre d'exécution de 5 min à 1 h"
    if not isinstance(b, list) or not b or len(set(b)) != len(b) or any(x not in FRANCHISSABLES for x in b):
        return "urgence : règles franchissables parmi freeze, windows, deny"
    if m is not None and (
        not isinstance(m, list) or not 1 <= len(m) <= 20 or len(set(m)) != len(m) or any(not isinstance(x, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", x) for x in m)
    ):
        return "urgence : de 1 à 20 membres autorisés (ou aucun champ : tout gestionnaire)"
    if a is not None:
        if not isinstance(a, list) or not 1 <= len(a) <= 50 or len(set(a)) != len(a):
            return "urgence : de 1 à 50 actions (ou aucun champ : toutes)"
        for x in a:
            if not isinstance(x, str) or politiques.exempte(x) or x not in actions:
                return f"urgence : {x} ne peut pas être permise en urgence (gouvernance, état du projet, ou absente de la liste fermée)"
    return None


def desserre(a: dict | None, n: dict | None) -> list[str]:
    """politique.DesserreUrgence de l'agent : ouvrir ou élargir l'urgence, c'est desserrer."""
    if n is None:
        return []
    if a is None:
        return [f"accès d'urgence ouvert en {', '.join(n['envs'])}"]
    r: list[str] = []

    def plus(quoi: str, avant, apres, tout_si_vide: bool) -> None:
        if tout_si_vide and not apres and avant:
            r.append(f"urgence : {quoi} sans restriction")
            return
        if tout_si_vide and not avant:
            return
        r.extend(f"urgence : {quoi} {x} ajouté(e)" for x in apres or [] if x not in (avant or []))

    plus("environnement", a.get("envs"), n.get("envs"), False)
    plus("membre", a.get("members"), n.get("members"), True)
    plus("action", a.get("actions"), n.get("actions"), True)
    plus("règle franchissable", a.get("bypass"), n.get("bypass"), False)
    if n["signers"] < a["signers"]:
        r.append(f"urgence : {n['signers']} gestionnaires au lieu de {a['signers']}")
    if n["delay"] < a["delay"]:
        r.append("urgence : carence plus courte")
    if n["duration"] > a["duration"]:
        r.append("urgence : fenêtre plus longue")
    return r


def _justification(texte: str) -> str:
    j = " ".join((texte or "").split())
    if not JUSTIFICATION_MIN <= len(j) <= JUSTIFICATION_MAX or _CONTROLE.search(j):
        raise HTTPException(422, {"champ": "justification", "message": f"Justification : de {JUSTIFICATION_MIN} à {JUSTIFICATION_MAX} caractères, sur une ligne."})
    return j


def refus_formule(e: Espace) -> HTTPException:
    d = formules.droits(e)
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "acces_urgence",
            "formule": d.nom,
            "message": f"L'accès d'urgence fait partie d'Entreprise (formule actuelle : {d.libelle}). Un ordre d'urgence déjà préparé se signe et s'exécute quand même.",
        },
    )


async def offre(s: AsyncSession, o: Ordre, verdict: dict | None) -> dict | None:
    """Pour le tiroir : l'urgence est-elle possible pour ce brouillon, que la politique de l'agent bloque ?"""
    if o.statut != "draft" or o.approbations or est_urgence(o) or o.expire_le <= maintenant():
        return None
    if not verdict or verdict.get("etat") != "refuse":
        return None
    a = await s.get(Agent, o.agent_id)
    e = await s.get(Espace, o.espace_id)
    u = section_de(a)
    base = {"droit": formules.droits(e).acces_urgence, "agent_a_jour": agent_sait(a)}
    regle = verdict.get("regle")
    if not agent_sait(a):
        return {**base, "possible": False, "raison": "Agent à mettre à jour : il ne connaît pas l'accès d'urgence."}
    if u is None:
        return {**base, "possible": False, "raison": "La politique de cet agent ne prévoit pas d'accès d'urgence (écran Politiques)."}
    if o.env not in (u.get("envs") or []) or (u.get("actions") and o.action not in u["actions"]):
        return {**base, "possible": False, "raison": f"La politique de l'agent ne prévoit pas d'urgence pour {o.action} en {o.env}."}
    if politiques.exempte(o.action) or o.action in ("core.procedure.run", "core.secrets.apply"):
        return {**base, "possible": False, "raison": "Cette action n'est jamais un ordre d'urgence."}
    if {"gel": "freeze", "plage": "windows", "deny": "deny"}.get(regle or "") not in (u.get("bypass") or []):
        return {**base, "possible": False, "raison": "La politique de l'agent ne permet pas de franchir cette règle en urgence."}
    return {
        **base,
        "possible": base["droit"],
        "raison": None if base["droit"] else "L'accès d'urgence fait partie d'Entreprise.",
        "signataires": int(u.get("signers") or 2),
        "membres": u.get("members"),
        "carence_s": int(u.get("delay") or 0),
        "fenetre_s": int(u.get("duration") or FENETRE_MIN_S),
        "franchit": [LIBELLES_REGLES[x] for x in u.get("bypass") or [] if x in LIBELLES_REGLES],
    }


# ── Signataires (même règle que l'agent : gestionnaires, membres nommés) ──────
async def refus_signature(s: AsyncSession, u: Utilisateur, o: Ordre, envs_projet: list[str]) -> str | None:
    refus = await equipe.refus_signature(s, u, o.env, _GOUVERNANCE, envs_projet)
    if refus:
        return "Un ordre d'urgence se signe par des gestionnaires (propriétaire, ou membre qui signe dans tous les environnements)."
    sec = section_de(await s.get(Agent, o.agent_id)) or {}
    nommes = sec.get("members")
    if nommes and (PROPRIETAIRE if equipe.proprietaire(u) else u.id) not in nommes:
        return "La politique de l'agent ne vous autorise pas à signer en urgence."
    return None


async def signataires_possibles(s: AsyncSession, o: Ordre, envs_projet: list[str]) -> list[Utilisateur]:
    return [u for u in await equipe.membres_actifs(s, o.espace_id) if await refus_signature(s, u, o, envs_projet) is None]


async def membres_requis(s: AsyncSession, o: Ordre, decl: dict | None) -> int:
    a = await s.get(Agent, o.agent_id)
    n = int((section_de(a) or {}).get("signers") or 2)
    return max(n, 2, equipe.signataires_en(decl, o.env), politiques.min_signers(a, o.env, o.action))


# ── Alerte et revue ───────────────────────────────────────────────────────────
def cle_alerte(o: Ordre) -> str:
    return f"urgence:{o.id}"


async def alerter(s: AsyncSession, effets: surveillance.Effets, o: Ordre, titre: str, detail: str) -> Alerte:
    return await surveillance.ouvrir(
        s, effets, o.espace_id, cle_alerte(o), "urgence", o.projet, titre, detail, "panne", {"ordre": o.id, "env": o.env, "action": o.action, "urgence": True}
    )


class Demande(BaseModel):
    justification: str = Field(min_length=1, max_length=600)


@r.post("/ordres/{ordre_id}/urgence")
async def demander(ordre_id: str, d: Demande, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Transforme un brouillon NON signé, que la politique de l'agent bloque, en ordre d'urgence : la justification, la
    carence et la fenêtre de la politique entrent dans les octets que chaque gestionnaire signera. Alerte immédiate."""
    from . import cycle, domaines, gardes
    from .routes_ordres import _decl_de, _vue_ordre, attente

    o = (await s.execute(select(Ordre).where(Ordre.id == ordre_id).with_for_update())).scalar_one_or_none()
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    if o.statut != "draft" or o.approbations or o.expire_le <= maintenant():
        raise HTTPException(409, "Ordre déjà signé, transmis ou expiré : préparez-le de nouveau.")
    if est_urgence(o):
        raise HTTPException(409, "Cet ordre est déjà un ordre d'urgence.")
    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    if not formules.droits(e).acces_urgence:
        raise refus_formule(e)
    await equipe.exiger_preparation(s, c.utilisateur, o.env, o.action)
    if politiques.exempte(o.action) or o.action in ("core.procedure.run", "core.secrets.apply"):
        raise HTTPException(422, {"code": "non_urgence", "message": "Cette action n'est jamais un ordre d'urgence (gouvernance, état du projet, procédure, variables)."})
    a = await s.get(Agent, o.agent_id)
    if not agent_sait(a):
        raise HTTPException(409, {"code": "agent_a_mettre_a_jour", "message": f"L'agent {a.hote if a else ''} ne connaît pas l'accès d'urgence : mettez-le à jour."})
    u = section_de(a)
    if u is None or o.env not in (u.get("envs") or []) or (u.get("actions") and o.action not in u["actions"]):
        raise HTTPException(
            422, {"code": "urgence_non_prevue", "message": f"La politique de l'agent ne prévoit pas d'urgence pour {o.action} en {o.env} (écran Politiques)."}
        )
    justification = _justification(d.justification)
    t = maintenant()
    carence = max(0, min(int(u.get("delay") or 0), CARENCE_MAX_S))
    fenetre = max(FENETRE_MIN_S, min(int(u.get("duration") or FENETRE_MIN_S), FENETRE_MAX_S))
    contenu = hors_ligne.contenu_de(o)
    for k in ("deferred", "not_before"):
        contenu.pop(k, None)
    contenu["issued_at"] = t
    contenu["emergency"] = {"reason": justification, "not_before": t + carence}
    contenu["expires_at"] = t + carence + fenetre
    octets = hors_ligne.octets_de(contenu)
    o.octets, o.octets_sha256, o.expire_le = b64(octets), sha256(octets).hex(), contenu["expires_at"]
    o.enveloppe = {"order": o.octets, "approvals": []}
    await journal.inscrire(
        s,
        c.espace_id,
        "urgence.demandee",
        {
            "ordre": o.id,
            "action": o.action,
            "projet": o.projet,
            "env": o.env,
            "justification": justification,
            "carence_s": carence,
            "fenetre_s": fenetre,
            "par": c.utilisateur.id,
            "nom": c.utilisateur.nom,
        },
    )
    effets: surveillance.Effets = []
    await alerter(
        s,
        effets,
        o,
        f"Accès d'urgence demandé · {o.projet} ({o.env})",
        f"{c.utilisateur.nom} demande à passer outre la politique de l'agent pour {o.action} : « {justification} ». "
        f"Il faut {await membres_requis(s, o, await _decl_de(s, c, o))} gestionnaires distincts ; revue obligatoire après coup.",
    )
    await s.flush()
    webhooks.notifier(effets)
    decl = await _decl_de(s, c, o)
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    at = await attente(s, c, o, decl, (p.environnements if p else []) or [])
    return {
        **_vue_ordre(o, c.passkey_id, at["membres_requis"]),
        **at,
        "declaration": decl,
        "rp_id": domaines.rp_id_courant(),
        "gardes": await gardes.de_l_ordre(s, o, decl),
        "politique": await politiques.verdict_ordre(s, o),
    }


class Revue(BaseModel):
    commentaire: str = Field(min_length=1, max_length=2000)


@r.post("/urgences/{ordre_id}/revue")
async def revoir(ordre_id: str, d: Revue, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Revue obligatoire après coup : un gestionnaire relit ce qui s'est passé et le dit. L'alerte se ferme alors seulement."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    o = (await s.execute(select(Ordre).where(Ordre.id == ordre_id).with_for_update())).scalar_one_or_none()
    if o is None or o.espace_id != c.espace_id or not est_urgence(o):
        raise HTTPException(404, "Ordre d'urgence inconnu.")
    revue = o.urgence_revue
    if revue and not revue.get("a_completer"):
        raise HTTPException(409, "Cet ordre d'urgence a déjà été revu.")
    t = maintenant()
    if o.statut not in FINS and o.expire_le > t:
        raise HTTPException(409, "L'ordre d'urgence n'est pas terminé : la revue se fait une fois qu'il est exécuté, refusé ou échu.")
    commentaire = " ".join(d.commentaire.split())
    if len(commentaire) < 10:
        raise HTTPException(422, {"champ": "commentaire", "message": "Dites en une phrase au moins ce que vous avez relu (10 caractères)."})
    signataire = c.utilisateur.id in equipe.membres_de_l_ordre(o)
    ecrite = {"par": c.utilisateur.id, "nom": c.utilisateur.nom, "at": t, "commentaire": commentaire, "signataire": signataire}
    if revue:
        # Complément : la première revue reste telle quelle ; ce qui a été relu après le reçu tardif s'y ajoute.
        o.urgence_revue = {**revue, "a_completer": False, "complements": [*(revue.get("complements") or []), ecrite]}
    else:
        o.urgence_revue = ecrite
    await journal.inscrire(
        s,
        c.espace_id,
        "urgence.revue",
        {
            "ordre": o.id,
            "statut": o.statut,
            "par": c.utilisateur.id,
            "nom": c.utilisateur.nom,
            "commentaire": commentaire,
            "signataire": signataire,
            **({"complement": True} if revue else {}),
        },
    )
    effets: surveillance.Effets = []
    await surveillance.resoudre(s, effets, o.espace_id, cle_alerte(o), "revue")
    await s.flush()
    webhooks.notifier(effets)
    return {"ordre": o.id, "revue": o.urgence_revue}


@r.post("/ordres/{ordre_id}/opposition", status_code=201)
async def opposer(ordre_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Prépare `core.emergency.veto {order_id}` (une passkey : s'opposer serre) pour l'agent de l'ordre d'urgence, dans
    son environnement. Toujours préparable (formule, projet en attente)."""
    from . import domaines
    from .routes_ordres import _declarations, _vue_ordre, attente, creer_ordre

    o = await s.get(Ordre, ordre_id)
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    u = urgence_de(o)
    if u is None:
        raise HTTPException(422, "Cet ordre n'est pas un ordre d'urgence.")
    if o.statut in FINS or o.expire_le <= maintenant() or o.statut == "accepted":
        raise HTTPException(409, "Trop tard : l'ordre d'urgence est déjà traité ou échu.")
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    a = await s.get(Agent, o.agent_id)
    decl = next((x for x in _declarations(p) if x["id"] == OPPOSER), None) if p else None
    if p is None or a is None or decl is None:
        raise HTTPException(409, {"code": "agent_a_mettre_a_jour", "message": "L'agent de cet ordre ne connaît pas l'opposition : mettez-le à jour."})
    await equipe.exiger_preparation(s, c.utilisateur, o.env, OPPOSER)
    x = await creer_ordre(s, c, p, a, o.env, decl, {"order_id": o.id})
    await journal.inscrire(s, c.espace_id, "urgence.opposition", {"ordre": x.id, "vise": o.id, "projet": o.projet, "env": o.env, "par": c.utilisateur.id})
    at = await attente(s, c, x, decl, p.environnements or [])
    return {**_vue_ordre(x, c.passkey_id, at["membres_requis"]), **at, "declaration": decl, "rp_id": domaines.rp_id_courant(), "vise": o.id}


def _vue_liste(o: Ordre, noms: dict, oppositions: dict, alertes: dict, t: int) -> dict:
    u = urgence_de(o) or {}
    statut = o.statut
    if statut in ("draft", "retenu", "waiting", "sent") and o.expire_le <= t:
        statut = "expired"
    franchi = ((o.recu or {}).get("urgence") or {}).get("bypassed")
    return {
        "id": o.id,
        "projet": o.projet,
        "env": o.env,
        "action": o.action,
        "statut": statut,
        **u,
        "demandee_par": noms.get(o.prepare_par or ""),
        "signataires": [a.get("nom") for a in o.approbations or [] if a.get("nom")],
        "franchi": franchi if isinstance(franchi, list) else None,
        "revue": o.urgence_revue,
        "a_revoir": a_revoir(o, statut),
        "en_cours": statut in ("draft", "retenu", "waiting", "sent", "accepted") and o.expire_le > t,
        "opposition": oppositions.get(o.id),
        "alerte": alertes.get(o.id),
    }


@r.get("/urgences")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Ordres d'urgence de l'espace (90 derniers jours) : en cours (bandeau rouge), à revoir, revus."""
    t = maintenant()
    lignes = (
        (await s.execute(select(Ordre).where(Ordre.espace_id == c.espace_id, Ordre.cree_le >= t - 90 * 86400).order_by(Ordre.cree_le.desc()).limit(2000))).scalars().all()
    )
    urgences = [o for o in lignes if est_urgence(o)]
    oppositions: dict[str, dict] = {}
    for o in lignes:
        if o.action == OPPOSER and o.statut not in ("abandoned", "expired"):
            vise = str((hors_ligne.contenu_de(o).get("params") or {}).get("order_id", ""))
            oppositions.setdefault(vise, {"id": o.id, "statut": o.statut})
    ids = {o.prepare_par for o in urgences if o.prepare_par}
    noms = dict((await s.execute(select(Utilisateur.id, Utilisateur.nom).where(Utilisateur.id.in_(ids)))).all()) if ids else {}
    alertes = {}
    for al in (await s.execute(select(Alerte).where(Alerte.espace_id == c.espace_id, Alerte.regle == "urgence").order_by(Alerte.ouverte_le.desc()).limit(500))).scalars():
        alertes.setdefault(str((al.donnees or {}).get("ordre", "")), {"id": al.id, "etat": al.etat})
    vues = [_vue_liste(o, noms, oppositions, alertes, t) for o in urgences]
    e = await s.get(Espace, c.espace_id)
    return {
        "droit": formules.droits(e).acces_urgence,
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
        "maintenant": t,
        "en_cours": [x for x in vues if x["en_cours"]],
        "a_revoir": [x for x in vues if x["a_revoir"]],
        "ordres": vues,
    }


# ── Boucle du central : transmettre à la fin de la carence ────────────────────
async def echeances(t: int | None = None) -> None:
    """Un ordre d'urgence signé avant la fin de sa carence est RETENU (l'agent le refuserait) ; il part à son heure.
    Le central ne peut pas l'avancer : la carence est signée et c'est l'agent qui la vérifie."""
    from .relais import transmettre

    t = maintenant() if t is None else t
    async with fabrique()() as s:
        retenus = (await s.execute(select(Ordre).where(Ordre.statut == "retenu", Ordre.expire_le > t))).scalars().all()
        for o in retenus:
            u = urgence_de(o)
            if u is None or not carence_finie(await s.get(Agent, o.agent_id), u["a"], t):
                continue
            o.statut = "waiting"
            await journal.inscrire(
                s, o.espace_id, "ordre.recu", {"ordre": o.id, "agent": o.agent_id, "action": o.action, "sha256": o.octets_sha256, "fin_carence": u["a"]}
            )
            await transmettre(s, o)
        await s.commit()


def carence_finie(a: Agent | None, fin: int, t: int) -> bool:
    """La carence est-elle finie À L'HEURE DE L'AGENT (estimée), qui la vérifie sans tolérance (D207), et à celle du central ?
    Révision du 2026-11-17 : seule l'heure du central comptait ; un agent en retard de quelques secondes refusait l'ordre
    (« carence en cours »), et il fallait tout signer de nouveau."""
    return t >= fin and politiques.heure_agent(a, t) >= fin


async def apres_signature(s: AsyncSession, o: Ordre, u: Utilisateur) -> bool:
    """Toutes les signatures sont là : retenu jusqu'à la fin de la carence (True), ou transmis tout de suite (False)."""
    x = urgence_de(o)
    if x is None or carence_finie(await s.get(Agent, o.agent_id), x["a"], maintenant()):
        return False
    o.statut = "retenu"
    await journal.inscrire(s, o.espace_id, "ordre.retenu", {"ordre": o.id, "agent": o.agent_id, "action": o.action, "par": u.id, "jusqua": x["a"], "urgence": True})
    return True


async def apres_recu(s: AsyncSession, effets: surveillance.Effets, o: Ordre, statut: str, recu: dict) -> None:
    """Reçu signé d'un ordre d'urgence : l'alerte dit ce que l'agent en a fait (elle reste ouverte jusqu'à la revue)."""
    if not est_urgence(o):
        return
    u = urgence_de(o) or {}
    if o.urgence_revue:
        await _recu_apres_revue(s, effets, o, statut, recu)
        return
    if statut == "accepted":
        regles = ", ".join(LIBELLES_REGLES.get(x, x) for x in ((recu.get("emergency") or {}).get("bypassed") or [])) or "aucune règle"
        titre = f"Accès d'urgence utilisé · {o.projet} ({o.env})"
        detail = f"L'agent a accepté {o.action} en urgence (franchi : {regles}). Justification : « {u.get('justification', '')} ». Revue obligatoire."
    else:
        titre = f"Accès d'urgence refusé par l'agent · {o.projet} ({o.env})"
        detail = f"L'agent a refusé l'ordre d'urgence {o.action} : {recu.get('reason') or 'sans raison'}. Revue obligatoire."
    await alerter(s, effets, o, titre, detail)


async def _recu_apres_revue(s: AsyncSession, effets: surveillance.Effets, o: Ordre, statut: str, recu: dict) -> None:
    """D269 (révisée le 2026-11-17) : un reçu arrivé APRÈS la revue (agent coupé, file d'envoi rejouée au retour) est
    rattaché à la revue. Un refus ne change rien à ce qui a été relu (rien n'a été exécuté) : pas d'alerte. Une
    acceptation, si : l'ordre a été exécuté alors que la revue le croyait échu ou refusé ; une alerte s'ouvre, que seul
    un COMPLÉMENT de revue ferme (POST /v1/urgences/{id}/revue, une fois de plus). Avant, l'alerte rouverte ne se
    fermait plus (revue déjà faite : 409 ; résolution à la main : 409)."""
    franchi = [str(x)[:16] for x in ((recu.get("emergency") or {}).get("bypassed") or [])][:3]
    tardif = {"statut": statut, "at": maintenant(), "raison": recu.get("reason"), "franchi": franchi}
    revue = o.urgence_revue or {}
    o.urgence_revue = {**revue, "recus_tardifs": [*(revue.get("recus_tardifs") or []), tardif][-10:], **({"a_completer": True} if statut == "accepted" else {})}
    await journal.inscrire(
        s, o.espace_id, "urgence.recu_apres_revue", {"ordre": o.id, "statut": statut, "raison": recu.get("reason"), "a_completer": statut == "accepted"}
    )
    if statut == "accepted":
        regles = ", ".join(LIBELLES_REGLES.get(x, x) for x in franchi) or "aucune règle"
        titre = f"Accès d'urgence accepté après la revue · {o.projet} ({o.env})"
        detail = f"Le reçu de l'agent est arrivé après la revue : il avait accepté {o.action} en urgence (franchi : {regles}). Complétez la revue."
        await alerter(s, effets, o, titre, detail)
