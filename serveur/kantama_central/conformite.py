"""Rapport de conformité (lot K, docs/protocole-central-agent.md §49, décisions D241 et suivantes) — Entreprise.

Un rapport `kantama/conformite/v1` sur une période, pour un auditeur, en JSON et en page imprimable (le JSON y est
joint tel quel). Il ne contient que des FAITS tirés des données, chacun avec ses preuves, jamais un « score » :

  - les ordres de la période (octets exacts, signatures des passkeys, reçus et résultats signés par l'agent) et le nom
    de qui les a signés ;
  - les gels et politiques (ordres signés de la période, politique annoncée par chaque agent à la génération) ;
  - les dérives et leur traitement (avis signés par l'agent, tels quels ; dernière attestation signée de chaque agent) ;
  - les accès (membres, passkeys, authentification unique, SCIM) et les événements correspondants du journal ;
  - les essais de restauration (résultats ou avis signés par l'agent).

Le central n'a pas de clé à lui (il est aveugle) : le rapport n'est pas « signé par Kantama ». Il est VÉRIFIABLE HORS
LIGNE : le segment du journal chaîné de la période (et son ancre), chaque preuve signée par un agent (Ed25519) ou par une
passkey (défi WebAuthn = octets de l'ordre), et chaque constat recalculé à partir des preuves jointes. Son SHA-256 est
inscrit au journal chaîné à la génération (`conformite.rapport`). Aucun secret : ni jeton, ni secret client, ni valeur de
variable (le central n'en a pas), ni adresse e-mail.
"""

from __future__ import annotations

import html
import json
import time
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import derive, formules, journal
from .auth import Courant, courant
from .crypto import b64, identifiant, json_canonique, maintenant, sha256
from .db import session
from .modeles import Agent, Derive, Espace, Evenement, FournisseurSso, JetonScim, Ordre, Passkey, Projet, RapportConformite, Role, Sauvegarde, Utilisateur

r = APIRouter(prefix="/v1", tags=["conformité"])

FORMAT = "kantama/conformite/v1"
PERIODE_MAX = 366 * 86400
CHAMPS_APPROBATION = ("credential_id", "authenticator_data", "client_data_json", "signature")
TYPES_ACCES = ("membre.", "invitation.", "passkey.", "sso.", "scim.", "codes_secours.", "agent.confiance", "revue_acces.", "urgence.")
SOURCE_INVENTAIRE = "annoncé par l'agent dans son inventaire (non signé)"


def _signe(x: dict | None) -> dict | None:
    if not isinstance(x, dict) or not x.get("octets") or not x.get("signature"):
        return None
    return {"octets": x["octets"], "signature": x["signature"], "sha256": x.get("sha256")}


def _date(at: int | None) -> str:
    return "—" if not at else datetime.fromtimestamp(at, UTC).strftime("%Y-%m-%d %H:%M UTC")


def empreinte(rapport: dict) -> str:
    return sha256(json_canonique({k: v for k, v in rapport.items() if k != "empreinte"})).hex()


def _declarations(p: Projet) -> list[dict]:
    return [a for a in (p.actions or []) if isinstance(a, dict)]


# ── Constats (recalculés à l'identique par le vérificateur) ───────────────────
def constat_ordres(ordres: list[dict]) -> dict:
    par = {}
    for o in ordres:
        par[o["statut"]] = par.get(o["statut"], 0) + 1
    return {"total": len(ordres), "par_statut": dict(sorted(par.items()))}


def constat_preuves_agent(ordres: list[dict]) -> dict:
    return {"recus_signes": sum(1 for o in ordres if o.get("recu")), "resultats_signes": sum(1 for o in ordres if o.get("resultat"))}


def constat_membres(membres: list[dict]) -> dict:
    actifs = [m for m in membres if m["etat"] == "actif"]
    sans = sorted(m["nom"] for m in actifs if m["passkeys"] < 2)
    return {"actifs": len(actifs), "avec_deux_passkeys": len(actifs) - len(sans), "moins_de_deux": sans}


def constat_restaurations(essais: list[dict], declarees: list[dict]) -> dict:
    reussis = {(e["agent"], e["nom"]) for e in essais if e["statut"] == "succeeded"}
    sans = sorted(f"{d['projet']} · {d['nom']}" for d in declarees if (d["agent"], d["nom"]) not in reussis)
    return {
        "essais": len(essais),
        "reussis": sum(1 for e in essais if e["statut"] == "succeeded"),
        "echoues": sum(1 for e in essais if e["statut"] != "succeeded"),
        "declarees_sans_essai_reussi": sans,
    }


def constat_derives(liste: list[dict]) -> dict:
    closes = {"order": 0, "accepted": 0, "observed": 0}
    for d in liste:
        if d["etat"] == "close" and d.get("resolution") in closes:
            closes[d["resolution"]] += 1
    return {
        "constatees": len(liste),
        "closes_par_ordre": closes["order"],
        "acceptees": closes["accepted"],
        "revenues": closes["observed"],
        "ouvertes": sum(1 for d in liste if d["etat"] == "ouverte"),
        "pannes": sum(1 for d in liste if d["gravite"] == "outage"),
    }


def constat_urgences(ordres: list[dict]) -> dict:
    """Lot L : ordres d'urgence de la période (lus dans leurs octets signés) et leur revue après coup."""
    import base64

    def urgence(o: dict) -> bool:
        try:
            return isinstance(json.loads(base64.urlsafe_b64decode(o["octets"] + "=" * (-len(o["octets"]) % 4))).get("emergency"), dict)
        except (ValueError, TypeError, KeyError):
            return False

    u = [o for o in ordres if o.get("octets") and urgence(o)]
    return {
        "ordres_urgence": len(u),
        "executes": sum(1 for o in u if o["statut"] == "succeeded"),
        "revus": sum(1 for o in u if o.get("urgence_revue")),
        "non_revus": sum(1 for o in u if not o.get("urgence_revue") and o["statut"] in ("succeeded", "failed", "refused", "expired", "abandoned")),
    }


def constat_gels(ordres: list[dict]) -> dict:
    return {
        "ordres_gel": sum(1 for o in ordres if o["action"].startswith("core.freeze.") and o["statut"] == "succeeded"),
        "ordres_politique": sum(1 for o in ordres if o["action"].startswith("core.policy.") and o["statut"] == "succeeded"),
    }


# ── Construction ─────────────────────────────────────────────────────────────
async def construire(s: AsyncSession, e: Espace, debut: int, fin: int, par: Utilisateur, rid: str) -> dict:
    t = maintenant()
    d = formules.droits(e)
    # Journal : le segment de la période, ancré sur l'événement qui le précède.
    evs = (await s.execute(select(Evenement).where(Evenement.espace_id == e.id, Evenement.at >= debut, Evenement.at <= fin).order_by(Evenement.seq))).scalars().all()
    tete = (await s.execute(select(Evenement).where(Evenement.espace_id == e.id).order_by(Evenement.seq.desc()).limit(1))).scalar_one_or_none()
    segment = [{"seq": x.seq, "type": x.type, "at": x.at, "data": x.donnees, "precedente": x.precedente.hex(), "empreinte": x.empreinte.hex()} for x in evs]
    intact = True
    for i, x in enumerate(evs):
        if journal.calculer(x.precedente, x.seq, x.type, x.at, x.donnees) != x.empreinte or (i and (x.seq != evs[i - 1].seq + 1 or x.precedente != evs[i - 1].empreinte)):
            intact = False
    par_sha: dict[str, int] = {}
    for x in evs:
        if isinstance(x.donnees, dict) and isinstance(x.donnees.get("avis_sha256"), str):
            par_sha[x.donnees["avis_sha256"]] = x.seq

    agents = (await s.execute(select(Agent).where(Agent.espace_id == e.id).order_by(Agent.cree_le))).scalars().all()
    projets = (await s.execute(select(Projet).where(Projet.espace_id == e.id).order_by(Projet.nom))).scalars().all()
    projet_de = {p.agent_id: p for p in projets if p.agent_id}
    empreintes = {a.id: a.empreinte for a in agents}

    # Ordres de la période et leurs signataires.
    lignes_o = (await s.execute(select(Ordre).where(Ordre.espace_id == e.id, Ordre.cree_le >= debut, Ordre.cree_le <= fin).order_by(Ordre.cree_le))).scalars().all()
    ordres = []
    for o in lignes_o:
        approbations = o.approbations or (o.enveloppe or {}).get("approvals") or []
        ordres.append(
            {
                "id": o.id,
                "agent": empreintes.get(o.agent_id),
                "action": o.action,
                "projet": o.projet,
                "env": o.env,
                "statut": o.statut,
                "cree_le": o.cree_le,
                "octets": o.octets or (o.enveloppe or {}).get("order"),
                "octets_sha256": o.octets_sha256,
                "approbations": [
                    {**{k: a.get(k) for k in CHAMPS_APPROBATION}, "nom": a.get("nom"), "libelle": a.get("libelle"), "at": a.get("at")} for a in approbations
                ],
                "recu": _signe(o.recu),
                "resultat": _signe(o.resultat),
                # Lot L : revue après coup d'un ordre d'urgence (qui, quand, ce qu'il a relu) ; null sinon.
                "urgence_revue": {k: (o.urgence_revue or {}).get(k) for k in ("nom", "at", "commentaire", "signataire")} if o.urgence_revue else None,
            }
        )

    # Gels et politiques : ordres signés de la période (ci-dessus) et politique annoncée par chaque agent.
    politiques = []
    for a in agents:
        if a.statut != "approved":
            continue
        pol = (a.inventaire or {}).get("policy")
        politiques.append(
            {
                "agent": a.empreinte,
                "projet": (projet_de.get(a.id).nom if projet_de.get(a.id) else None),
                "applique": isinstance(pol, dict),
                "sha256": (pol or {}).get("sha256") if isinstance(pol, dict) else None,
                "gels": [{k: g.get(k) for k in ("env", "until", "reason", "set_by_order")} for g in ((pol or {}).get("freezes") or []) if isinstance(g, dict)],
                "plages": (pol or {}).get("windows") or [] if isinstance(pol, dict) else [],
                "regles": (pol or {}).get("rules") or [] if isinstance(pol, dict) else [],
                "annonce_le": a.inventaire_le,
                "source": SOURCE_INVENTAIRE,
            }
        )

    # Dérives qui recouvrent la période, avec leurs avis signés ; dernière attestation signée de chaque agent.
    lignes_d = (
        (
            await s.execute(
                select(Derive)
                .where(Derive.espace_id == e.id, Derive.ouverte_le <= fin, (Derive.close_le.is_(None)) | (Derive.close_le >= debut))
                .order_by(Derive.ouverte_le)
            )
        )
        .scalars()
        .all()
    )
    derives = [
        {
            "id": x.id,
            "agent": empreintes.get(x.agent_id),
            "projet": x.projet,
            "cle": x.cle,
            "sujet": x.sujet,
            "controle": x.controle,
            "gravite": x.gravite,
            "detail": x.detail,
            "depuis": x.depuis,
            "ouverte_le": x.ouverte_le,
            "etat": "close" if x.etat == "close" and (x.close_le or 0) <= fin else "ouverte",
            "close_le": x.close_le if x.etat == "close" and (x.close_le or 0) <= fin else None,
            "resolution": x.resolution if x.etat == "close" and (x.close_le or 0) <= fin else None,
            "ordre_id": x.ordre_id if x.etat == "close" and (x.close_le or 0) <= fin else None,
            "avis": [
                {"octets": v["octets"], "signature": v["signature"], "sha256": v.get("sha256"), "status": v.get("status"), "journal_seq": par_sha.get(v.get("sha256"))}
                for v in (x.avis or [])
                if isinstance(v, dict) and v.get("octets")
            ],
        }
        for x in lignes_d
    ]
    attestations = []
    for a in agents:
        att = derive.attestation(a) if a.statut == "approved" else None
        if att and att.get("verifiee"):
            attestations.append({"agent": a.empreinte, "octets": att["octets"], "signature": att["signature"]})

    # Accès : membres, passkeys, SSO, SCIM (jamais de secret ni d'adresse e-mail).
    utilisateurs = (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == e.id).order_by(Utilisateur.cree_le))).scalars().all()
    pks = (await s.execute(select(Passkey).where(Passkey.utilisateur_id.in_([u.id for u in utilisateurs] or [""])).order_by(Passkey.rang))).scalars().all()
    roles = (await s.execute(select(Role).where(Role.espace_id == e.id))).scalars().all()
    actives = lambda u: [p for p in pks if p.utilisateur_id == u.id and p.suspendue_le is None and p.en_attente_le is None]  # noqa: E731
    membres = [
        {
            "id": u.id,
            "nom": u.nom,
            "role": u.role_espace,
            "etat": u.etat if not u.suspendu_le else "suspendu",
            "cree_le": u.cree_le,
            "approuve_le": u.approuve_le,
            "retire_le": u.retire_le,
            "sso": u.sso_sub is not None,
            "scim": u.scim_le is not None,
            "passkeys": len(actives(u)),
            "roles": {x.env: x.role for x in roles if x.utilisateur_id == u.id},
        }
        for u in utilisateurs
    ]
    sso = await s.get(FournisseurSso, e.id)
    scim = await s.get(JetonScim, e.id)
    acces = {
        "membres": membres,
        "passkeys": [
            {
                "passkey": p.id[:16],
                "membre": p.utilisateur_id,
                "libelle": p.libelle,
                "cree_le": p.cree_le,
                "utilise_le": p.utilise_le,
                "suspendue": p.suspendue_le is not None,
                "en_attente": p.en_attente_le is not None,
            }
            for p in pks
        ],
        "sso": None
        if sso is None
        else {
            "nom": sso.nom,
            "emetteur": sso.emetteur,
            "actif": sso.actif,
            "obligatoire": sso.obligatoire,
            "provisionnement": sso.provisionnement,
            "teste_le": sso.teste_le,
        },
        "scim": None if scim is None else {"jeton_actif": True, "cree_le": scim.cree_le, "utilise_le": scim.utilise_le},
        "evenements": [x.seq for x in evs if x.type.startswith(TYPES_ACCES)],
    }

    # Essais de restauration de la période (résultats d'ordres ou avis du planning, signés par l'agent).
    lignes_s = (
        (
            await s.execute(
                select(Sauvegarde).where(Sauvegarde.espace_id == e.id, Sauvegarde.sorte == "essai", Sauvegarde.at >= debut, Sauvegarde.at <= fin).order_by(Sauvegarde.at)
            )
        )
        .scalars()
        .all()
    )
    essais = [
        {
            "agent": empreintes.get(x.agent_id),
            "projet": x.projet,
            "nom": x.nom,
            "env": x.env,
            "at": x.at,
            "statut": x.statut,
            "raison": x.raison,
            "declenchement": x.declenchement,
            "ordre_id": x.ordre_id,
            "preuve_sha256": x.preuve_sha256,
            "preuve": x.preuve if isinstance(x.preuve, dict) and x.preuve.get("octets") else None,
        }
        for x in lignes_s
    ]
    declarees = []
    for a in agents:
        if a.statut != "approved":
            continue
        for b in (a.inventaire or {}).get("backups") or []:
            if isinstance(b, dict) and b.get("name"):
                declarees.append(
                    {"agent": a.empreinte, "projet": projet_de.get(a.id).nom if projet_de.get(a.id) else "", "nom": str(b["name"])[:32], "env": b.get("env")}
                )

    # Deux signataires en production : ce que déclare chaque agent (niveau, membres exigés, règle de sa politique).
    production = []
    for p in projets:
        if p.retire_le is not None or not p.agent_id:
            continue
        a = next((x for x in agents if x.id == p.agent_id), None)
        regles = ((a.inventaire or {}).get("policy") or {}).get("rules") or [] if a else []
        for env in [x for x in (p.environnements or []) if x.startswith("prod")]:
            actions = []
            for dcl in _declarations(p):
                if dcl.get("environments") and env not in dcl["environments"]:
                    continue
                niveau = (dcl.get("levels") or {}).get(env) or dcl.get("level") or "single"
                membres_req = int((dcl.get("signers") or {}).get(env) or 1)
                politique_req = max(
                    [int(x.get("min_signers") or 0) for x in regles if isinstance(x, dict) and x.get("env") == env and x.get("action") == dcl["id"]] or [0]
                )
                actions.append({"action": dcl["id"], "passkeys": 2 if niveau == "double" else 1, "membres": max(membres_req, politique_req, 1)})
            production.append({"projet": p.nom, "env": env, "actions": actions, "source": SOURCE_INVENTAIRE})

    c_ordres, c_agent = constat_ordres(ordres), constat_preuves_agent(ordres)
    c_membres, c_restau = constat_membres(membres), constat_restaurations(essais, declarees)
    c_derives, c_gels = constat_derives(derives), constat_gels(ordres)
    # Lot L : revue des accès (campagnes de la période, rapports confirmés par passkey) et ordres d'urgence.
    from . import revue_acces

    campagnes = await revue_acces.pour_conformite(s, e.id, debut, fin)
    c_revue, c_urgences = revue_acces.constat(campagnes), constat_urgences(ordres)
    deux = sum(1 for x in production for a_ in x["actions"] if a_["passkeys"] >= 2 or a_["membres"] >= 2)
    total_prod = sum(len(x["actions"]) for x in production)
    constats = [
        {
            "id": "ordres",
            "texte": f"{c_ordres['total']} ordre(s) préparé(s) dans la période ; "
            + ", ".join(f"{n} {STATUTS.get(k, k)}" for k, n in c_ordres["par_statut"].items())
            + ".",
            "valeur": c_ordres,
            "preuves": "ordres",
        },
        {
            "id": "preuves_agent",
            "texte": f"{c_agent['recus_signes']} reçu(s) et {c_agent['resultats_signes']} résultat(s) signés par un agent.",
            "valeur": c_agent,
            "preuves": "ordres",
        },
        {
            "id": "production_deux_signataires",
            "texte": f"En production, {deux} action(s) sur {total_prod} exigent au moins deux passkeys ou deux membres (déclaration des agents).",
            "valeur": {"actions": total_prod, "deux_signataires": deux},
            "preuves": "production",
        },
        {
            "id": "membres_deux_passkeys",
            "texte": f"{c_membres['avec_deux_passkeys']} membre(s) actif(s) sur {c_membres['actifs']} ont au moins deux passkeys"
            + (f" ; moins de deux : {', '.join(c_membres['moins_de_deux'])}." if c_membres["moins_de_deux"] else "."),
            "valeur": c_membres,
            "preuves": "acces",
        },
        {
            "id": "restaurations",
            "texte": f"{c_restau['essais']} essai(s) de restauration dans la période, {c_restau['reussis']} réussi(s), {c_restau['echoues']} en échec"
            + (f" ; sans essai réussi : {', '.join(c_restau['declarees_sans_essai_reussi'])}." if c_restau["declarees_sans_essai_reussi"] else "."),
            "valeur": c_restau,
            "preuves": "sauvegardes",
        },
        {
            "id": "gels_politiques",
            "texte": f"{c_gels['ordres_gel']} ordre(s) de gel et {c_gels['ordres_politique']} ordre(s) de politique exécutés dans la période.",
            "valeur": c_gels,
            "preuves": "ordres",
        },
        {
            "id": "derives",
            "texte": f"{c_derives['constatees']} dérive(s) constatée(s) par les agents : {c_derives['closes_par_ordre']} close(s) par un ordre signé, "
            f"{c_derives['acceptees']} acceptée(s), {c_derives['revenues']} revenue(s) à l'état signé, {c_derives['ouvertes']} ouverte(s) à la fin de la période.",
            "valeur": c_derives,
            "preuves": "derives",
        },
        {
            "id": "revue_acces",
            "texte": (
                f"{c_revue['campagnes']} campagne(s) de revue des accès dans la période, {c_revue['closes']} close(s) par un rapport confirmé par passkey : "
                f"{c_revue['elements_revus']} accès revu(s), dont {c_revue['retires']} retiré(s) ; {c_revue['non_revus_a_echeance']} non revu(s) à l'échéance"
                + (f" ; {c_revue['en_retard']} campagne(s) en retard." if c_revue["en_retard"] else ".")
                if c_revue["campagnes"]
                else "Aucune campagne de revue des accès dans la période."
            ),
            "valeur": c_revue,
            "preuves": "revue_acces",
        },
        {
            "id": "acces_urgence",
            "texte": f"{c_urgences['ordres_urgence']} ordre(s) d'urgence dans la période, {c_urgences['executes']} exécuté(s) ; "
            f"{c_urgences['revus']} revu(s) après coup, {c_urgences['non_revus']} terminé(s) sans revue.",
            "valeur": c_urgences,
            "preuves": "ordres",
        },
        {
            "id": "retention",
            "texte": f"Activité gardée {d.retention_journaux_j} jours (formule {d.libelle}) ; segment du journal de la période "
            + ("intact." if intact else "ROMPU (voir la vérification)."),
            "valeur": {"activite_j": d.retention_journaux_j, "segment_intact": intact},
            "preuves": "journal",
        },
    ]
    rapport = {
        "format": FORMAT,
        "id": rid,
        "genere_le": t,
        "genere_par": {"id": par.id, "nom": par.nom},
        "periode": {"debut": debut, "fin": fin},
        "espace": {"slug": e.slug, "nom": e.nom, "formule": e.formule, "retention_j": d.retention_journaux_j},
        "journal": {
            "algorithme": "empreinte = SHA-256(precedente || 0x00 || JSON canonique {seq, type, at, data})",
            "ancre": None if not evs else {"seq": evs[0].seq - 1, "empreinte": evs[0].precedente.hex()},
            "tete_a_la_generation": None if tete is None else {"seq": tete.seq, "empreinte": tete.empreinte.hex()},
            "evenements": segment,
        },
        "agents": [{"id": a.id, "empreinte": a.empreinte, "cle_publique": b64(a.cle_publique), "hote": a.hote, "statut": a.statut} for a in agents],
        "ordres": ordres,
        "gels_politiques": {"politiques": politiques},
        "derives": {"liste": derives, "attestations": attestations},
        "acces": acces,
        "sauvegardes": {"essais": essais, "declarees": declarees},
        "revue_acces": {"campagnes": campagnes, "domaine": "kantama/revue-acces/v1"},
        "production": production,
        "constats": constats,
    }
    rapport["empreinte"] = empreinte(rapport)
    return rapport


# ── Page imprimable ──────────────────────────────────────────────────────────
STYLE = """
:root{--encre:#16181d;--doux:#5b6170;--trait:#d9dce3;--fond:#fff}
*{box-sizing:border-box}
body{margin:0;background:var(--fond);color:var(--encre);font:13px/1.5 "IBM Plex Sans",system-ui,sans-serif}
main{max-width:980px;margin:0 auto;padding:32px 24px}
h1{font-size:22px;margin:0 0 4px}
h2{font-size:15px;margin:28px 0 8px;padding-bottom:4px;border-bottom:1px solid var(--trait)}
.meta,.note{color:var(--doux)}.note{font-size:12px}
.m{font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:12px;word-break:break-all}
table{width:100%;border-collapse:collapse;margin:6px 0}
th,td{text-align:left;vertical-align:top;padding:5px 8px;border-bottom:1px solid var(--trait)}
th{font-weight:600;color:var(--doux);font-size:12px}
@media print{main{padding:0}h2{break-after:avoid}tr{break-inside:avoid}}
"""
TRAITEMENTS = {"order": "close par un ordre signé", "accepted": "acceptée (ordre signé)", "observed": "revenue à l'état signé"}
STATUTS = {
    "succeeded": "exécuté",
    "failed": "en échec",
    "refused": "refusé par l'agent",
    "accepted": "accepté par l'agent",
    "sent": "transmis",
    "waiting": "en attente de l'agent",
    "draft": "jamais signé",
    "expired": "expiré",
    "abandoned": "abandonné",
    "scheduled": "planifié",
    "cancelled": "annulé",
}


def _e(x) -> str:
    return html.escape("—" if x is None or x == "" else str(x))


def _ligne(*cellules: str, mono: tuple[int, ...] = ()) -> str:
    return "<tr>" + "".join(f"<td class='m'>{c}</td>" if i in mono else f"<td>{c}</td>" for i, c in enumerate(cellules)) + "</tr>"


def _tableau(entetes: tuple[str, ...], lignes: list[str]) -> str:
    return "<table><tr>" + "".join(f"<th>{h}</th>" for h in entetes) + "</tr>" + "".join(lignes) + "</table>"


def _statut(k: str) -> str:
    return STATUTS.get(k, k)


def _signataires(o: dict) -> str:
    return ", ".join(a.get("nom") or (a.get("credential_id") or "")[:12] for a in o["approbations"]) or "—"


def _sso(sso: dict | None) -> str:
    if not sso:
        return "non configurée"
    return sso["nom"] + (" · active" if sso["actif"] else " · inactive") + (" · obligatoire" if sso["obligatoire"] else "")


def en_html(rapport: dict) -> str:
    """La page imprimable : les faits du rapport, et le JSON exact joint (le vérificateur sait le relire ici)."""
    p, e_ = rapport["periode"], rapport["espace"]
    w = []
    w.append("<!doctype html><html lang='fr'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>")
    w.append(f"<title>Rapport de conformité · {_e(e_['nom'])}</title><style>{STYLE}</style></head><body><main>")
    w.append(f"<h1>Rapport de conformité</h1><p class='meta'>{_e(e_['nom'])} · du {_date(p['debut'])} au {_date(p['fin'])}")
    w.append(f" · généré le {_date(rapport['genere_le'])} par {_e(rapport['genere_par']['nom'])}</p>")
    w.append(f"<p class='meta'>Empreinte du rapport : <span class='m'>{_e(rapport['empreinte'])}</span> (inscrite au journal chaîné de l'espace).</p>")
    w.append("<h2>Constats</h2>")
    w.append(_tableau(("Contrôle", "Constat"), [_ligne(_e(c["id"]), _e(c["texte"]), mono=(0,)) for c in rapport["constats"]]))
    w.append("<p class='note'>Chaque constat est recalculé par le vérificateur à partir des preuves jointes ; aucun n'est une note ni un score.</p>")
    w.append(f"<h2>Ordres de la période ({len(rapport['ordres'])})</h2>")
    lignes = [
        _ligne(_date(o["cree_le"]), _e(o["action"]), f"{_e(o['projet'])} · {_e(o['env'])}", _e(_statut(o["statut"])), _e(_signataires(o)), mono=(1,))
        for o in rapport["ordres"]
    ]
    w.append(_tableau(("Date", "Action", "Projet · env.", "Statut", "Signé par"), lignes))
    w.append("<h2>Gels et politiques</h2>")
    lignes = []
    for x in rapport["gels_politiques"]["politiques"]:
        gels = "; ".join(f"{g.get('env')} jusqu'au {_date(g.get('until'))}" for g in x["gels"]) if x["applique"] else "agent sans politique"
        lignes.append(_ligne(_e(x["agent"]), _e(x["projet"]), _e(gels or "aucun"), f"{len(x['plages'])} plage(s) · {len(x['regles'])} règle(s)", mono=(0,)))
    w.append(_tableau(("Agent", "Projet", "Gels", "Plages · règles"), lignes))
    w.append(f"<p class='note'>Politique {_e(SOURCE_INVENTAIRE)} à la génération ; les ordres de gel et de politique sont dans la liste des ordres.</p>")
    d = rapport["derives"]
    w.append(f"<h2>Dérives ({len(d['liste'])})</h2>")
    lignes = []
    for x in d["liste"]:
        traitement = TRAITEMENTS.get(x["resolution"], "ouverte") + (f" · {x['ordre_id']}" if x.get("ordre_id") else "")
        lignes.append(_ligne(_date(x["depuis"]), _e(x["projet"]), f"{_e(x['sujet'])} · {_e(x['controle'])}", _e(x["detail"]), _e(traitement), mono=(2,)))
    w.append(_tableau(("Depuis", "Projet", "Sujet", "Constat de l'agent", "Traitement"), lignes))
    w.append(f"<p class='note'>{len(d['attestations'])} attestation(s) signée(s) du dernier passage de chaque agent jointe(s).</p>")
    a = rapport["acces"]
    w.append("<h2>Accès</h2>")
    lignes = [
        _ligne(_e(m["nom"]), _e(m["role"]), _e(m["etat"]), str(m["passkeys"]), _e(("SSO" if m["sso"] else "passkey") + (" · SCIM" if m["scim"] else "")))
        for m in a["membres"]
    ]
    w.append(_tableau(("Membre", "Rôle", "État", "Passkeys", "Entrée"), lignes))
    w.append(f"<p>Authentification unique : {_e(_sso(a['sso']))}. SCIM : {_e('jeton actif' if a['scim'] else 'aucun jeton')}. ")
    w.append(f"{len(a['evenements'])} événement(s) d'accès au journal de la période.</p>")
    rv = (rapport.get("revue_acces") or {}).get("campagnes") or []
    w.append(f"<h2>Revue des accès ({len(rv)})</h2>")
    lignes = [
        _ligne(
            _date(x["ouverte_le"]),
            _e("close" if x["statut"] == "close" else "en retard" if x.get("en_retard_le") else "en cours"),
            _e(
                f"{x['resume'].get('confirmes', 0)} confirmé(s) · {x['resume'].get('retires', 0)} retiré(s)"
                + f" · {x['resume'].get('non_revus_a_echeance', 0)} non revu(s) à l'échéance"
            ),
            _e(f"{x['close_par']} · passkey « {(x.get('confirmation') or {}).get('libelle', '')} »" if x["statut"] == "close" else "—"),
        )
        for x in rv
    ]
    w.append(_tableau(("Ouverte le", "État", "Décisions", "Close par"), lignes))
    w.append("<p class='note'>Chaque rapport de revue clos est joint (octets exacts) avec la signature de la passkey du gestionnaire sur son empreinte.</p>")
    s_ = rapport["sauvegardes"]
    w.append(f"<h2>Essais de restauration ({len(s_['essais'])})</h2>")
    lignes = [
        _ligne(_date(x["at"]), f"{_e(x['projet'])} · {_e(x['nom'])}", _e(x["statut"]), _e("ordre " + x["ordre_id"] if x["ordre_id"] else "planning de l'agent"))
        for x in s_["essais"]
    ]
    w.append(_tableau(("Date", "Projet · sauvegarde", "Statut", "Déclenché par"), lignes))
    j = rapport["journal"]
    w.append(f"<h2>Journal chaîné</h2><p>{len(j['evenements'])} événement(s) de la période")
    if j["ancre"]:
        w.append(f", ancrés sur l'événement {j['ancre']['seq']} (<span class='m'>{_e(j['ancre']['empreinte'][:16])}…</span>)")
    w.append(".</p><h2>Vérifier ce rapport</h2><p>Le JSON exact du rapport est joint à cette page. Le vérificateur publié dans la documentation")
    w.append(" de Kantama (Python, sans dépendance, sans réseau) recalcule la chaîne du journal, chaque signature des agents et des passkeys, et chaque constat.</p>")
    corps = json.dumps(rapport, ensure_ascii=False).replace("</", "<\\/")
    w.append(f"<script type='application/json' id='kantama-conformite'>{corps}</script></main></body></html>")
    return "".join(w)


# ── Routes ───────────────────────────────────────────────────────────────────
def _refus_formule(d: formules.Droits) -> HTTPException:
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "conformite",
            "formule": d.nom,
            "requis": "entreprise",
            "message": f"Le rapport de conformité fait partie d'Entreprise (formule actuelle : {d.libelle}).",
        },
    )


def _vue(x: RapportConformite) -> dict:
    return {"id": x.id, "debut": x.debut, "fin": x.fin, "cree_le": x.cree_le, "cree_par": x.cree_par_nom, "sha256": x.sha256, "taille": x.taille, "resume": x.resume}


class Generation(BaseModel):
    debut: int
    fin: int


@r.get("/conformite")
async def lister(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await s.get(Espace, c.espace_id)
    d = formules.droits(e)
    lignes = (await s.execute(select(RapportConformite).where(RapportConformite.espace_id == c.espace_id).order_by(RapportConformite.cree_le.desc()))).scalars().all()
    return {"droit": d.conformite, "formule": d.nom, "periode_max_s": PERIODE_MAX, "retention_j": d.retention_journaux_j, "rapports": [_vue(x) for x in lignes]}


@r.post("/conformite/rapports", status_code=201)
async def generer(g: Generation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await s.get(Espace, c.espace_id)
    d = formules.droits(e)
    if not d.conformite:
        raise _refus_formule(d)
    t = maintenant()
    if g.fin <= g.debut or g.fin - g.debut > PERIODE_MAX or g.fin > t + 3600 or g.debut < 0:
        raise HTTPException(422, {"champ": "periode", "message": "Période : une fin après le début, 366 jours au plus, pas dans l'avenir."})
    rid = identifiant("cnf")
    rapport = await construire(s, e, g.debut, min(g.fin, t), c.utilisateur, rid)
    octets = json.dumps(rapport, ensure_ascii=False, separators=(",", ":")).encode()
    resume = {x["id"]: x["valeur"] for x in rapport["constats"]}
    ligne = RapportConformite(
        id=rid,
        espace_id=c.espace_id,
        debut=g.debut,
        fin=min(g.fin, t),
        cree_le=t,
        cree_par=c.utilisateur.id,
        cree_par_nom=c.utilisateur.nom,
        octets=octets.decode(),
        sha256=sha256(octets).hex(),
        taille=len(octets),
        resume=resume,
    )
    s.add(ligne)
    await journal.inscrire(
        s,
        c.espace_id,
        "conformite.rapport",
        {
            "rapport": rid,
            "debut": ligne.debut,
            "fin": ligne.fin,
            "sha256": ligne.sha256,
            "empreinte": rapport["empreinte"],
            "par": c.utilisateur.id,
            "nom": c.utilisateur.nom,
        },
    )
    return _vue(ligne)


@r.get("/conformite/rapports/{rid}")
async def telecharger(rid: str, format: str = "json", c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Un rapport déjà généré se relit toujours, quelle que soit la formule (rien n'est retiré)."""
    x = await s.get(RapportConformite, rid)
    if x is None or x.espace_id != c.espace_id:
        raise HTTPException(404, "Rapport inconnu.")
    e = await s.get(Espace, c.espace_id)
    jour = time.strftime("%Y-%m-%d", time.gmtime(x.cree_le))
    nom = f"kantama-conformite-{e.slug}-{jour}-{x.id}"
    if format == "json":
        return Response(
            x.octets.encode(), media_type="application/json", headers={"Content-Disposition": f'attachment; filename="{nom}.json"', "Cache-Control": "no-store"}
        )
    if format == "html":
        return Response(
            en_html(json.loads(x.octets)),
            media_type="text/html; charset=utf-8",
            headers={
                "Content-Disposition": f'inline; filename="{nom}.html"',
                "Cache-Control": "no-store",
                "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
            },
        )
    raise HTTPException(422, "format : json ou html.")
