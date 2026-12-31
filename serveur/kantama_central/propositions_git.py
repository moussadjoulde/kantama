"""Déploiement préparé à partir de Git.

L'agent suit la branche déployée sur GitHub (bloc source.watch), avec le jeton du connecteur github qu'il détient : aucun
secret GitHub ne passe par le central. Quand la tête n'est plus le commit qui tourne, il envoie un message « git_update »
(file d'envoi, non signé) : commit, titre, auteur, état de la CI, services à reconstruire déduits des fichiers modifiés.
Le central :
  - garde la proposition (`propositions_git`) et la présente (encart « Prochain déploiement ») ;
  - CI réussie, absente ou bloquée par la facturation GitHub : proposition « à signer » (les deux derniers cas marqués
    « non vérifié par la CI ») et message « prêt à signer » sur les canaux de l'espace ;
  - CI en échec : pas de proposition à signer, alerte « ci » (elle se résout au commit suivant qui passe, ou au
    déploiement) ;
  - un commit plus récent remplace la proposition précédente (journal) ; le commit déployé la clôt.
L'ordre n'est JAMAIS préparé d'office : un ordre vit 5 minutes. Il se prépare au clic (« Relire et signer »), pré-rempli
avec le commit, les services et les gestes après déploiement, et se signe comme toute procédure.
"""

from __future__ import annotations

import asyncio
import re

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, surveillance, webhooks
from .auth import Courant, courant
from .crypto import identifiant, maintenant
from .db import fabrique, session
from .modeles import Agent, Projet, PropositionGit

r = APIRouter(prefix="/v1", tags=["propositions-git"])

ETATS_CI = ("success", "failure", "pending", "absent", "blocked")
A_SIGNER = ("success", "absent", "blocked")  # la CI ne s'y oppose pas (les deux derniers : non vérifié par la CI)
HISTORIQUE = 20  # propositions renvoyées à la console
_SHA = re.compile(r"^[0-9a-f]{40}$")
_NOM = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
_GESTES = re.compile(r"^[a-z][a-z0-9_.]*(?:,[a-z][a-z0-9_.]*)*$")
_BRANCHE = re.compile(r"^[A-Za-z0-9._/-]{1,255}$")
_taches: set[asyncio.Task] = set()


def _t(x, n: int) -> str:
    return str(x)[:n] if isinstance(x, str) else ""


def _url(x) -> str | None:
    return x if isinstance(x, str) and x.startswith("https://") and len(x) <= 300 and not any(c in x for c in ' "<>') else None


def propre(m: dict) -> dict | None:
    """Message « git_update » nettoyé (liste blanche) ; None s'il est inexploitable."""
    commit = m.get("commit")
    branche = m.get("branch")
    if not isinstance(commit, str) or not _SHA.match(commit) or not isinstance(branche, str) or not _BRANCHE.match(branche):
        return None
    if m.get("deployed") is True:
        return {"commit": commit, "branche": branche, "deploye": True}
    ci = m.get("ci") if isinstance(m.get("ci"), dict) else {}
    etat = ci.get("state")
    procedure, env = m.get("procedure"), m.get("env")
    if etat not in ETATS_CI or not isinstance(procedure, str) or not _NOM.match(procedure) or not isinstance(env, str) or not 0 < len(env) <= 32:
        return None
    services = [x for x in (m.get("services") or []) if isinstance(x, str) and _NOM.match(x)][:64] if isinstance(m.get("services"), list) else []
    gestes = m.get("after_deploy") if isinstance(m.get("after_deploy"), str) and (m.get("after_deploy") == "" or _GESTES.match(m.get("after_deploy"))) else ""
    precedent = m.get("previous") if isinstance(m.get("previous"), str) and _SHA.match(m.get("previous")) else ""
    return {
        "commit": commit,
        "branche": branche,
        "deploye": False,
        "precedent": precedent,
        "titre": _t(m.get("title"), 200),
        "auteur": _t(m.get("author"), 100),
        "url": _url(m.get("url")),
        "ci_etat": etat,
        "ci_url": _url(ci.get("url")),
        "ci_details": _t(ci.get("details"), 300),
        "services": services,
        "raison": _t(m.get("reason"), 300),
        "procedure": procedure,
        "env": env,
        "after_deploy": gestes[:1024],
    }


def _statut(etat_ci: str) -> str:
    return "en_attente" if etat_ci in A_SIGNER else "ci_en_echec" if etat_ci == "failure" else "ci_en_cours"


async def recevoir(agent_id: str, m: dict) -> None:
    """Message « git_update » : proposition gardée, remplacée ou close ; alerte « ci » jugée ; canaux prévenus."""
    x = propre(m)
    if x is None:
        return
    t = maintenant()
    effets: surveillance.Effets = []
    pret: dict | None = None
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet = surveillance._projet_de(a)
        if not projet:
            return
        cle_ci = f"ci:{a.id}"
        if x["deploye"]:
            # Le commit tourne : sa proposition est close, toute proposition plus ancienne aussi, l'alerte « ci » résolue.
            for p in (
                (await s.execute(select(PropositionGit).where(PropositionGit.agent_id == a.id, PropositionGit.statut.in_(("en_attente", "ci_en_echec", "ci_en_cours")))))
                .scalars()
                .all()
            ):
                p.statut, p.maj_le = ("deployee" if p.commit == x["commit"] else "depassee"), t
            await surveillance.resoudre(s, effets, a.espace_id, cle_ci, "deploye")
            await journal.inscrire(s, a.espace_id, "git.deploye", {"agent": a.id, "projet": projet, "commit": x["commit"]})
            await s.commit()
            webhooks.notifier(effets)
            return
        statut = _statut(x["ci_etat"])
        p = (await s.execute(select(PropositionGit).where(PropositionGit.agent_id == a.id, PropositionGit.commit == x["commit"]))).scalar_one_or_none()
        nouvelle = p is None
        if p is None:
            p = PropositionGit(id=identifiant("gpr"), espace_id=a.espace_id, agent_id=a.id, projet=projet, recu_le=t)
            s.add(p)
        avant = None if nouvelle else p.statut
        for k in (
            "branche",
            "commit",
            "precedent",
            "titre",
            "auteur",
            "url",
            "ci_etat",
            "ci_url",
            "ci_details",
            "services",
            "raison",
            "procedure",
            "env",
            "after_deploy",
        ):
            setattr(p, k, x[k])
        p.statut, p.maj_le = statut, t
        await s.flush()
        # Un commit plus récent de la branche remplace les propositions encore ouvertes.
        for ancienne in (
            await s.execute(
                select(PropositionGit).where(
                    PropositionGit.agent_id == a.id, PropositionGit.id != p.id, PropositionGit.statut.in_(("en_attente", "ci_en_echec", "ci_en_cours"))
                )
            )
        ).scalars():
            ancienne.statut, ancienne.maj_le = "depassee", t
            await journal.inscrire(s, a.espace_id, "git.proposition_remplacee", {"agent": a.id, "projet": projet, "commit": ancienne.commit, "par": p.commit})
        await journal.inscrire(
            s, a.espace_id, "git.proposition", {"agent": a.id, "projet": projet, "commit": p.commit, "ci": p.ci_etat, "services": p.services, "statut": statut}
        )
        if statut == "ci_en_echec":
            titre = f"CI en échec · {projet} · {p.commit[:7]} {p.titre}"[:200]
            await surveillance.ouvrir(
                s,
                effets,
                a.espace_id,
                cle_ci,
                "ci",
                projet,
                titre,
                p.ci_details or "Vérifications en échec.",
                "alerte",
                {"agent": a.id, "commit": p.commit, "url": p.ci_url},
            )
        elif statut == "en_attente":
            await surveillance.resoudre(s, effets, a.espace_id, cle_ci, "commit_suivant")
            if avant != "en_attente":
                verif = "" if p.ci_etat == "success" else " (non vérifié par la CI)"
                pret = {"titre": f"Prêt à signer · {projet} · {p.commit[:7]} {p.titre}{verif}"[:200], "projet": projet, "gravite": "alerte"}
        await s.commit()
    webhooks.notifier(effets)
    if pret:
        _prevenir(a.espace_id, pret)


def _prevenir(espace_id: str, pret: dict) -> None:
    """« Prêt à signer » sur les canaux de l'espace (Telegram…), après la validation en base. Aucune action ne s'y signe."""
    from . import canaux

    canaux.plus_tard(espace_id, "deploiement.pret", pret)


# ── Lectures et préparation ─────────────────────────────────────────────────
async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


def vue(p: PropositionGit) -> dict:
    return {
        "id": p.id,
        "branche": p.branche,
        "commit": p.commit,
        "precedent": p.precedent,
        "titre": p.titre,
        "auteur": p.auteur,
        "url": p.url,
        "ci": {"etat": p.ci_etat, "url": p.ci_url, "details": p.ci_details, "verifiee": p.ci_etat == "success"},
        "services": p.services or [],
        "raison": p.raison,
        "procedure": p.procedure,
        "env": p.env,
        "after_deploy": p.after_deploy,
        "statut": p.statut,
        "recu_le": p.recu_le,
        "maj_le": p.maj_le,
    }


@r.get("/projets/{nom}/propositions-git")
async def liste(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """La proposition ouverte (« Prochain déploiement ») et l'historique des commits vus."""
    p, a = await _projet(s, c, nom)
    lignes = (
        (
            await s.execute(
                select(PropositionGit)
                .where(PropositionGit.espace_id == c.espace_id, PropositionGit.projet == p.nom)
                .order_by(PropositionGit.maj_le.desc())
                .limit(HISTORIQUE)
            )
        )
        .scalars()
        .all()
    )
    ouverte = next((x for x in lignes if x.statut in ("en_attente", "ci_en_echec", "ci_en_cours")), None)
    return {"agent": a.id if a else None, "prochaine": vue(ouverte) if ouverte else None, "historique": [vue(x) for x in lignes]}


@r.post("/projets/{nom}/propositions-git/{pid}/preparation", status_code=201)
async def preparer(nom: str, pid: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Relire et signer » : prépare MAINTENANT l'ordre de la procédure déclarée, pré-rempli (commit, services, gestes
    après déploiement), par le chemin et les contrôles de la préparation d'une procédure dans la console."""
    from . import procedures

    p, a = await _projet(s, c, nom)
    x = await s.get(PropositionGit, pid)
    if x is None or x.espace_id != c.espace_id or x.projet != p.nom or a is None or x.agent_id != a.id:
        raise HTTPException(404, "Proposition inconnue.")
    if x.statut != "en_attente":
        raise HTTPException(409, {"code": "proposition_close", "message": "Cette proposition n'est plus à signer (commit remplacé, déployé, ou CI en échec)."})
    if not x.services:
        raise HTTPException(409, {"code": "rien_a_reconstruire", "message": f"Aucun service à reconstruire pour ce commit : {x.raison or 'rien à déployer'}."})
    procs = procedures.de_l_agent(a) or []
    proc = next((y for y in procs if isinstance(y, dict) and y.get("id") == x.procedure), None)
    if proc is None:
        raise HTTPException(409, f"La procédure {x.procedure} n'est plus déclarée par l'agent.")
    etapes = []
    for st in [y for y in proc.get("steps") or [] if isinstance(y, dict)]:
        fixes = st.get("params") if isinstance(st.get("params"), dict) else {}
        if st.get("action") == "core.compose.deploy":
            choix = {"commit": x.commit, "services": ",".join(x.services), "after_deploy": x.after_deploy}
            etapes.append({k: v for k, v in choix.items() if k not in fixes and (v != "" or k != "after_deploy")})
        else:
            etapes.append({})
    vue_ordre = await procedures.preparer(nom, x.procedure, procedures.PreparationProcedure(env=x.env, etapes=etapes), c, s)
    await journal.inscrire(s, c.espace_id, "git.ordre_prepare", {"projet": p.nom, "commit": x.commit, "ordre": vue_ordre.get("id"), "par": c.utilisateur.id})
    await s.commit()
    return vue_ordre
