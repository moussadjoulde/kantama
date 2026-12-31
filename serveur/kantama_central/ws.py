"""Canal WebSocket ouvert PAR l'agent (connexion sortante : aucun port entrant sur le serveur)."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import secrets
import time

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from sqlalchemy import func, select, update

from . import (
    analyses_securite,
    bases,
    budgets,
    compose,
    connecteurs,
    derive,
    diagnostics,
    dns,
    fichiers,
    formules,
    fumee,
    hors_ligne,
    interrupteurs,
    journal,
    notifications,
    observation,
    propositions_git,
    sauvegardes,
    securite,
    suivi,
    surveillance,
    taches,
    urgence,
    webhooks,
)
from .config import reglages
from .connexions import inventaires, registre
from .crypto import (
    DOMAINE_AVIS,
    DOMAINE_CLE_CHIFFREMENT,
    DOMAINE_CONNEXION,
    DOMAINE_RECU,
    DOMAINE_RESULTAT,
    b64,
    de64,
    empreinte_agent,
    maintenant,
    message,
    sha256,
    verifier_agent,
)
from .db import fabrique
from .modeles import Agent, Espace, Evenement, LigneExecution, LotVariables, Ordre, Projet, Variable
from .relais import message_ordre

r = APIRouter()
log = logging.getLogger("kantama.ws")
TAILLE_MAX = 256 * 1024
# Planche v8 (C:agents, « Délai des battements ») : écart entre deux battements reçus, mesuré par l'horloge
# du central seule (aucune horloge d'agent n'entre dans le calcul). En mémoire : [[à (s), écart (ms)], …].
BATTEMENTS: dict[str, list[list[int]]] = {}
_DERNIER_BATTEMENT: dict[str, float] = {}


async def _authentifier(ws: WebSocket) -> Agent | None:
    nonce = secrets.token_bytes(32)
    await ws.send_json({"type": "challenge", "nonce": b64(nonce)})
    try:
        brut = await asyncio.wait_for(ws.receive_text(), timeout=10)
        m = json.loads(brut)
        assert m.get("type") == "auth"
        signature = de64(str(m["signature"]))
    except Exception:
        await ws.close(4401, "authentification attendue")
        return None
    async with fabrique()() as s:
        a = await s.get(Agent, str(m.get("agent_id", "")))
        if a is None or not verifier_agent(a.cle_publique, signature, message(DOMAINE_CONNEXION, nonce)):
            await ws.close(4401, "preuve invalide")
            return None
        if a.statut != "approved":
            await ws.close(4403, f"agent {a.statut}")
            return None
        if isinstance(m.get("version"), str):
            a.version = m["version"][:32]
        # Back-office V2 : version minimale d'agent exigée par l'exploitant (vide : aucune). Un agent plus ancien est
        # refusé avec un message clair, inscrit au journal de son espace ; il ne reçoit plus rien jusqu'à sa mise à jour.
        from . import plateforme

        minimale = (await plateforme.lire(s)).get("agent_version_min") or ""
        if not plateforme.version_suffisante(a.version, minimale):
            await journal.inscrire(s, a.espace_id, "agent.version_refusee", {"agent": a.id, "version": a.version, "minimale": minimale})
            await s.commit()
            await ws.close(4426, f"agent trop ancien ({a.version[:20]}) : version {minimale} au moins exigee")
            return None
        a.dernier_signe = maintenant()
        await journal.inscrire(s, a.espace_id, "agent.connecte", {"agent": a.id, "version": a.version})
        await s.commit()
        return a


def _confiance(t: object) -> dict | None:
    """Résumé de la liste de confiance annoncé par l'agent (lot B), borné : identifiants tronqués, membres."""
    if not isinstance(t, dict):
        return None
    cles = [
        {"id": str(k.get("id", ""))[:16], "member": str(k.get("member") or "")[:32], "label": str(k.get("label", ""))[:64], "rp_id": str(k.get("rp_id") or "")[:253]}
        for k in (t.get("keys") or [])[:200]
        if isinstance(k, dict)
    ]
    membres = [
        {"id": str(x.get("id", ""))[:32], "name": str(x.get("name", ""))[:64], "sign": [str(e)[:32] for e in (x.get("sign") or [])[:32] if isinstance(e, str)]}
        for x in (t.get("members") or [])[:200]
        if isinstance(x, dict)
    ]
    # Lot E : domaines personnalisés acceptés par l'agent (core.rp.add exécuté), avec leurs origines exactes.
    rps = [
        {"rp_id": str(x.get("rp_id", ""))[:253], "origins": [str(o)[:300] for o in (x.get("origins") or [])[:4] if isinstance(o, str)]}
        for x in (t.get("relying_parties") or [])[:20]
        if isinstance(x, dict)
    ]
    return {"keys": cles, "members": membres, "relying_parties": rps}


def _politique(p: object) -> dict | None:
    """Lot I : ce que l'agent annonce de sa politique, borné (informatif : l'agent seul l'applique)."""
    if not isinstance(p, dict):
        return None
    liste = lambda k, n: [x for x in p.get(k) or [] if isinstance(x, dict)][:n] if isinstance(p.get(k), list) else []  # noqa: E731
    ouvert = p.get("open") if isinstance(p.get("open"), dict) else {}
    return {
        "version": p.get("version") if isinstance(p.get("version"), int) else None,
        "sha256": str(p.get("sha256") or "")[:64],
        "clock": p["clock"] if isinstance(p.get("clock"), int) else None,
        "unreadable": p.get("unreadable") is True,
        "timezone": str(p.get("timezone") or "UTC")[:64],
        "freezes": liste("freezes", 50),
        "windows": liste("windows", 56),
        "rules": liste("rules", 200),
        "set_at": p.get("set_at") if isinstance(p.get("set_at"), int) else None,
        "set_by_order": str(p.get("set_by_order") or "")[:64] or None,
        "open": {
            str(k)[:32]: [i for i in v if isinstance(i, list) and len(i) == 2 and all(isinstance(x, int) for x in i)][:200]
            for k, v in list(ouvert.items())[:20]
            if isinstance(v, list)
        },
        "open_horizon": p.get("open_horizon") if isinstance(p.get("open_horizon"), list) and len(p["open_horizon"]) == 2 else None,
        "summary": {str(k)[:32]: str(v)[:300] for k, v in list((p.get("summary") if isinstance(p.get("summary"), dict) else {}).items())[:20]},
        # Lot L (§50) : l'agent connaît l'accès d'urgence (emergency_v) ; la section qu'il applique, bornée.
        **({"emergency_v": 1} if p.get("emergency_v") == 1 else {}),
        **({"emergency": _section_urgence(p["emergency"])} if isinstance(p.get("emergency"), dict) else {}),
    }


def _section_urgence(u: dict) -> dict:
    """Lot L : la section emergency annoncée (informative : l'agent seul l'applique)."""
    chaines = lambda k, n: [str(x)[:96] for x in u.get(k)][:n] if isinstance(u.get(k), list) else None  # noqa: E731
    entier = lambda k: u[k] if isinstance(u.get(k), int) and not isinstance(u.get(k), bool) else 0  # noqa: E731
    s = {"envs": chaines("envs", 32) or [], "signers": entier("signers"), "delay": entier("delay"), "duration": entier("duration"), "bypass": chaines("bypass", 3) or []}
    for k, n in (("members", 20), ("actions", 50)):
        if chaines(k, n) is not None:
            s[k] = chaines(k, n)
    return s


def _procedures(x: object) -> list | None:
    """Lot J : procédures déclarées, annoncées par l'agent avec leur empreinte (informatif : l'agent revérifie tout)."""
    if not isinstance(x, list):
        return None
    sortie = []
    for p in x[:50]:
        if not isinstance(p, dict) or not isinstance(p.get("id"), str):
            continue
        etapes = [
            {"action": str(e.get("action", ""))[:96], "params": e["params"] if isinstance(e.get("params"), dict) and len(json.dumps(e["params"])) <= 4096 else {}}
            for e in (p.get("steps") if isinstance(p.get("steps"), list) else [])[:10]
            if isinstance(e, dict)
        ]
        sortie.append(
            {
                "id": p["id"][:48],
                "label": str(p.get("label") or p["id"])[:120],
                "description": str(p.get("description") or "")[:500] or None,
                "environments": [str(e)[:32] for e in (p.get("environments") if isinstance(p.get("environments"), list) else [])][:20],
                "sha256": str(p.get("sha256") or "")[:64],
                "steps": etapes,
            }
        )
    return sortie


def _file_planifies(x: object) -> dict | None:
    """Lot J : la file des ordres planifiés de l'agent (informatif) ; absente : agent d'avant le lot J."""
    if not isinstance(x, dict):
        return None
    ordres = [o for o in (x.get("orders") if isinstance(x.get("orders"), list) else []) if isinstance(o, dict)][:200]
    return {
        "window_max": x.get("window_max") if isinstance(x.get("window_max"), int) else None,
        "orders": [{k: o.get(k) for k in ("order_id", "action", "env", "procedure", "not_before", "expires_at", "received_at")} for o in ordres],
    }


def _decouverte(x: object) -> dict | None:
    """Étape 3 : ce que l'agent a découvert sur le serveur, borné (texte du manifeste proposé : 64 Kio au plus)."""
    if not isinstance(x, dict):
        return None

    def court(v: object, n: int) -> str:
        return str(v)[:n] if isinstance(v, (str, int)) else ""

    non_suivis = [s for s in (x.get("untracked") if isinstance(x.get("untracked"), list) else []) if isinstance(s, dict)][:200]
    prop = x.get("proposal") if isinstance(x.get("proposal"), dict) else None
    return {
        "at": x.get("at") if isinstance(x.get("at"), int) else None,
        "error": court(x.get("error"), 500) or None,
        "projects": x.get("projects") if isinstance(x.get("projects"), int) else None,
        "other_projects": [court(p, 100) for p in (x.get("other_projects") if isinstance(x.get("other_projects"), list) else [])][:100],
        "untracked": [
            {
                "projet": court(s.get("projet"), 100),
                "service": court(s.get("service"), 100),
                "image": court(s.get("image"), 300),
                "etat": court(s.get("etat"), 40),
                "construit": s.get("construit") is True,
                "postgres": s.get("postgres") is True,
            }
            for s in non_suivis
        ],
        "proposal": {
            "compose_projet": court(prop.get("compose_projet"), 100),
            "services": [court(s, 100) for s in (prop.get("services") if isinstance(prop.get("services"), list) else [])][:200],
            "backups": [court(s, 40) for s in (prop.get("backups") if isinstance(prop.get("backups"), list) else [])][:50],
            "source": prop.get("source") is True,
            "yaml": court(prop.get("yaml"), 65536),
        }
        if prop
        else None,
    }


async def _inventaire(agent: Agent, m: dict) -> None:
    services = m.get("services") if isinstance(m.get("services"), list) else []
    manifeste = m.get("manifest") if isinstance(m.get("manifest"), dict) else None
    async with fabrique()() as s:
        a = await s.get(Agent, agent.id)
        deploiements = m.get("deployments") if isinstance(m.get("deployments"), list) else []
        previsus = m.get("previews") if isinstance(m.get("previews"), list) else []
        variables = m.get("variables") if isinstance(m.get("variables"), list) else []
        backups = m.get("backups") if isinstance(m.get("backups"), list) else []
        # Lot 6 : état des plateformes lu par l'agent (jamais un jeton : seul le NOM de sa variable).
        plateformes = connecteurs.nettoyer(m.get("connectors"))
        a.inventaire = {
            "services": services[:200],
            "manifest": manifeste,
            "deployments": [d for d in deploiements if isinstance(d, dict)][:100],
            "previews": [d for d in previsus if isinstance(d, dict)][:50],
            # Lot 5 : fichiers de variables (noms, versions, révision, chemin) — l'agent n'y met aucune valeur.
            "variables": [d for d in variables if isinstance(d, dict)][:400],
            # Lot 5 : sauvegardes déclarées, copies gardées sur le serveur, derniers essais (métadonnées).
            "backups": [d for d in backups if isinstance(d, dict)][:50],
            "connectors": plateformes,
            # Écrans fidèles : carte du projet (machine, fichiers compose, conteneurs) et état (pause, retrait).
            "topology": m.get("topology") if isinstance(m.get("topology"), dict) else None,
            "project_state": m.get("project_state") if isinstance(m.get("project_state"), dict) else None,
            # Lot D : espace résilié sur l'agent (core.space.close appliqué), informatif.
            "space_state": {k: (m["space_state"] or {}).get(k) for k in ("closed", "closed_at", "closed_by_order", "reopened_at")}
            if isinstance(m.get("space_state"), dict)
            else None,
            # Équipe (lot B) : ce que la liste de confiance de l'agent contient (informatif, non signé).
            "trust": _confiance(m.get("trust")),
            # Lot G : l'agent connaît les ordres en différé (validité maximale qu'il accepte, en secondes).
            "deferred_max": m["deferred_max"] if isinstance(m.get("deferred_max"), int) and 0 < m["deferred_max"] <= 31 * 86400 else None,
            # Lot I : politique de l'agent (gels, plages, règles), reflétée pour l'affichage ; absente : agent ancien.
            "policy": _politique(m.get("policy")),
            # Lot J : procédures déclarées (empreintes) et file des ordres planifiés ; absentes : agent ancien.
            "procedures": _procedures(m.get("procedures")),
            "schedule": _file_planifies(m.get("schedule")),
            # Étape 3 : services Docker observés non déclarés et kantama.yaml proposé (aucune valeur de variable) ; absent :
            # agent ancien ou première lecture pas encore faite.
            "decouverte": _decouverte(m.get("decouverte")),
            # SecureCode : analyse de sécurité déclarée chez l'agent (planning, en cours) ; absente : agent ancien ou non déclarée.
            "security_scan": analyses_securite.etat_propre(m.get("security_scan")),
            # Assistant de diagnostic : déclaré chez l'agent (clé réglée, quota) ; absent : agent ancien ou non déclaré.
            "assistant": diagnostics.etat_propre(m.get("assistant")),
            # Tests de fumée déclarés chez l'agent (noms des vérifications) ; absent : agent ancien ou non déclarés.
            "smoke": fumee.etat_propre(m.get("smoke")),
            # Lot K : surveillance de la dérive (référence, dérives ouvertes, attestation signée du dernier passage) et
            # inventaire des images (analyse des vulnérabilités par un outil local, s'il y en a un) ; absents : agent ancien.
            "drift": derive.inventaire_propre(m.get("drift")),
            # Déploiement compose : clone de travail, commits proposés (annoncés par l'agent), historique ; absent : agent
            # sans bloc source (ou d'avant ce lot).
            "source": compose.source_propre(m.get("source")),
            "images": derive.images_propres(m.get("images")),
            # Lot N3 : interrupteurs déclarés et leur état lu par l'agent ; absent : agent ancien ou aucun interrupteur.
            "switches": interrupteurs.propres(m.get("switches")),
            # Lot N6 : bases lisibles en lecture seule (sans mot de passe) ; absent : agent ancien ou aucune base.
            "databases": bases.propres(m.get("databases")),
            # Lot N8 : fichiers de configuration (taille, empreinte, date ; jamais le contenu) ; absent : agent ancien ou aucun.
            "config_files": fichiers.propres(m.get("config_files")),
        }
        a.inventaire_le = a.dernier_signe = maintenant()
        if manifeste and isinstance(manifeste.get("project"), str):
            nom = manifeste["project"][:64]
            p = (await s.execute(select(Projet).where(Projet.espace_id == a.espace_id, Projet.nom == nom))).scalar_one_or_none()
            if p is None:
                from .crypto import identifiant

                # Formules (§36) : un projet NOUVEAU au-delà de la formule est gardé « en attente » (rien n'est
                # perdu : inventaire et manifeste continuent d'être tenus), sans compter ni prendre d'ordre préparé.
                plein = not await formules.place_pour_projet(s, a.espace_id)
                p = Projet(id=identifiant("prj"), espace_id=a.espace_id, nom=nom, maj_le=maintenant(), en_attente_le=maintenant() if plein else None)
                s.add(p)
                if plein:
                    d = formules.droits(await s.get(Espace, a.espace_id))
                    await journal.inscrire(s, a.espace_id, "projet.en_attente", {"projet": nom, "agent": a.id, "formule": d.nom, "limite": d.projets})
            elif p.en_attente_le is not None and p.retire_le is None and await formules.place_pour_projet(s, a.espace_id):
                p.en_attente_le = None  # une place s'est libérée (projet retiré, agent révoqué, formule supérieure)
                await journal.inscrire(s, a.espace_id, "projet.admis", {"projet": nom, "agent": a.id})
            if p.retire_le is not None and p.agent_id != a.id and not (isinstance(m.get("project_state"), dict) and m["project_state"].get("removed") is True):
                # Projet retiré de la console sans agent (agent révoqué) puis annoncé par un NOUVEL agent : il revient,
                # comme un projet nouveau (soumis à la formule). Un retrait signé reste, lui, tenu par l'agent qui l'a fait.
                plein = not await formules.place_pour_projet(s, a.espace_id)
                p.retire_le, p.en_attente_le = None, maintenant() if plein else None
                await journal.inscrire(s, a.espace_id, "projet.repris", {"projet": nom, "agent": a.id})
            p.agent_id, p.manifeste_sha256 = a.id, str(manifeste.get("sha256", ""))[:64]
            p.actions = _declarations(manifeste)
            if isinstance(manifeste.get("label"), str) and manifeste["label"]:
                p.libelle = manifeste["label"][:120]
            if isinstance(manifeste.get("environments"), list):
                p.environnements = [str(x)[:32] for x in manifeste["environments"]][:20]
            p.maj_le = maintenant()
            etat = m.get("project_state") if isinstance(m.get("project_state"), dict) else {}
            p.en_pause = etat.get("paused") is True
            if etat.get("removed") is True and p.retire_le is None:
                p.retire_le = maintenant()
            # Lot 5 : tâches planifiées déclarées (bloc jobs), surveillées par leurs signaux.
            effets: surveillance.Effets = []
            await taches.synchroniser(s, effets, a, nom, manifeste.get("jobs") if isinstance(manifeste.get("jobs"), list) else [])
            # Lot 6 : historique des coûts lus par les API de facturation.
            await connecteurs.synchroniser_couts(s, a.espace_id, nom, plateformes)
            # Lot M (§51) : un coût relevé réévalue aussitôt les budgets de l'espace (seuils, alertes).
            await budgets.evaluer_espace(s, effets, a.espace_id, maintenant())
            await s.commit()
            # Après le commit : une page qui relit sur ce signal lit bien le nouvel inventaire.
            inventaires.signaler(a.espace_id, a.id, nom)
            webhooks.notifier(effets)
            return
        await s.commit()
        inventaires.signaler(a.espace_id, a.id, None)


def _declarations(manifeste: dict) -> list:
    """Déclarations complètes (lot 2) ; à défaut, les seuls identifiants (agent du lot 1).
    Elles servent à AFFICHER et à préparer : l'agent revérifie tout contre son propre manifeste."""
    decl = manifeste.get("declarations")
    if isinstance(decl, list) and decl:
        propres = [d for d in decl if isinstance(d, dict) and isinstance(d.get("id"), str)][:200]
        if len(json.dumps(propres)) <= 128 * 1024:
            return propres
    ids = manifeste.get("actions") if isinstance(manifeste.get("actions"), list) else []
    return [str(x)[:96] for x in ids][:200]


async def _cle(agent: Agent, m: dict) -> None:
    """Lot 5 : annonce de la clé publique de chiffrement. Gardée telle quelle (octets + signature), pour
    que la console la revérifie elle-même ; refusée si la signature ou son contenu ne tiennent pas."""
    try:
        octets = de64(str(m["key"]))
        signature = de64(str(m["signature"]))
        c = json.loads(octets)
        assert isinstance(c, dict) and len(octets) <= 1024
        publique = de64(str(c["public_key"]))
    except Exception:
        return
    async with fabrique()() as s:
        a = await s.get(Agent, agent.id)
        if not verifier_agent(a.cle_publique, signature, message(DOMAINE_CLE_CHIFFREMENT, octets)):
            await journal.inscrire(s, a.espace_id, "agent.cle_signature_invalide", {"agent": a.id})
            await s.commit()
            return
        if (
            c.get("v") != 1
            or c.get("agent") != a.empreinte
            or empreinte_agent(a.cle_publique) != a.empreinte
            or len(publique) != 65
            or publique[0] != 4
            or c.get("key_id") != sha256(publique)[:8].hex()
        ):
            await journal.inscrire(s, a.espace_id, "agent.cle_incoherente", {"agent": a.id})
            await s.commit()
            return
        precedente = (a.cle_chiffrement or {}).get("key_id")
        if precedente == c["key_id"] and (a.cle_chiffrement or {}).get("octets") == m["key"]:
            return
        a.cle_chiffrement = {"octets": m["key"], "signature": m["signature"], "key_id": c["key_id"], "alg": c.get("alg"), "at": maintenant()}
        await journal.inscrire(s, a.espace_id, "agent.cle_chiffrement", {"agent": a.id, "key_id": c["key_id"], "precedente": precedente})
        await s.commit()


async def _variables_appliquees(s, o: Ordre, r_: dict) -> dict:
    """Lot 5 : un lot appliqué (résultat signé « succeeded ») met à jour les variables mémorisées :
    version + 1 et dernier chiffré pour chaque « set », ligne retirée pour chaque « unset »."""
    lot = await s.get(LotVariables, o.id)
    if lot is None or lot.applique_le is not None:
        return {}
    t = maintenant()
    for ch in json.loads(de64(lot.octets)).get("changes") or []:
        existante = (
            await s.execute(
                select(Variable).where(
                    Variable.espace_id == o.espace_id, Variable.projet == o.projet, Variable.env == o.env, Variable.service == lot.service, Variable.nom == ch["name"]
                )
            )
        ).scalar_one_or_none()
        if ch.get("op") == "unset":
            if existante is not None:
                await s.delete(existante)
            continue
        if existante is None:
            existante = Variable(espace_id=o.espace_id, projet=o.projet, env=o.env, service=lot.service, nom=ch["name"], version=0)
            s.add(existante)
        existante.version += 1
        existante.chiffre, existante.key_id, existante.maj_le, existante.maj_par, existante.ordre_id = ch["value"], lot.key_id, t, lot.cree_par, o.id
    lot.applique_le = t
    return {"service": lot.service, "revision": r_.get("revision"), "set": r_.get("set") or [], "unset": r_.get("unset") or [], "effect": r_.get("effect")}


async def _recu(agent: Agent, m: dict) -> None:
    """Vérifie la signature Ed25519 du reçu avant de l'inscrire : le central ne fabrique pas de reçu."""
    try:
        octets = de64(str(m["receipt"]))
        signature = de64(str(m["signature"]))
        r_ = json.loads(octets)
    except Exception:
        return
    async with fabrique()() as s:
        a = await s.get(Agent, agent.id)
        if not verifier_agent(a.cle_publique, signature, message(DOMAINE_RECU, octets)):
            await journal.inscrire(s, a.espace_id, "recu.signature_invalide", {"agent": a.id})
            await s.commit()
            return
        o = await s.get(Ordre, str(r_.get("order_id", "")))
        if o is None or o.agent_id != a.id or r_.get("order_sha256") != o.octets_sha256 or r_.get("agent") != a.empreinte:
            await journal.inscrire(s, a.espace_id, "recu.incoherent", {"agent": a.id, "ordre": str(r_.get("order_id", ""))[:64]})
            await s.commit()
            return
        # Lot J : « scheduled » = ordre planifié gardé par l'agent, exécuté à son heure signée.
        statut = r_.get("status") if r_.get("status") in ("accepted", "scheduled") else "refused"
        if (o.hors_ligne or {}).get("recu"):
            # Lot G : déjà appliqué par fichier (rapport signé remonté) ; le refus de l'agent (« déjà exécuté ») est
            # inscrit, l'issue de l'ordre reste celle de l'application hors ligne.
            await journal.inscrire(
                s, a.espace_id, "ordre.recu_agent", {"ordre": o.id, "agent": a.id, "status": statut, "reason": r_.get("reason"), "recu_sha256": sha256(octets).hex()}
            )
            await s.commit()
            return
        if o.statut not in ("succeeded", "failed"):  # un reçu tardif n'efface jamais un résultat d'exécution
            o.statut = statut
        # Lot L : un ordre d'urgence accepté porte, signées par l'agent, les règles de sa politique qu'il franchit.
        marque = r_.get("emergency") if isinstance(r_.get("emergency"), dict) else None
        o.recu = {
            "octets": m["receipt"],
            "signature": m["signature"],
            "status": statut,
            "reason": r_.get("reason"),
            "at": r_.get("at"),
            "sha256": sha256(octets).hex(),
            **({"urgence": {"bypassed": [str(x)[:16] for x in marque.get("bypassed") or []][:3]}} if marque else {}),
        }
        await journal.inscrire(
            s,
            a.espace_id,
            "ordre.recu_agent",
            {
                "ordre": o.id,
                "agent": a.id,
                "status": statut,
                "reason": r_.get("reason"),
                "recu_sha256": sha256(octets).hex(),
                **({"urgence": o.recu["urgence"]} if marque else {}),
            },
        )
        effets_urgence: surveillance.Effets = []
        await urgence.apres_recu(s, effets_urgence, o, statut, r_)
        await s.commit()
        webhooks.notifier(effets_urgence)


LIGNES_MAX_PAR_ORDRE = 5000
EN_EXECUTION = ("accepted", "sent", "waiting", "scheduled")  # lot J : un ordre planifié reçoit son déroulé à son heure


async def _execution(agent: Agent, m: dict) -> None:
    """Une ligne du déroulé (non signée, informative) : gardée si l'ordre est bien celui de cet agent."""
    ordre_id = str(m.get("order_id", ""))[:64]
    async with fabrique()() as s:
        o = await s.get(Ordre, ordre_id)
        if o is None or o.agent_id != agent.id or o.statut not in EN_EXECUTION:
            return
        n = (await s.execute(select(func.count()).select_from(LigneExecution).where(LigneExecution.ordre_id == o.id))).scalar_one()
        if n >= LIGNES_MAX_PAR_ORDRE:
            return
        seq = m.get("seq") if isinstance(m.get("seq"), int) else n + 1
        if (
            isinstance(m.get("seq"), int)
            and (await s.execute(select(LigneExecution.id).where(LigneExecution.ordre_id == o.id, LigneExecution.seq == seq).limit(1))).scalar_one_or_none()
        ):
            return  # lot H : ligne déjà reçue (rejouée par la file d'envoi)
        at = m.get("at") if isinstance(m.get("at"), int) else maintenant() * 1000
        s.add(LigneExecution(espace_id=o.espace_id, ordre_id=o.id, seq=seq, at=at, etape=str(m.get("step", ""))[:24], texte=str(m.get("line", ""))[:4000]))
        await s.commit()


def maj_agent_propre(b) -> dict | None:
    """Bilan de core.agent.update, réduit aux champs attendus et bornés."""
    if not isinstance(b, dict):
        return None
    sortie = {k: str(b[k])[:300] for k in ("from", "to", "sha256", "binary", "previous") if isinstance(b.get(k), str) and b.get(k)}
    sortie["download"] = b.get("download") is True
    return sortie


async def _resultat(agent: Agent, m: dict) -> None:
    """Fin d'exécution : le central vérifie la signature Ed25519 de l'agent avant de l'inscrire."""
    try:
        octets = de64(str(m["result"]))
        signature = de64(str(m["signature"]))
        r_ = json.loads(octets)
    except Exception:
        return
    async with fabrique()() as s:
        a = await s.get(Agent, agent.id)
        if not verifier_agent(a.cle_publique, signature, message(DOMAINE_RESULTAT, octets)):
            await journal.inscrire(s, a.espace_id, "resultat.signature_invalide", {"agent": a.id})
            await s.commit()
            return
        o = await s.get(Ordre, str(r_.get("order_id", "")))
        if o is None or o.agent_id != a.id or r_.get("order_sha256") != o.octets_sha256 or r_.get("agent") != a.empreinte:
            await journal.inscrire(s, a.espace_id, "resultat.incoherent", {"agent": a.id, "ordre": str(r_.get("order_id", ""))[:64]})
            await s.commit()
            return
        if (o.resultat or {}).get("sha256") == sha256(octets).hex():
            return  # lot H : le même résultat signé, rejoué par la file d'envoi après une coupure : déjà inscrit
        # Lot J : « cancelled » = ordre planifié annulé par un ordre signé avant son heure (jamais exécuté).
        statut = r_.get("status") if r_.get("status") in ("succeeded", "cancelled") else "failed"
        o.statut = statut
        o.resultat = {
            "octets": m["result"],
            "signature": m["signature"],
            "status": statut,
            "reason": r_.get("reason"),
            "commit": r_.get("commit"),
            "image": r_.get("image"),
            "image_id": r_.get("image_id"),
            "branch": r_.get("branch"),
            "host": r_.get("host"),
            "expires_at": r_.get("expires_at"),
            # Lot 4 (action métier, redémarrage) : où, quoi, et comment cela s'est terminé.
            "target": r_.get("target"),
            "command": r_.get("command"),
            "exit_code": r_.get("exit_code"),
            "duration_ms": r_.get("duration_ms"),
            "lines": r_.get("lines"),
            "started_at": r_.get("started_at"),
            "finished_at": r_.get("finished_at"),
            # Lot 5 (core.secrets.apply) : des noms, jamais une valeur.
            "service": r_.get("service"),
            "revision": r_.get("revision"),
            "set": r_.get("set"),
            "unset": r_.get("unset"),
            "file": r_.get("file"),
            "effect": r_.get("effect"),
            # Lot 5 (core.backup.*) : métadonnées de la sauvegarde ou de l'essai, jamais son contenu.
            "backup": sauvegardes.bilan_propre(r_.get("backup")) or None,
            # Lot 6 (core.<fournisseur>.*) : connecteur, cible et réponse du fournisseur ; jamais de jeton.
            "connector": connecteurs.bilan_propre(r_.get("connector")),
            # Lot J : procédure et résultat de chaque étape (dans l'ordre signé) ; heure signée d'un ordre planifié.
            "procedure": str(r_.get("procedure") or "")[:48] or None,
            "steps": _etapes_resultat(r_.get("steps")),
            "not_before": r_.get("not_before") if isinstance(r_.get("not_before"), int) else None,
            # Lot L : exécuté en urgence (signé par l'agent).
            "urgence": bool(isinstance(r_.get("emergency"), dict)),
            # Déploiement compose : commit, commit précédent, services, santé, gestes après déploiement, phase atteinte.
            "compose": compose.bilan_propre(r_.get("compose")),
            # Lot N3 : interrupteur basculé (état voulu, relu avant et après par l'agent).
            "switch": interrupteurs.bilan_propre(r_.get("switch")),
            # Lot N8 : fichier de configuration (empreintes avant, voulue, après ; test ; rechargement ; ancien remis).
            "config": fichiers.bilan_propre(r_.get("config")),
            # core.agent.update : versions, empreinte signée du binaire, chemins (ancien binaire gardé).
            "agent_update": maj_agent_propre(r_.get("agent_update")),
            "sha256": sha256(octets).hex(),
        }
        variables = await _variables_appliquees(s, o, r_) if o.action == "core.secrets.apply" and statut == "succeeded" else {}
        await journal.inscrire(
            s,
            a.espace_id,
            "ordre.execute",
            {
                "ordre": o.id,
                "agent": a.id,
                "action": o.action,
                "projet": o.projet,
                "env": o.env,
                "status": statut,
                "reason": r_.get("reason"),
                "commit": r_.get("commit"),
                "image_id": r_.get("image_id"),
                **({"branch": r_.get("branch"), "host": r_.get("host")} if r_.get("branch") else {}),
                "exit_code": r_.get("exit_code"),
                **({"variables": variables} if variables else {}),
                **({"sauvegarde": o.resultat["backup"]["name"]} if (o.resultat.get("backup") or {}).get("name") else {}),
                # Lot 6 : quel connecteur, quelle cible, ce que le fournisseur a répondu (jamais de jeton).
                **({"connecteur": o.resultat["connector"]} if o.resultat.get("connector") else {}),
                # Lot G : exécuté hors ligne, par fichier (signé par l'agent dans le résultat), à sa vraie date.
                **({"via": "fichier", "execute_le": r_.get("finished_at")} if r_.get("via") == "file" else {}),
                # Lot J : étapes d'une procédure (rang, action, statut) ; heure signée d'un ordre planifié.
                **({"etapes": [{"step": x["step"], "action": x["action"], "status": x["status"]} for x in o.resultat["steps"]]} if o.resultat.get("steps") else {}),
                **({"planifie_a": o.resultat["not_before"]} if o.resultat.get("not_before") else {}),
                # Déploiement compose : services reconstruits, commit d'avant, jusqu'où l'agent est allé.
                **(
                    {"services": o.resultat["compose"]["services"], "precedent": o.resultat["compose"]["previous"], "phase": o.resultat["compose"]["phase"]}
                    if o.resultat.get("compose")
                    else {}
                ),
                "resultat_sha256": sha256(octets).hex(),
            },
        )
        # Lot 5 : règle « exécution en échec » (ouverte sur un échec signé, close par une réussite).
        effets: surveillance.Effets = []
        if o.action in sauvegardes.ACTIONS:
            # Lot 5 : historique des sauvegardes, et règle « sauvegarde » (au lieu de la règle « exécution »).
            bilan = o.resultat.get("backup") or {}
            sorte = "sauvegarde" if o.action == "core.backup.run" else "essai"
            await sauvegardes.enregistrer(s, effets, a, o.projet, o.env, sorte, bilan, statut, r_.get("reason"), "order", o.id, o.resultat["sha256"])
        elif statut != "cancelled":
            await surveillance.execution(s, effets, a.espace_id, o.projet, o.env, o.action, statut, r_.get("reason"), o.id)
        # Tests de fumée après un déploiement compose : alerte « fumee » et retour arrière proposé (à signer), ou
        # résolution quand ils passent.
        await fumee.juger_ordre(s, effets, a, o)
        if o.resultat.get("not_before") and statut != "cancelled":
            # Lot J : un ordre planifié s'est exécuté (ou a été refusé à son heure) : les téléphones liés sont prévenus.
            notifications.apres_validation(s, a.espace_id, "planifie", o.id)
        await s.commit()
    webhooks.notifier(effets)


def _etapes_resultat(x: object) -> list | None:
    """Lot J : résultat de chaque étape d'une procédure, borné (le résultat signé complet reste dans `octets`)."""
    if not isinstance(x, list):
        return None
    champs = ("action", "status", "reason", "target", "command", "exit_code", "duration_ms", "commit", "image_id", "started_at", "finished_at")
    sortie = []
    for e in x[:10]:
        if isinstance(e, dict) and isinstance(e.get("step"), int):
            etape = {"step": e["step"], **{k: e.get(k) for k in champs if e.get(k) is not None}}
            # Déploiement compose dans une procédure (« Mettre en production ») : son bilan, tests de fumée compris.
            if isinstance(e.get("compose"), dict):
                etape["compose"] = compose.bilan_propre(e.get("compose"))
            sortie.append(etape)
    return sortie


TYPES_AVIS = {"preview.expired": "previsualisation.expiree"}


async def _avis(agent: Agent, m: dict) -> None:
    """Fait constaté par l'agent sans ordre (lot 3b : prévisualisation retirée à son échéance).
    Signé sous son propre domaine : un reçu ou un résultat ne peut pas passer pour un avis."""
    try:
        octets = de64(str(m["notice"]))
        signature = de64(str(m["signature"]))
        r_ = json.loads(octets)
        assert isinstance(r_, dict)
    except Exception:
        return
    async with fabrique()() as s:
        a = await s.get(Agent, agent.id)
        if not verifier_agent(a.cle_publique, signature, message(DOMAINE_AVIS, octets)):
            await journal.inscrire(s, a.espace_id, "avis.signature_invalide", {"agent": a.id})
            await s.commit()
            return
        empreinte = sha256(octets).hex()
        deja = await s.execute(select(Evenement.seq).where(Evenement.espace_id == a.espace_id, Evenement.donnees["avis_sha256"].astext == empreinte).limit(1))
        if deja.scalar_one_or_none() is not None:
            return  # lot H : le même avis signé, rejoué par la file d'envoi après une coupure : déjà inscrit
        if r_.get("agent") == a.empreinte and r_.get("kind") in ("backup.run", "backup.test"):
            # Lot 5 : sauvegarde ou restauration d'essai faite par le planning de l'agent, sans ordre.
            effets: surveillance.Effets = []
            if await sauvegardes.avis(s, effets, a, r_, sha256(octets).hex(), {"octets": m["notice"], "signature": m["signature"]}) is None:
                await journal.inscrire(s, a.espace_id, "avis.incoherent", {"agent": a.id, "kind": str(r_.get("kind", ""))[:32]})
            await s.commit()
            webhooks.notifier(effets)
            return
        if r_.get("agent") == a.empreinte and r_.get("kind") == "drift":
            # Lot K : dérive constatée (ou close) et signée par l'agent ; gardée telle quelle, alerte « derive ».
            effets = []
            if await derive.avis(s, effets, a, r_, str(m["notice"]), str(m["signature"]), empreinte) is None:
                await journal.inscrire(s, a.espace_id, "avis.incoherent", {"agent": a.id, "kind": "drift"})
            await s.commit()
            webhooks.notifier(effets)
            return
        type_ = TYPES_AVIS.get(r_.get("kind"))
        if type_ is None or r_.get("agent") != a.empreinte:
            await journal.inscrire(s, a.espace_id, "avis.incoherent", {"agent": a.id, "kind": str(r_.get("kind", ""))[:32]})
            await s.commit()
            return
        donnees = {k: r_.get(k) for k in ("project", "env", "service", "branch", "commit", "host", "expires_at", "at")}
        await journal.inscrire(s, a.espace_id, type_, {"agent": a.id, **donnees, "avis_sha256": sha256(octets).hex()})
        await s.commit()


# ── Lot H (§46) : file d'envoi persistante de l'agent ─────────────────────────
FILE = ("result", "notice", "execution", "probes", "certificates", "metrics", "security_report", "git_update", "diagnostic_result", "smoke_report")
ECHECS_FILE: dict[tuple[str, str, int], int] = {}  # élément qui fait échouer son traitement : écarté au 3e essai


def _numero(m: dict) -> tuple[str, int] | None:
    """Numéro d'un élément de la file d'envoi (`queue: {e, n}`) : époque de la file et rang ; None sinon."""
    q = m.get("queue")
    if not isinstance(q, dict):
        return None
    e, n = q.get("e"), q.get("n")
    if not isinstance(e, str) or not 0 < len(e) <= 32 or not isinstance(n, int) or isinstance(n, bool) or n <= 0:
        return None
    return e, n


async def _deja_traite(agent_id: str, q: tuple[str, int]) -> bool:
    """Un élément de la même époque et d'un rang déjà atteint a été traité : ignoré (rejoué après une coupure
    entre le traitement et l'accusé). Une autre époque : la file de l'agent est repartie de zéro."""
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        return a is not None and a.file_epoque == q[0] and (a.file_dernier or 0) >= q[1]


async def _noter(agent_id: str, q: tuple[str, int]) -> None:
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is not None and (a.file_epoque != q[0] or (a.file_dernier or 0) < q[1]):
            a.file_epoque, a.file_dernier = q[0], q[1]
            await s.commit()


def _etat_file(x: object) -> dict | None:
    """État de la file annoncé au battement (informatif, non signé), borné."""
    if not isinstance(x, dict):
        return None

    def entier(k: str) -> int:
        v = x.get(k)
        return v if isinstance(v, int) and not isinstance(v, bool) and 0 <= v < 2**53 else 0

    return {
        "persistent": x.get("persistent") is True,
        "pending": entier("pending"),
        "signed": entier("signed"),
        "bytes": entier("bytes"),
        "oldest": entier("oldest") or None,
        "dropped": entier("dropped"),
        "error": str(x.get("error"))[:200] if x.get("error") else None,
        "at": maintenant(),
    }


async def _traiter(agent: Agent, t: str, m: dict) -> None:
    """Éléments de la file d'envoi de l'agent (numérotés depuis le lot H, ou non pour un agent plus ancien)."""
    if t == "execution":
        await _execution(agent, m)
    elif t == "result":
        await _resultat(agent, m)
    elif t == "notice":
        await _avis(agent, m)
    elif t == "probes":  # lot 5 : mesures des sondes (informatives, non signées) ; lot H : historique d'une coupure
        await surveillance.mesures(agent.id, m)
    elif t == "certificates":  # lot 5 : relevés des certificats des domaines déclarés
        await surveillance.certificats(agent.id, m)
    elif t == "metrics":  # écrans fidèles : processeur, mémoire, requêtes (informatifs, non signés)
        await observation.mesures(agent.id, m)
    elif t == "security_report":  # SecureCode : rapport d'analyse de sécurité (lecture seule, non signé)
        await analyses_securite.recevoir(agent.id, m)
    elif t == "git_update":  # déploiement préparé à partir de Git : commit proposé (lecture seule, non signé)
        await propositions_git.recevoir(agent.id, m)
    elif t == "diagnostic_result":  # assistant de diagnostic : réponse à « Expliquer » (lecture seule, n'exécute rien)
        await diagnostics.recevoir(agent.id, m)
    elif t == "smoke_report":  # tests de fumée relancés à la demande (lecture seule, non signé)
        await fumee.recevoir_rapport(agent.id, m)


async def _rattraper(agent: Agent) -> None:
    """À la (re)connexion : transmet les ordres en attente encore valides, expire les autres."""
    async with fabrique()() as s:
        en_attente = (await s.execute(select(Ordre).where(Ordre.agent_id == agent.id, Ordre.statut == "waiting").order_by(Ordre.cree_le))).scalars().all()
        a_envoyer = []
        for o in en_attente:
            if o.expire_le <= maintenant():
                o.statut = "expired"
            else:
                a_envoyer.append((o.id, o.espace_id, o.enveloppe))
        await s.commit()
    for ordre_id, espace_id, _ in a_envoyer:
        async with fabrique()() as s:
            o = await s.get(Ordre, ordre_id)
            msg = await message_ordre(s, o)
        if not await registre.envoyer(agent.id, msg):
            break
        async with fabrique()() as s:
            # Un reçu peut déjà être arrivé : on ne passe à « sent » qu'un ordre resté « waiting ».
            await s.execute(update(Ordre).where(Ordre.id == ordre_id, Ordre.statut == "waiting").values(statut="sent", transmis_le=maintenant()))
            await journal.inscrire(s, espace_id, "ordre.transmis", {"ordre": ordre_id, "agent": agent.id})
            await s.commit()


@r.websocket("/v1/agents/connexion")
async def connexion(ws: WebSocket):
    await ws.accept()
    agent = await _authentifier(ws)
    if agent is None:
        return
    ancien = await registre.attacher(agent.id, ws)
    if ancien is not None:
        with contextlib.suppress(Exception):
            await ancien.close(4409, "remplacée par une connexion plus récente")
    # Lot H : « queue: 1 » — ce central accuse réception des éléments numérotés de la file d'envoi de l'agent.
    await ws.send_json({"type": "ready", "heartbeat": reglages().battement_s, "queue": 1})
    await _rattraper(agent)
    try:
        while True:
            brut = await ws.receive_text()
            if len(brut) > TAILLE_MAX:
                await ws.close(1009, "message trop long")
                break
            try:
                m = json.loads(brut)
            except json.JSONDecodeError:
                continue
            t = m.get("type")
            q = _numero(m) if t in FILE else None
            if q is not None:
                if await _deja_traite(agent.id, q):
                    await ws.send_json({"type": "queue_ack", "e": q[0], "n": q[1]})
                    continue
                try:
                    await _traiter(agent, t, m)
                except Exception:
                    # Élément qui fait échouer son traitement : pas d'accusé (l'agent le renverra) ; au 3e échec, il est
                    # écarté pour ne pas bloquer la file (inscrit au journal), jamais en silence.
                    cle = (agent.id, q[0], q[1])
                    ECHECS_FILE[cle] = ECHECS_FILE.get(cle, 0) + 1
                    log.exception("file d'envoi : traitement en échec (%s, %s)", t, q)
                    if ECHECS_FILE[cle] < 3:
                        await ws.close(1011, "traitement en échec, à renvoyer")
                        break
                    ECHECS_FILE.pop(cle, None)
                    async with fabrique()() as s:
                        await journal.inscrire(s, agent.espace_id, "agent.file_ecarte", {"agent": agent.id, "type": t, "rang": q[1]})
                        await s.commit()
                await _noter(agent.id, q)
                await ws.send_json({"type": "queue_ack", "e": q[0], "n": q[1]})
                continue
            if t == "heartbeat":
                maintenant_ms = time.monotonic() * 1000
                if agent.id in _DERNIER_BATTEMENT:
                    serie = BATTEMENTS.setdefault(agent.id, [])
                    serie.append([maintenant(), round(maintenant_ms - _DERNIER_BATTEMENT[agent.id])])
                    del serie[:-240]
                _DERNIER_BATTEMENT[agent.id] = maintenant_ms
                async with fabrique()() as s:
                    a = await s.get(Agent, agent.id)
                    if a is None:  # lot D : espace supprimé définitivement, l'agent n'a plus d'identité ici
                        await ws.close(4403, "agent inconnu")
                        break
                    a.dernier_signe = maintenant()
                    if (etat_file := _etat_file(m.get("queue"))) is not None:
                        a.file_etat = etat_file  # lot H : état de la file d'envoi, montré dans la console
                    await s.commit()
            elif t == "key":
                await _cle(agent, m)
            elif t == "inventory":
                await _inventaire(agent, m)
            elif t == "receipt":
                await _recu(agent, m)
            elif t in FILE:  # agent d'avant le lot H : éléments non numérotés
                await _traiter(agent, t, m)
            elif t == "offline":  # lot G : rapport signé d'un ordre appliqué par fichier pendant une coupure
                ack = await hors_ligne.rapport(agent, m)
                if ack is not None:
                    await ws.send_json(ack)
            elif t == "logs":  # écrans fidèles : réponse à une demande de journaux, relayée sans être gardée
                observation.reponse_journaux(agent.id, m)
            elif t == "observability":  # lot N2 : lecture de la pile de suivi par l'agent (informative, non signée)
                await suivi.recevoir(agent.id, m)
            elif t == "dns_report":  # lot N10 : enregistrements DNS attendus, résolus par l'agent (informatif, non signé)
                await dns.recevoir(agent.id, m)
            elif t == "host_security":  # lot N9 : sécurité de l'hôte lue par l'agent (informative, non signée)
                await securite.recevoir(agent.id, m)
            elif t == "config":  # lot N8 : réponse à une lecture de fichier de configuration, relayée sans être gardée
                fichiers.reponse(agent.id, m)
            elif t == "sql":  # lot N6 : réponse à une lecture SQL, relayée sans être gardée
                bases.reponse_sql(agent.id, m)
            elif t == "loki":  # lot N2 : réponse à une recherche Loki, relayée sans être gardée
                suivi.reponse_loki(agent.id, m)
    except WebSocketDisconnect:
        pass
    finally:
        _DERNIER_BATTEMENT.pop(agent.id, None)  # le prochain écart repart de la reconnexion
        await registre.detacher(agent.id, ws)
