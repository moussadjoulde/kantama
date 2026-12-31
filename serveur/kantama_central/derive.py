"""Dérive (lot K, docs/protocole-central-agent.md §49, décisions D241 et suivantes).

L'agent compare l'état réel de SON serveur à l'état laissé par le dernier ordre signé (images, conteneurs, variables
d'environnement — noms et empreintes salées —, fichiers compose, kantama.yaml, liste de confiance, politique), et signe
chaque écart dans un avis `kind: drift` (domaine kantama/avis/v1), puis sa fin. Le central :
  - VÉRIFIE la signature et garde l'avis tel quel (table `derives`, journal chaîné `derive.constatee`, `derive.close`) :
    il ne peut ni fabriquer une dérive, ni en effacer une sans que la vérification hors ligne le voie ;
  - applique la règle d'alerte « derive » (alerte ; panne si la liste de confiance ou la politique a changé hors ordre) ;
  - PRÉPARE, sans jamais rien transmettre seul : « Reprendre l'état signé » (redéploiement du commit signé, un ordre à
    signer) et « Accepter comme nouvelle référence » (core.drift.accept, gouvernance, deux appareils).
"""

from __future__ import annotations

import json
import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal, surveillance
from .auth import Courant, courant
from .connexions import registre
from .crypto import DOMAINE_AVIS, de64, identifiant, maintenant, message, verifier_agent
from .db import session
from .modeles import Agent, Derive, Espace, Projet

r = APIRouter(prefix="/v1", tags=["dérive"])

ACCEPTER = "core.drift.accept"
REGLE = "derive"
ACCEPTATION_MAX = 20
CONTROLES = ("image", "container", "restart", "env", "content", "unknown")
LIBELLES = {
    "image": "image changée",
    "container": "conteneur",
    "restart": "redémarré à la main",
    "env": "variables d'environnement",
    "content": "fichier modifié",
    "unknown": "conteneur inconnu",
}
RESOLUTIONS = {"observed": "revenue", "order": "ordre", "accepted": "acceptee"}
_HEX16 = re.compile(r"^[0-9a-f]{16}$")
_HEX40 = re.compile(r"^[0-9a-f]{40}$")


# ── Reconnaissance des déploiements (§66) ────────────────────────────────────
def origine_propre(x: object) -> dict | None:
    """L'origine annoncée (signée) par l'agent, réduite aux champs attendus et bornés ; montrée, jamais exécutée."""
    if not isinstance(x, dict) or x.get("kind") not in ("git", "compose") or not isinstance(x.get("project"), str) or not x["project"]:
        return None
    o = {"kind": x["kind"], "project": x["project"][:64], "dir": _texte(x.get("dir"), 300)}
    if isinstance(x.get("commit"), str) and _HEX40.match(x["commit"]):
        o["commit"] = x["commit"]
    for k, n in (("branch", 120), ("title", 120), ("reason", 300)):
        if isinstance(x.get(k), str) and x[k]:
            o[k] = x[k][:n]
    if isinstance(x.get("committed_at"), int) and not isinstance(x.get("committed_at"), bool):
        o["committed_at"] = x["committed_at"]
    if x.get("earlier") is True:
        o["earlier"] = True  # commit d'un déploiement précédent (reflog de la copie)
    if o["kind"] == "git" and ("commit" not in o or "reason" in o):
        o["kind"] = "compose"  # « reconnu » exige un commit et aucune réserve
    return o


def groupe_de(o: dict | None) -> str | None:
    """Le déploiement d'un écart : un commit reconnu, sinon le projet compose (origine non vérifiable)."""
    if not o:
        return None
    return f"git:{o['commit']}" if o.get("kind") == "git" and o.get("commit") else f"compose:{o.get('project', '')}"


def _cle_alerte_groupe(agent_id: str, groupe: str) -> str:
    return f"deploiement:{agent_id}:{groupe}"


async def _alerte_groupe(s: AsyncSession, effets: surveillance.Effets, a: Agent, projet: str, libelle: str, groupe: str, cause: str) -> None:
    """Une alerte par déploiement (au lieu d'une par écart) : titre et compte à jour ; résolue au dernier écart clos."""
    ouvertes = (await s.execute(select(Derive).where(Derive.agent_id == a.id, Derive.etat == "ouverte", Derive.origine.is_not(None)))).scalars().all()
    siennes = [d for d in ouvertes if groupe_de(d.origine) == groupe]
    cle = _cle_alerte_groupe(a.id, groupe)
    if not siennes:
        await surveillance.resoudre(s, effets, a.espace_id, cle, cause)
        return
    o = max(siennes, key=lambda d: d.maj_le).origine or {}
    services = sorted({d.sujet.split("/", 1)[-1] for d in siennes})
    if o.get("kind") == "git":
        titre = f"Déploiement reconnu · {libelle} · {o['commit'][:7]} sur {o.get('branch', '?')}" + (" (déploiement précédent)" if o.get("earlier") else "")
        pourquoi = f"« {o['title']} »" if o.get("title") else "commit de la branche suivie"
    else:
        titre = f"Redéploiement hors Kantama · {libelle} · {o.get('project', '?')}"
        pourquoi = f"origine non vérifiable : {o['reason']}" if o.get("reason") else "origine non vérifiable"
    detail = f"{len(siennes)} écart(s) sur {', '.join(services)[:200]} — {pourquoi}. À accepter comme nouvelle référence en un geste, ou à reprendre."
    await surveillance.ouvrir(
        s,
        effets,
        a.espace_id,
        cle,
        REGLE,
        projet,
        titre,
        detail,
        "panne" if any(d.gravite == "outage" for d in siennes) else "alerte",
        {"agent": a.id, "groupe": groupe, "derives": [d.id for d in siennes][:50], "lien": f"/projets/{projet}/derive#deploiements"},
    )


def deploiements(ouvertes: list[Derive]) -> list[dict]:
    """Les dérives ouvertes regroupées par déploiement (reconnus d'abord, puis du plus récent au plus ancien)."""
    g: dict[str, list[Derive]] = {}
    for d in ouvertes:
        k = groupe_de(d.origine)
        if k:
            g.setdefault(k, []).append(d)
    sortie = []
    for k, liste in g.items():
        o = max(liste, key=lambda d: d.maj_le).origine or {}
        sortie.append(
            {
                "groupe": k,
                "reconnu": o.get("kind") == "git",
                "origine": o,
                "derives": [d.id for d in sorted(liste, key=lambda d: d.sujet)],
                "services": sorted({d.sujet.split("/", 1)[-1] for d in liste}),
                "depuis": min(d.depuis for d in liste),
                "pannes": sum(1 for d in liste if d.gravite == "outage"),
            }
        )
    return sorted(sortie, key=lambda x: (not x["reconnu"], -x["depuis"]))


def _texte(v, n: int) -> str:
    return str(v)[:n] if v is not None else ""


def _borne(x, profondeur: int = 0):
    """Une valeur JSON bornée (taille, profondeur) : ce que l'agent annonce n'est que montré, jamais exécuté."""
    if profondeur > 4:
        return None
    if isinstance(x, dict):
        return {str(k)[:64]: _borne(v, profondeur + 1) for k, v in list(x.items())[:60]}
    if isinstance(x, list):
        return [_borne(v, profondeur + 1) for v in x[:200]]
    if isinstance(x, str):
        return x[:600]
    if isinstance(x, bool) or x is None or isinstance(x, int | float):
        return x
    return None


# ── Inventaire ───────────────────────────────────────────────────────────────
def inventaire_propre(x: object) -> dict | None:
    """Ce que l'agent annonce de sa surveillance (`drift`) ; absent : agent d'avant le lot K."""
    if not isinstance(x, dict):
        return None
    propre = _borne(
        {k: x.get(k) for k in ("version", "interval", "accept_max", "last_check", "reference", "subjects", "scanner", "error", "skipped", "manifest_running")}
    )
    propre["open"] = [_borne(e) for e in (x.get("open") if isinstance(x.get("open"), list) else [])[:200] if isinstance(e, dict)]
    for k in ("state", "signature"):
        if isinstance(x.get(k), str) and len(x[k]) <= 16384:
            propre[k] = x[k]
    if len(json.dumps(propre)) > 200 * 1024:
        propre["subjects"] = []
    return propre


def images_propres(x: object) -> list | None:
    """Inventaire des images (lot K) : image, identifiant, empreintes de registre, date, système de base, analyse."""
    if not isinstance(x, list):
        return None
    return [_borne(i) for i in x[:200] if isinstance(i, dict)]


def drift_de(a: Agent | None) -> dict | None:
    d = (a.inventaire or {}).get("drift") if a is not None else None
    return d if isinstance(d, dict) else None


def attestation(a: Agent) -> dict | None:
    """L'attestation signée du dernier passage, revérifiée ici (signature de l'agent, son empreinte)."""
    d = drift_de(a)
    if not d or not d.get("state") or not d.get("signature"):
        return None
    try:
        octets, sig = de64(d["state"]), de64(d["signature"])
        contenu = json.loads(octets)
    except Exception:
        return {"verifiee": False}
    ok = verifier_agent(a.cle_publique, sig, message(DOMAINE_AVIS, octets)) and contenu.get("agent") == a.empreinte and contenu.get("kind") == "drift.state"
    return {"octets": d["state"], "signature": d["signature"], "verifiee": bool(ok), "contenu": contenu if ok else None}


# ── Avis signés ──────────────────────────────────────────────────────────────
def _titre(d: Derive, libelle_projet: str) -> str:
    return f"Dérive · {libelle_projet} · {d.sujet} ({LIBELLES.get(d.controle, d.controle)})"


async def avis(s: AsyncSession, effets: surveillance.Effets, a: Agent, r_: dict, notice: str, signature: str, sha: str) -> str | None:
    """Avis `kind: drift` déjà vérifié (signature, empreinte de l'agent). Renvoie le type inscrit au journal, None si
    l'avis est incohérent."""
    cle, statut, controle = r_.get("id"), r_.get("status"), r_.get("check")
    if not isinstance(cle, str) or not _HEX16.match(cle) or statut not in ("open", "resolved") or controle not in CONTROLES:
        return None
    if not isinstance(r_.get("subject"), str) or not isinstance(r_.get("since"), int):
        return None
    t = maintenant()
    projet = _texte(r_.get("project") or surveillance._projet_de(a), 64)
    p = (await s.execute(select(Projet).where(Projet.espace_id == a.espace_id, Projet.nom == projet))).scalar_one_or_none()
    libelle = (p.libelle if p else None) or projet
    gravite = "outage" if r_.get("severity") == "outage" else "alert"
    preuve = {"octets": notice, "signature": signature, "sha256": sha, "status": statut, "at": r_.get("at")}
    d = (await s.execute(select(Derive).where(Derive.agent_id == a.id, Derive.cle == cle, Derive.etat == "ouverte").with_for_update())).scalar_one_or_none()
    origine = origine_propre(r_.get("origin"))
    ancien_groupe = groupe_de(d.origine) if d is not None else None
    if statut == "open":
        attendu = _borne(r_.get("expected")) if isinstance(r_.get("expected"), dict) else {}
        observe = _borne(r_.get("actual")) if isinstance(r_.get("actual"), dict) else {}
        if d is None:
            d = Derive(
                id=identifiant("drv"),
                espace_id=a.espace_id,
                agent_id=a.id,
                projet=projet,
                cle=cle,
                sujet=_texte(r_["subject"], 200),
                controle=controle,
                gravite=gravite,
                attendu=attendu,
                observe=observe,
                empreinte_observee=_texte(r_.get("observed"), 16),
                detail=_texte(r_.get("detail"), 500),
                depuis=r_["since"],
                ouverte_le=t,
                maj_le=t,
                etat="ouverte",
                avis=[preuve],
                origine=origine,
            )
            s.add(d)
            await s.flush()
        else:
            d.attendu, d.observe, d.empreinte_observee, d.detail, d.gravite, d.maj_le = (
                attendu,
                observe,
                _texte(r_.get("observed"), 16),
                _texte(r_.get("detail"), 500),
                gravite,
                t,
            )
            d.avis = [*(d.avis or []), preuve]
            d.origine = origine
            await s.flush()
        await journal.inscrire(
            s,
            a.espace_id,
            "derive.constatee",
            {
                "agent": a.id,
                "projet": projet,
                "derive": d.id,
                "cle": cle,
                "sujet": d.sujet,
                "controle": controle,
                "gravite": gravite,
                "detail": d.detail,
                "avis_sha256": sha,
                **({"deploiement": groupe_de(origine)} if origine else {}),
            },
        )
        groupe = groupe_de(origine)
        if ancien_groupe and ancien_groupe != groupe:
            await _alerte_groupe(s, effets, a, projet, libelle, ancien_groupe, "regroupee")
        if groupe:
            # Écart expliqué par un déploiement : l'alerte du déploiement (une pour tous ses écarts) remplace la sienne.
            await surveillance.resoudre(s, effets, a.espace_id, f"derive:{a.id}:{cle}", "regroupee")
            await _alerte_groupe(s, effets, a, projet, libelle, groupe, "regroupee")
            return "derive.constatee"
        await surveillance.ouvrir(
            s,
            effets,
            a.espace_id,
            f"derive:{a.id}:{cle}",
            REGLE,
            projet,
            _titre(d, libelle),
            d.detail or "écart signé par l'agent entre l'état signé et l'état réel",
            "panne" if gravite == "outage" else "alerte",
            {"agent": a.id, "derive": d.id, "sujet": d.sujet, "controle": controle, "lien": f"/projets/{projet}/derive"},
        )
        return "derive.constatee"
    resolution = r_.get("resolution") if r_.get("resolution") in RESOLUTIONS else "observed"
    ordre = _texte(r_.get("order_id"), 64) or None
    if d is None:
        # Fin d'une dérive dont l'ouverture n'est pas connue ici (avis d'ouverture écarté) : gardée close, avec sa preuve.
        d = Derive(
            id=identifiant("drv"),
            espace_id=a.espace_id,
            agent_id=a.id,
            projet=projet,
            cle=cle,
            sujet=_texte(r_["subject"], 200),
            controle=controle,
            gravite=gravite,
            attendu={},
            observe={},
            empreinte_observee="",
            detail="",
            depuis=r_["since"],
            ouverte_le=t,
            maj_le=t,
            etat="close",
            avis=[],
        )
        s.add(d)
    d.etat, d.close_le, d.maj_le, d.resolution, d.ordre_id = "close", t, t, resolution, ordre
    d.avis = [*(d.avis or []), preuve]
    await s.flush()
    await journal.inscrire(
        s,
        a.espace_id,
        "derive.close",
        {
            "agent": a.id,
            "projet": projet,
            "derive": d.id,
            "cle": cle,
            "sujet": d.sujet,
            "controle": controle,
            "resolution": resolution,
            "ordre": ordre,
            "avis_sha256": sha,
        },
    )
    await surveillance.resoudre(s, effets, a.espace_id, f"derive:{a.id}:{cle}", RESOLUTIONS[resolution])
    if ancien_groupe:
        await _alerte_groupe(s, effets, a, projet, libelle, ancien_groupe, RESOLUTIONS[resolution])
    return "derive.close"


# ── Remèdes (préparés, jamais transmis seuls) ─────────────────────────────────
def reprise(d: Derive, a: Agent | None) -> dict | None:
    """« Reprendre l'état signé » : pour un service « app », le redéploiement du commit du dernier déploiement signé
    (un ordre core.deploy à relire et signer). Rien pour un fichier ou un service compose : Kantama n'a pas de version
    signée à y remettre (corriger sur le serveur, ou accepter l'état observé)."""
    m = re.match(r"^app/([a-z][a-z0-9-]{0,31})/([a-z][a-z0-9_-]{0,62})$", d.sujet)
    if m is None or d.controle not in ("image", "container", "restart", "env") or d.etat != "ouverte":
        return None
    env, service = m.group(1), m.group(2)
    commit = (d.attendu or {}).get("commit")
    if not isinstance(commit, str) or not re.match(r"^[0-9a-f]{40}$", commit):
        for x in (a.inventaire or {}).get("deployments", []) if a else []:
            if isinstance(x, dict) and x.get("env") == env and x.get("service") == service and isinstance(x.get("current"), dict):
                commit = x["current"].get("commit")
    if not isinstance(commit, str) or not re.match(r"^[0-9a-f]{40}$", commit):
        return None
    return {"action": "core.deploy", "env": env, "params": {"service": service, "commit": commit}}


def vue(d: Derive, a: Agent | None = None) -> dict:
    return {
        "id": d.id,
        "cle": d.cle,
        "projet": d.projet,
        "sujet": d.sujet,
        "controle": d.controle,
        "libelle": LIBELLES.get(d.controle, d.controle),
        "gravite": d.gravite,
        "attendu": d.attendu,
        "observe": d.observe,
        "empreinte_observee": d.empreinte_observee,
        "detail": d.detail,
        "depuis": d.depuis,
        "ouverte_le": d.ouverte_le,
        "maj_le": d.maj_le,
        "etat": d.etat,
        "close_le": d.close_le,
        "resolution": d.resolution,
        "ordre_id": d.ordre_id,
        "avis": len(d.avis or []),
        "reprise": reprise(d, a),
        "origine": d.origine,
        "deploiement": groupe_de(d.origine),
    }


def a_jour(a: Agent | None, p: Projet | None = None) -> bool:
    """L'agent surveille la dérive (inventaire `drift`) et sait accepter une nouvelle référence."""
    if drift_de(a) is None:
        return False
    if p is None:
        return True
    return any((x.get("id") if isinstance(x, dict) else x) == ACCEPTER for x in (p.actions or []))


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


# ── Lectures ─────────────────────────────────────────────────────────────────
@r.get("/derive")
async def resume(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Vue d'ensemble : par projet, surveillé ou non, dérives ouvertes (dont pannes), dernier passage de l'agent."""
    e = await s.get(Espace, c.espace_id)
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.retire_le.is_(None)).order_by(Projet.nom))).scalars().all()
    ouvertes = (await s.execute(select(Derive).where(Derive.espace_id == c.espace_id, Derive.etat == "ouverte"))).scalars().all()
    sortie = []
    for p in projets:
        a = await s.get(Agent, p.agent_id) if p.agent_id else None
        siennes = [d for d in ouvertes if a is not None and d.agent_id == a.id]
        dr = drift_de(a) or {}
        sortie.append(
            {
                "projet": p.nom,
                "libelle": p.libelle or p.nom,
                "surveille": dr != {},
                "derniere_verification": dr.get("last_check"),
                "ouvertes": len(siennes),
                "pannes": sum(1 for d in siennes if d.gravite == "outage"),
            }
        )
    return {"droit": formules.droits(e).derive, "projets": sortie, "ouvertes": sum(x["ouvertes"] for x in sortie)}


@r.get("/projets/{nom}/derive")
async def lire(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a = await _projet(s, c, nom)
    e = await s.get(Espace, c.espace_id)
    dr = drift_de(a)
    lignes = (
        (
            await s.execute(
                select(Derive).where(Derive.espace_id == c.espace_id, Derive.agent_id == (a.id if a else ""), Derive.projet == p.nom).order_by(Derive.maj_le.desc())
            )
        )
        .scalars()
        .all()
    )
    att = attestation(a) if a is not None else None
    return {
        "projet": p.nom,
        "libelle": p.libelle or p.nom,
        "droit": formules.droits(e).derive,
        "agent": {"id": a.id, "hote": a.hote, "empreinte": a.empreinte, "version": a.version, "dernier_signe": a.dernier_signe} if a else None,
        "surveille": dr is not None,
        "agent_a_jour": a_jour(a, p),
        "intervalle": (dr or {}).get("interval"),
        "derniere_verification": (dr or {}).get("last_check"),
        "saute": (dr or {}).get("skipped"),
        "erreur": (dr or {}).get("error"),
        "reference": (dr or {}).get("reference"),
        "manifeste_en_service": (dr or {}).get("manifest_running"),
        "sujets": (dr or {}).get("subjects") or [],
        "scanner": (dr or {}).get("scanner"),
        "acceptation_max": (dr or {}).get("accept_max") or ACCEPTATION_MAX,
        "attestation": None if att is None else {k: att[k] for k in ("octets", "signature", "verifiee")} | {"contenu": att.get("contenu")},
        "images": (a.inventaire or {}).get("images") or [] if a else [],
        "ouvertes": [vue(d, a) for d in lignes if d.etat == "ouverte"],
        "deploiements": deploiements([d for d in lignes if d.etat == "ouverte"]),
        "closes": [vue(d, a) for d in lignes if d.etat == "close"][:30],
        "inventaire_le": a.inventaire_le if a else None,
    }


@r.post("/projets/{nom}/derive/verification", status_code=202)
async def verifier_maintenant(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Vérifier maintenant » : l'agent fait un passage (lecture seule, sans signature), puis renvoie son inventaire."""
    p, a = await _projet(s, c, nom)
    if a is None or drift_de(a) is None:
        raise HTTPException(409, {"code": "agent_a_mettre_a_jour", "message": "Cet agent ne surveille pas la dérive : mettez-le à jour."})
    if not await registre.envoyer(a.id, {"type": "drift_check"}):
        raise HTTPException(409, {"code": "agent_hors_ligne", "message": "L'agent n'est pas connecté : il vérifiera à son prochain passage."})
    return {"ok": True}


class Reprise(BaseModel):
    derive: str = Field(max_length=24)


class Acceptation(BaseModel):
    derives: list[str] = Field(min_length=1, max_length=ACCEPTATION_MAX)


@r.post("/projets/{nom}/derive/reprise", status_code=201)
async def preparer_reprise(nom: str, x: Reprise, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Reprendre l'état signé » : un ordre de redéploiement du commit signé, PRÉPARÉ (brouillon) ; il reste à le relire
    et à le signer. Toutes les règles habituelles s'appliquent (rôle, politique de l'agent, formule)."""
    from .routes_ordres import Preparation, _vue_ordre, attente, preparer_ordre

    p, a = await _projet(s, c, nom)
    d = await s.get(Derive, x.derive)
    if d is None or d.espace_id != c.espace_id or a is None or d.agent_id != a.id:
        raise HTTPException(404, "Dérive inconnue.")
    rem = reprise(d, a)
    if rem is None:
        raise HTTPException(409, {"code": "sans_reprise", "message": "Aucun état signé à reprendre pour ce sujet : corrigez sur le serveur ou acceptez l'état observé."})
    o, decl = await preparer_ordre(s, c, Preparation(projet=p.nom, env=rem["env"], action=rem["action"], params=rem["params"]))
    await journal.inscrire(s, c.espace_id, "derive.reprise_preparee", {"derive": d.id, "ordre": o.id, "projet": p.nom, "par": c.utilisateur.id})
    at = await attente(s, c, o, decl, p.environnements or [])
    return {**_vue_ordre(o, c.passkey_id, at["membres_requis"]), **at, "declaration": decl}


@r.post("/projets/{nom}/derive/acceptation", status_code=201)
async def preparer_acceptation(nom: str, x: Acceptation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """« Accepter comme nouvelle référence » : un ordre core.drift.accept PRÉPARÉ (deux appareils, gouvernance) qui
    désigne chaque dérive ET l'empreinte de l'état observé que la console affiche : l'agent refuse si l'état a changé."""
    from .routes_ordres import Preparation, _vue_ordre, attente, preparer_ordre

    p, a = await _projet(s, c, nom)
    if not a_jour(a, p):
        raise HTTPException(409, {"code": "agent_a_mettre_a_jour", "message": "Cet agent ne sait pas accepter une nouvelle référence : mettez-le à jour."})
    ids = list(dict.fromkeys(x.derives))
    lignes = [await s.get(Derive, i) for i in ids]
    if any(d is None or d.espace_id != c.espace_id or d.agent_id != a.id for d in lignes):
        raise HTTPException(404, "Dérive inconnue pour ce projet.")
    if any(d.etat != "ouverte" or not _HEX16.match(d.empreinte_observee or "") for d in lignes):
        raise HTTPException(409, {"code": "deja_close", "message": "Une de ces dérives est déjà close."})
    params = {"drifts": ",".join(d.cle for d in lignes), "observed": ",".join(d.empreinte_observee for d in lignes)}
    env = (p.environnements or [""])[0]
    o, decl = await preparer_ordre(s, c, Preparation(projet=p.nom, env=env, action=ACCEPTER, params=params), interne=True)
    await journal.inscrire(s, c.espace_id, "derive.acceptation_preparee", {"derives": ids, "ordre": o.id, "projet": p.nom, "par": c.utilisateur.id})
    at = await attente(s, c, o, decl, p.environnements or [])
    return {**_vue_ordre(o, c.passkey_id, at["membres_requis"]), **at, "declaration": decl, "derives": [vue(d, a) for d in lignes]}
