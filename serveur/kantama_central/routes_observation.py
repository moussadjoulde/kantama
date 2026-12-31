"""Écrans fidèles : séries « Observer un service », journaux relayés, réglages du projet (D81-D85)."""

from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from . import observation
from .auth import Courant, courant
from .confirmations import Confirmation
from .crypto import de64, maintenant
from .db import session
from .modeles import Agent, AgregatSonde, Canal, CompteErreur, Espace, GroupeErreur, Ordre, Passkey, Projet, Sonde, Utilisateur, Webhook
from .routes_ordres import DUREE_ORDRE, _declarations, niveau_en

r = APIRouter(prefix="/v1", tags=["observation"])

CASES = 60
FENETRE_MIN, FENETRE_MAX = 900, observation.CONSERVATION


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


def _params(o: Ordre) -> dict:
    try:
        return json.loads(de64(o.octets or (o.enveloppe or {}).get("order", ""))).get("params") or {}
    except (ValueError, TypeError):
        return {}


@r.get("/projets/{nom}/mesures")
async def mesures(
    nom: str,
    fenetre: int = Query(21600, ge=FENETRE_MIN, le=FENETRE_MAX),
    fin: int | None = None,
    service: str | None = Query(None, max_length=64),
    c: Courant = Depends(courant),
    s: AsyncSession = Depends(session, scope="function"),
):
    """Séries en 60 cases sur la fenêtre : moyenne, somme, maximum et centiles par (clé, service, étiquette).
    Les latences des sondes sont des centiles exacts de leurs mesures brutes ; celles des requêtes, la
    moyenne des centiles que l'agent calcule toutes les 30 s (approximation documentée)."""
    p, _ = await _projet(s, c, nom)
    t = maintenant()
    fin = min(fin or t, t)
    debut = fin - fenetre
    pas = fenetre // CASES
    filtre = "AND service = :service" if service else ""
    lignes = (
        await s.execute(
            text(
                f"""SELECT cle, service, etiquette, LEAST(FLOOR((at - :debut) / :pas)::int, {CASES - 1}) AS b,
                       AVG(valeur), SUM(valeur), MAX(valeur), COUNT(*),
                       PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY valeur),
                       PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY valeur),
                       PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY valeur)
                FROM mesures WHERE espace_id = :espace AND projet = :projet AND at >= :debut AND at < :fin {filtre}
                GROUP BY cle, service, etiquette, b"""
            ),
            {"debut": debut, "fin": fin, "pas": pas, "espace": c.espace_id, "projet": p.nom, "service": service},
        )
    ).all()
    series: dict[tuple, dict] = {}
    for cle, svc, etq, b, moy, somme, maxi, n, p50, p95, p99 in lignes:
        x = series.setdefault(
            (cle, svc, etq), {"cle": cle, "service": svc, "etiquette": etq, **{k: [None] * CASES for k in ("moy", "somme", "max", "n", "p50", "p95", "p99")}}
        )
        for k, v in (("moy", moy), ("somme", somme), ("max", maxi), ("n", n), ("p50", p50), ("p95", p95), ("p99", p99)):
            x[k][b] = round(float(v), 3) if v is not None else None
    # Disponibilité sur 30 jours : agrégats journaliers des sondes du projet (du service si demandé).
    q = (
        select(func.coalesce(func.sum(AgregatSonde.mesures), 0), func.coalesce(func.sum(AgregatSonde.echecs), 0))
        .join(Sonde, Sonde.id == AgregatSonde.sonde_id)
        .where(Sonde.espace_id == c.espace_id, Sonde.projet == p.nom, AgregatSonde.pas == 86400, AgregatSonde.debut >= t - 30 * 86400)
    )
    if service:
        q = q.where(Sonde.service == service)
    total, echecs = (await s.execute(q)).one()
    # Ordres signés du projet dans la fenêtre (gravés dans les courbes).
    ordres = []
    for o in (
        await s.execute(
            select(Ordre).where(Ordre.espace_id == c.espace_id, Ordre.projet == p.nom, Ordre.cree_le >= debut - 3600, Ordre.cree_le < fin).order_by(Ordre.cree_le)
        )
    ).scalars():
        at = (o.resultat or {}).get("finished_at") or o.transmis_le or o.cree_le
        if not debut <= at < fin:
            continue
        decl = next((d for d in _declarations(p) if d["id"] == o.action), {})
        ordres.append(
            {
                "id": o.id,
                "action": o.action,
                "libelle": decl.get("label") or o.action,
                "at": at,
                "statut": o.statut,
                "resultat": (o.resultat or {}).get("status"),
                "service": _params(o).get("service") or decl.get("service") or "",
                "signees": len(o.approbations or (o.enveloppe or {}).get("approvals", [])),
                "requises": 2 if o.niveau == "double" else 1,
            }
        )
    # Erreurs signalées au format Sentry (lot 5) sur 24 h.
    groupes = (
        await s.execute(
            select(GroupeErreur.titre, func.sum(CompteErreur.n))
            .join(CompteErreur, CompteErreur.groupe_id == GroupeErreur.id)
            .where(GroupeErreur.espace_id == c.espace_id, GroupeErreur.projet == p.nom, CompteErreur.debut >= t - 86400)
            .group_by(GroupeErreur.titre)
            .order_by(func.sum(CompteErreur.n).desc())
        )
    ).all()
    return {
        "debut": debut,
        "fin": fin,
        "pas": pas,
        "cases": CASES,
        "service": service,
        "series": list(series.values()),
        "disponibilite_30j": {"mesures": int(total), "echecs": int(echecs)},
        "ordres": ordres,
        "erreurs_24h": {"total": int(sum(n for _, n in groupes)), "groupes": [{"titre": g, "n": int(n)} for g, n in groupes[:3]]},
    }


@r.get("/projets/{nom}/journaux")
async def journaux(
    nom: str,
    depuis: int | None = None,
    jusqua: int | None = None,
    services: str = Query("", max_length=600),
    niveau: str = Query("", pattern="^(|debug|info|warn|error)$"),
    texte: str = Query("", max_length=200),
    limite: int = Query(500, ge=1, le=2000),
    c: Courant = Depends(courant),
    s: AsyncSession = Depends(session, scope="function"),
):
    """Relaie la demande à l'agent du projet et rend SA réponse (lignes masquées par lui). Rien n'est gardé."""
    p, a = await _projet(s, c, nom)
    if a is None or a.statut != "approved":
        raise HTTPException(409, "Ce projet n'a pas d'agent approuvé.")
    t = maintenant() * 1000
    jusqua = min(jusqua or t, t)
    depuis = depuis if depuis and depuis < jusqua else jusqua - 3600_000
    if jusqua - depuis > 7 * 86400_000:
        raise HTTPException(422, "Fenêtre de 7 jours au plus.")
    demande = {"since": depuis, "until": jusqua, "services": [x for x in services.split(",") if x][:20], "min_level": niveau, "text": texte, "limit": limite}
    await s.commit()  # rien à écrire ; on libère la connexion pendant l'attente
    try:
        rep = await observation.demander_journaux(a.id, demande)
    except observation.AgentInjoignable as e:
        raise HTTPException(503, f"Journaux indisponibles : {e}.") from e
    if rep.get("error"):
        raise HTTPException(502, f"L'agent n'a pas pu lire les journaux : {rep['error']}")
    return {**{k: v for k, v in rep.items() if k not in ("type", "id")}, "agent": {"id": a.id, "empreinte": a.empreinte}}


@r.get("/projets/{nom}/reglages")
async def reglages_projet(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Ce que montre la page Réglages : uniquement des faits (manifeste, inventaire, comptes, sondes)."""
    p, a = await _projet(s, c, nom)
    inv = (a.inventaire or {}) if a else {}
    decl = _declarations(p)
    envs = []
    for env in p.environnements or []:
        dispo = [d for d in decl if not d.get("environments") or env in d["environments"]]
        niveaux = {niveau_en(d, env) for d in dispo}
        envs.append(
            {
                "nom": env,
                "protege": env.startswith("prod"),
                "actions": len(dispo),
                "signatures_max": 2 if "double" in niveaux else 1,
                "signatures_min": 1 if "single" in niveaux or not niveaux else 2,
            }
        )
    gardes = []
    for d in decl:
        for x in d.get("params") or []:
            if isinstance(x.get("unusual"), dict):
                gardes.append(
                    {"action": d["id"], "libelle": d.get("label") or d["id"], "param": x["name"], **{k: x["unusual"].get(k) for k in ("above", "times_average", "unit")}}
                )
    prod = [e for e in envs if e["protege"]]
    membres = []
    from .equipe import LIBELLES, proprietaire, roles_de

    q = select(Utilisateur).where(Utilisateur.espace_id == c.espace_id, Utilisateur.retire_le.is_(None)).order_by(Utilisateur.cree_le)
    for u in (await s.execute(q)).scalars():
        n = (await s.execute(select(func.count()).select_from(Passkey).where(Passkey.utilisateur_id == u.id))).scalar_one()
        # Équipe (lot B) : le rôle du membre dans chaque environnement de CE projet.
        if proprietaire(u):
            role = "propriétaire"
        elif u.etat != "actif":
            role = "en attente d'approbation"
        else:
            rs = await roles_de(s, c.espace_id, u.id)
            role = ", ".join(f"{LIBELLES[rs.get(e, 'lecteur')]} en {e}" for e in p.environnements or []) or "lecteur"
        membres.append({"nom": u.nom, "email": u.email, "role": role, "passkeys": n, "vous": u.id == c.utilisateur.id})
    sondes = (await s.execute(select(Sonde).where(Sonde.espace_id == c.espace_id, Sonde.projet == p.nom, Sonde.active.is_(True)))).scalars().all()
    hotes = sorted({h for d in inv.get("deployments") or [] if isinstance(d, dict) for h in d.get("hosts") or []})
    webhook = (await s.execute(select(Webhook).where(Webhook.espace_id == c.espace_id))).scalar_one_or_none()
    # Domaines réels : hôtes des déploiements, zones des connecteurs (Cloudflare…), noms DNS déclarés et vérifiés.
    zones = sorted(
        {
            str(i.get("title"))
            for x in inv.get("connectors") or []
            if isinstance(x, dict)
            for sec in x.get("sections") or []
            if isinstance(sec, dict) and sec.get("kind") == "zones"
            for i in sec.get("items") or []
            if isinstance(i, dict) and i.get("title")
        }
    )
    enreg = [x for x in ((a.dns or {}).get("records") or [] if a else []) if isinstance(x, dict)]
    noms_dns = sorted({str(x["name"]) for x in enreg if x.get("name")})
    # Notifications : canaux de l'espace qui couvrent ce projet (liste vide = tous les projets) ; adresses jamais rendues.
    canaux = [
        {"libelle": k.libelle, "type": k.type, "actif": k.actif, "dernier_ok": k.dernier_ok}
        for k in (await s.execute(select(Canal).where(Canal.espace_id == c.espace_id).order_by(Canal.cree_le))).scalars()
        if not k.projets or p.nom in k.projets
    ]
    # Dépôt : bloc `source` du manifeste (déploiement compose depuis Git), tel que l'agent l'annonce.
    src = inv.get("source") if isinstance(inv.get("source"), dict) else None
    tete = (src or {}).get("head") if isinstance((src or {}).get("head"), dict) else {}
    # Interrupteurs : état annoncé par l'agent ; sans `environments`, un interrupteur vaut pour tous les environnements.
    interrupteurs = [
        {"id": x.get("id"), "libelle": x.get("label") or x.get("id"), "etat": x.get("state"), "envs": x.get("environments") or [], "erreur": x.get("error")}
        for x in inv.get("switches") or []
        if isinstance(x, dict) and x.get("id")
    ]
    return {
        "id": p.id,
        "nom": p.nom,
        "libelle": p.libelle or p.nom,
        "depots": [{"service": d.get("service"), "env": d.get("env"), "branche": d.get("branch")} for d in inv.get("deployments") or [] if isinstance(d, dict)],
        "source": (
            {
                "chemin": src.get("path"),
                "branche": src.get("branch"),
                "env": src.get("env"),
                "commit": tete.get("sha"),
                "sujet": tete.get("subject"),
                "le": tete.get("at"),
                "erreur": src.get("error"),
            }
            if src
            else None
        ),
        "manifeste_sha256": p.manifeste_sha256,
        "environnements": envs,
        "signatures": {"expiration_s": DUREE_ORDRE, "appareils_production": max((e["signatures_max"] for e in prod), default=None), "gardes": gardes},
        "membres": membres,
        "integrations": {
            "sondes": [{"service": x.service, "env": x.env, "ok": x.ok} for x in sondes],
            "webhook": bool(webhook),
            "canaux": canaux,
            "github": [x.get("name") for x in inv.get("connectors") or [] if isinstance(x, dict) and x.get("provider") == "github"],
            "domaines": sorted(set(hotes) | set(zones)),
            "dns": {"enregistrements": len(enreg), "conformes": sum(1 for x in enreg if x.get("ok")), "noms": noms_dns},
        },
        "interrupteurs": interrupteurs,
        # Étape 3 : services Docker observés non déclarés et kantama.yaml proposé, tels que l'agent les annonce.
        "decouverte": inv.get("decouverte") if isinstance(inv.get("decouverte"), dict) else None,
        "en_pause": bool(p.en_pause),
        "agent": {"id": a.id, "empreinte": a.empreinte, "hote": a.hote, "version": a.version, "statut": a.statut} if a else None,
        # Agent révoqué (ou absent) : plus aucun ordre ne peut être exécuté, le retrait se fait dans la console.
        "retrait_direct": a is None or a.statut != "approved",
    }


class RetraitDirect(BaseModel):
    nom: str
    confirmation: Confirmation


@r.post("/projets/{nom}/retrait-direct")
async def retirer_sans_agent(nom: str, x: RetraitDirect, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Retirer un projet dont l'agent est révoqué (ou absent). Le retrait ordinaire est l'ordre signé core.project.remove,
    exécuté par l'agent ; sans agent approuvé, aucun ordre ne se prépare et le projet restait affiché pour toujours. Rien
    n'est fait sur le serveur (aucun agent n'y écoute) : le projet quitte la console, journal, ordres et sauvegardes gardés.
    Gestionnaire de l'espace, nom tapé à l'identique, confirmation fraîche par passkey liée à ce projet."""
    from . import confirmations, cycle, equipe, journal

    p, a = await _projet(s, c, nom)
    if a is not None and a.statut == "approved":
        raise HTTPException(409, "L'agent de ce projet est actif : le retrait est l'ordre signé core.project.remove (deux appareils).")
    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    if x.nom != p.nom:
        raise HTTPException(422, {"champ": "nom", "message": "le nom tapé ne correspond pas au nom technique du projet"})
    pk = await confirmations.verifier(s, c, x.confirmation, "projet.retrait", p.id)
    p.retire_le = maintenant()
    await journal.inscrire(
        s, c.espace_id, "projet.retire", {"projet": p.nom, "par": c.utilisateur.id, "passkey": pk.id, "agent": a.id if a else None, "sans_agent": True}
    )
    await s.commit()
    return {"ok": True, "nom": p.nom}


class SaisieLibelle(BaseModel):
    libelle: str


@r.put("/projets/{nom}/libelle")
async def regler_libelle(nom: str, x: SaisieLibelle, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Nom affiché du projet. Ce n'est qu'un libellé de la console : rien ne change sur le serveur ni pour l'agent (le
    nom technique, celui du manifeste, reste fixe), d'où une simple écriture réservée aux gestionnaires de l'espace,
    inscrite au journal, sans ordre signé."""
    from . import cycle, equipe, journal

    p, _ = await _projet(s, c, nom)
    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    v = " ".join(x.libelle.split())
    if not 1 <= len(v) <= 80 or any(ord(ch) < 32 or ord(ch) == 127 for ch in x.libelle):
        raise HTTPException(422, {"champ": "libelle", "message": "de 1 à 80 caractères, sans caractère de contrôle"})
    avant = p.libelle or p.nom
    if v != avant:
        p.libelle = v
        await journal.inscrire(s, c.espace_id, "projet.libelle", {"projet": p.nom, "avant": avant, "apres": v, "par": c.utilisateur.id})
        await s.commit()
    return {"nom": p.nom, "libelle": p.libelle or p.nom}
