"""Lot 2 : projets, préparation d'ordres par la console, approbations par passkey, flux en direct.

Parcours d'un ordre :
  1. POST /v1/ordres/preparation : le central construit les octets exacts de l'ordre (statut « draft »)
     et renvoie le défi WebAuthn = SHA-256("kantama/ordre/v1" ‖ 0x00 ‖ octets).
  2. Le navigateur AFFICHE l'ordre en le décodant depuis ces octets-là (écran de confiance), puis
     demande la passkey avec ce défi.
  3. POST /v1/ordres/{id}/approbations : le central vérifie l'assertion (pour un retour immédiat),
     l'ajoute à l'enveloppe ; au niveau atteint (1 ou 2 passkeys distinctes), il relaie l'ordre.
  4. L'agent revérifie tout contre SA liste de confiance, et renvoie un reçu signé.
"""

from __future__ import annotations

import asyncio
import json
import secrets

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import (
    budgets,
    compose,
    connecteurs,
    domaines,
    equipe,
    fichiers,
    formules,
    gardes,
    hors_ligne,
    interrupteurs,
    journal,
    notifications,
    passkeys,
    planifies,
    politiques,
    procedures,
    urgence,
)
from .auth import Courant, courant
from .connexions import inventaires, registre
from .crypto import b64, de64, identifiant, maintenant, sha256
from .db import fabrique, session
from .modeles import Agent, Alerte, Defi, Espace, Evenement, LigneExecution, LotVariables, Ordre, Passkey, Projet, SessionOuverte, Sonde, Utilisateur
from .parametres import ParametreInvalide, valider
from .relais import transmettre

r = APIRouter(prefix="/v1", tags=["ordres"])
DOMAINE_ORDRE = b"kantama/ordre/v1"
DUREE_ORDRE = 300  # protocole des ordres signés : 5 min au plus
REQUISES = {"single": 1, "double": 2}


class Preparation(BaseModel):
    projet: str = Field(max_length=64)
    env: str = Field(max_length=32)
    action: str = Field(max_length=96)
    params: dict = Field(default_factory=dict)
    # Écrans fidèles (D83) : paramètres gardés (« montant inhabituel ») que l'humain a vérifiés.
    verifie: list[str] = Field(default_factory=list, max_length=8)
    # Lot G (§45) : validité « en différé » (secondes, Entreprise, sous le plafond de l'espace) ; absent : 5 minutes.
    differe_s: int | None = Field(default=None, ge=1, le=72 * 3600)
    # Lot J (§48) : ordre planifié (Entreprise) : heure signée (secondes Unix) et fenêtre d'exécution (5 min à 1 h).
    planifie_a: int | None = None
    fenetre_s: int | None = Field(default=None, ge=300, le=3600)


class Approbation(BaseModel):
    credential: dict


def defi_ordre(octets: bytes) -> bytes:
    return sha256(DOMAINE_ORDRE + b"\x00" + octets)


def _declarations(p: Projet) -> list[dict]:
    """Compatibilité lot 1 : l'inventaire ne portait que des identifiants."""
    return [a if isinstance(a, dict) else {"id": a, "label": a, "level": "single", "params": [], "environments": []} for a in (p.actions or [])]


CHAMPS_APPROBATION = ("credential_id", "authenticator_data", "client_data_json", "signature")


def _enveloppe(o: Ordre) -> dict:
    """Ce que reçoit l'agent : les quatre champs WebAuthn de chaque approbation, rien d'autre
    (il décode strictement ; libellé et heure ne servent qu'à l'affichage)."""
    return {"order": o.octets, "approvals": [{k: a[k] for k in CHAMPS_APPROBATION} for a in o.approbations]}


async def suspendre_passkey(s: AsyncSession, pk: Passkey, t: int) -> list[str]:
    """D97 et D275 (révision du 2026-11-17) : une passkey suspendue au central n'ouvre plus rien ET ses signatures ne sont
    plus relayées. Sessions ouvertes par elle fermées ; ses signatures retirées des ordres pas encore transmis (brouillon,
    en attente de l'agent, retenu) ; un ordre qui n'a plus toutes ses signatures redevient un brouillon à signer. Rend les
    ordres touchés. Ce qui est déjà transmis à l'agent ne se rattrape pas : l'agent ne l'oublie que par core.trust.remove."""
    if pk.suspendue_le is None:
        pk.suspendue_le = t
    await s.execute(delete(SessionOuverte).where(SessionOuverte.passkey_id == pk.id))
    touches: list[str] = []
    u = await s.get(Utilisateur, pk.utilisateur_id)
    if u is None:
        return []
    ordres = (await s.execute(select(Ordre).where(Ordre.espace_id == u.espace_id, Ordre.statut.in_(("draft", "waiting", "retenu"))).with_for_update())).scalars().all()
    for o in ordres:
        restantes = [a for a in o.approbations or [] if a.get("credential_id") != pk.id]
        if len(restantes) == len(o.approbations or []):
            continue
        o.approbations = restantes
        o.enveloppe = _enveloppe(o)
        if o.statut != "draft":
            o.statut = "draft"
            await journal.inscrire(s, o.espace_id, "ordre.signature_retiree", {"ordre": o.id, "passkey": pk.id[:16], "libelle": pk.libelle})
        touches.append(o.id)
    return touches


def requises_de(o: Ordre, membres_requis: int = 1) -> int:
    """Passkeys distinctes à réunir : le niveau (1 ou 2), au moins autant que de membres distincts exigés."""
    return max(REQUISES.get(o.niveau or "single", 1), membres_requis)


def _vue_ordre(o: Ordre, passkey_courante: str | None = None, membres_requis: int = 1) -> dict:
    approbations = o.approbations or (o.enveloppe or {}).get("approvals", [])
    signataires = [a["credential_id"] for a in approbations]
    requises = requises_de(o, membres_requis)
    return {
        "signataires": [
            {
                "passkey": a["credential_id"][:16],
                "libelle": a.get("libelle"),
                "at": a.get("at"),
                "moi": a["credential_id"] == passkey_courante,
                # Équipe (lot B) : le membre qui a signé (hors des octets signés, pour l'affichage).
                "membre": a.get("membre"),
                "nom": a.get("nom"),
            }
            for a in approbations
        ],
        "membres_requis": membres_requis,
        "membres_signes": len({a.get("membre") or a["credential_id"] for a in approbations}),
        "id": o.id,
        "projet": o.projet,
        "env": o.env,
        "action": o.action,
        "statut": o.statut,
        "niveau": o.niveau,
        "requises": requises,
        "signees": len(signataires),
        "signee_par_moi": passkey_courante in signataires,
        "octets": o.octets or o.enveloppe.get("order"),
        "defi": b64(defi_ordre(de64(o.octets))) if o.octets else None,
        "cree_le": o.cree_le,
        "expire_le": o.expire_le,
        "transmis_le": o.transmis_le,
        "recu": o.recu,
        "resultat": o.resultat,
        "agent_id": o.agent_id,
        # Lot 6 : préparé par un assistant (serveur MCP), avec le nom du jeton ; null sinon.
        "assistant": o.assistant,
        # App mobile : refusé avant signature par un appareil {par, at, signale} ; null sinon.
        "refus": o.refus,
        # Lot G (§45) : validité signée d'un ordre en différé {duree_s, expire_le} ; null pour un ordre ordinaire.
        "differe": hors_ligne.validite(o) if o.octets else None,
        "telechargeable": hors_ligne.telechargeable(o) if o.octets else False,
        "hors_ligne": hors_ligne.resume(o),
        # Lot J (§48) : heure signée d'un ordre planifié {a, fin, fenetre_s} ; procédure et étapes relues dans les octets.
        "planifie": planifies.planification(o),
        "procedure": procedures.vue_dans_ordre(o),
        # Lot L (§50) : ordre d'urgence (justification, carence, fenêtre lues dans les octets ; règles franchies dites par
        # le reçu signé de l'agent ; revue après coup) ; null pour un ordre ordinaire.
        "urgence": urgence.vue(o),
    }


def niveau_en(decl: dict, env: str) -> str:
    """Niveau exigé dans `env` : `levels` (lot 5, propre à certains environnements) puis `level`."""
    niveaux = decl.get("levels") if isinstance(decl.get("levels"), dict) else {}
    n = niveaux.get(env) or decl.get("level", "single")
    return n if n in REQUISES else "double"


# D75 (révisée le 2026-11-17) : ordres qui RETIRENT des passkeys de la liste de confiance d'un agent.
RETRAITS = ("core.trust.remove", "core.member.remove", "core.rp.remove")


def niveau_retrait(a: Agent, envs: list[str], action: str, params: dict) -> str | None:
    """Niveau d'un retrait de la liste de confiance, d'après ce que l'agent annonce (inventaire `trust`) : deux passkeys
    dès qu'il en reste deux capables de gouverner l'agent (propriétaire, ou membre signataire partout) après le retrait,
    une sinon (appareil perdu, dernière passkey de gouvernance). L'agent impose la même règle lui-même ; le central la
    suit pour faire réunir le bon nombre de signatures. None : pas un retrait, ou un agent qui n'annonce pas sa liste."""
    if action not in RETRAITS:
        return None
    t = (a.inventaire or {}).get("trust") or {}
    cles = t.get("keys")
    if not isinstance(cles, list):
        return None
    membres = {m.get("id"): m for m in t.get("members") or [] if isinstance(m, dict)}

    def gouverne(k: dict) -> bool:
        m = k.get("member") or ""
        return not m or (m in membres and all(e in (membres[m].get("sign") or []) for e in envs))

    def retiree(k: dict) -> bool:
        if action == "core.trust.remove":
            return str(k.get("id", ""))[:16] == str(params.get("credential_id", ""))[:16]
        if action == "core.member.remove":
            return k.get("member") == params.get("member")
        return k.get("rp_id") == params.get("rp_id")

    restantes = sum(1 for k in cles if isinstance(k, dict) and not retiree(k) and gouverne(k))
    return "double" if restantes >= 2 else "single"


async def vue_lot(s: AsyncSession, o: Ordre) -> dict | None:
    """Lot 5 : le lot chiffré d'un ordre core.secrets.apply, pour la relecture (octets exacts)."""
    if o.action != "core.secrets.apply":
        return None
    lot = await s.get(LotVariables, o.id)
    if lot is None:
        return None
    return {"octets": lot.octets, "sha256": lot.sha256, "service": lot.service, "changements": lot.changements, "base": lot.base, "key_id": lot.key_id}


async def creer_ordre(
    s: AsyncSession,
    c: Courant,
    p: Projet,
    a: Agent,
    env: str,
    decl: dict,
    params: dict,
    assistant: dict | None = None,
    verifies: dict | None = None,
    differe_s: int | None = None,
    etapes: list[dict] | None = None,
    planifie_a: int | None = None,
    fenetre_s: int | None = None,
) -> Ordre:
    """Fixe les octets exacts de l'ordre (statut « draft ») et l'inscrit au journal.

    `assistant` (lot 6) : {"jeton", "nom"} quand l'ordre vient du serveur MCP. Les octets sont les mêmes :
    rien dans l'ordre signé ne dépend de qui l'a préparé, et l'agent n'en sait rien."""
    t = maintenant()
    # Lot D (§42) : seule la fermeture de l'espace vit au-delà de 5 minutes (agent injoignable à la résiliation).
    from .cycle import DUREE_FERMETURE, FERMER

    duree = DUREE_FERMETURE if decl["id"] == FERMER else differe_s or DUREE_ORDRE
    contenu = {
        "v": 1,
        "id": identifiant("ord", 12),
        "agent": a.empreinte,
        "project": p.nom,
        "env": env,
        "action": decl["id"],
        "params": params,
        "issued_at": t,
        "expires_at": t + duree,
        "nonce": b64(secrets.token_bytes(16)),
    }
    if etapes is not None:  # lot J : les étapes EXACTES de la procédure, dans ce qui est signé
        contenu["steps"] = etapes
    if verifies:  # la case « J'ai vérifié ce montant » fait partie de ce qui est signé
        contenu["verified"] = verifies
    if differe_s:  # lot G : la validité en différé fait partie de ce qui est signé ; l'agent l'applique
        contenu["deferred"] = True
    if planifie_a is not None:  # lot J : l'heure et la fenêtre font partie de ce qui est signé ; l'agent attend
        planifies.appliquer(contenu, planifie_a, fenetre_s or planifies.FENETRE_DEFAUT_S)
    octets = json.dumps(contenu, ensure_ascii=False, separators=(",", ":")).encode()
    o = Ordre(
        id=contenu["id"],
        espace_id=c.espace_id,
        agent_id=a.id,
        octets_sha256=sha256(octets).hex(),
        enveloppe={"order": b64(octets), "approvals": []},
        action=decl["id"],
        projet=p.nom,
        env=env,
        expire_le=contenu["expires_at"],
        statut="draft",
        cree_le=t,
        octets=b64(octets),
        niveau=niveau_retrait(a, p.environnements or [], decl["id"], params) or niveau_en(decl, env),
        approbations=[],
        prepare_par=c.utilisateur.id,
        assistant=assistant,
    )
    s.add(o)
    await journal.inscrire(
        s,
        c.espace_id,
        "ordre.prepare",
        {
            "ordre": o.id,
            "action": o.action,
            "projet": o.projet,
            "env": o.env,
            "sha256": o.octets_sha256,
            "par": c.utilisateur.id,
            **({"assistant": assistant["jeton"]} if assistant else {}),
            **({"differe_s": differe_s} if differe_s else {}),
            **({"planifie_a": planifie_a, "fin": contenu["expires_at"]} if planifie_a is not None else {}),
            **({"etapes": len(etapes)} if etapes is not None else {}),
        },
    )
    # App mobile : les téléphones liés sont prévenus après la validation (jamais le contenu de l'ordre).
    notifications.apres_validation(s, c.espace_id, "ordre", o.id)
    return o


# Lot H (§46) : ordre de départ (core.member.remove) préparé par le fournisseur d'identité, jamais signé par lui.
SCIM = "fournisseur d'identité (SCIM)"


def _branche_de_previsualisation(a: Agent, params: dict) -> None:
    """Épargne une signature inutile : la branche de production ne se prévisualise pas, et les noms
    que git interpréterait sont refusés. L'agent revérifie tout (et que le commit est sur la branche)."""
    branche = str(params.get("branch", ""))
    if branche == "HEAD" or any(c.endswith(".lock") for c in branche.split("/")):
        raise ParametreInvalide("branch", "nom de branche refusé")
    for d in (a.inventaire or {}).get("previews", []):
        if d.get("service") == params.get("service") and d.get("production_branch") == branche:
            raise ParametreInvalide("branch", "c'est la branche de production : elle se déploie depuis « Versions disponibles »")


# ── Projets ─────────────────────────────────────────────────────────────────
@r.get("/projets")
async def projets(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    # Formules (§36) : un projet en attente de place n'est pas listé ; il se lit dans GET /v1/formule.
    lignes = (
        (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.retire_le.is_(None), Projet.en_attente_le.is_(None)).order_by(Projet.nom)))
        .scalars()
        .all()
    )
    # Lot 5 : sondes (actives) et alertes non résolues, par projet.
    sondes = (
        await s.execute(select(Sonde.projet, Sonde.agent_id, Sonde.ok, Sonde.derniere, Sonde.intervalle).where(Sonde.espace_id == c.espace_id, Sonde.active.is_(True)))
    ).all()
    alertes = dict(
        (
            await s.execute(
                select(Alerte.projet, func.count()).where(Alerte.espace_id == c.espace_id, Alerte.etat.in_(("ouverte", "prise", "sommeil"))).group_by(Alerte.projet)
            )
        ).all()
    )
    t = maintenant()
    sortie = []
    for p in lignes:
        a = await s.get(Agent, p.agent_id) if p.agent_id else None
        siennes = [x for x in sondes if x.projet == p.nom and a is not None and x.agent_id == a.id and t - x.derniere <= max(3 * x.intervalle, 120)]
        sortie.append(
            {
                "nom": p.nom,
                "libelle": p.libelle or p.nom,
                "environnements": p.environnements,
                "actions": len(_declarations(p)),
                "agent": {"id": a.id, "hote": a.hote, "statut": a.statut, "dernier_signe": a.dernier_signe} if a else None,
                "maj_le": p.maj_le,
                "sondes": {"total": len(siennes), "ok": sum(1 for x in siennes if x.ok)},
                "alertes": alertes.get(p.nom, 0),
                "statut_public": bool(p.statut_public),
                "en_pause": bool(p.en_pause),
            }
        )
    return sortie


@r.get("/projets/{nom}")
async def projet(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    a = await s.get(Agent, p.agent_id) if p.agent_id else None
    from .routes_surveillance import certificats_de, sondes_de, vue_certificat, vue_sonde

    t = maintenant()
    return {
        "nom": p.nom,
        "libelle": p.libelle or p.nom,
        "environnements": p.environnements,
        "manifeste_sha256": p.manifeste_sha256,
        # Lot 5 : sondes et certificats relevés par l'agent de ce projet.
        "sondes": [vue_sonde(x, t) for x in await sondes_de(s, c.espace_id, p.nom) if a is not None and x.agent_id == a.id],
        "certificats": [vue_certificat(x, t) for x in await certificats_de(s, c.espace_id, p.nom) if a is not None and x.agent_id == a.id],
        "statut_public": bool(p.statut_public),
        "actions": _declarations(p),
        "services": (a.inventaire or {}).get("services", []) if a else [],
        "deploiements": (a.inventaire or {}).get("deployments", []) if a else [],
        "previsualisations": (a.inventaire or {}).get("previews", []) if a else [],
        # Déploiement compose : clone de travail, commits proposés par l'agent, services build, historique.
        "source": (a.inventaire or {}).get("source") if a else None,
        # Lot 6 : plateformes lues par l'agent (état, éléments, gestes proposés, coûts lus par API).
        "connecteurs": (a.inventaire or {}).get("connectors", []) if a else [],
        "inventaire_le": a.inventaire_le if a else None,
        # Écrans fidèles : carte du projet relevée par l'agent, état (pause), identifiant permanent.
        "topologie": (a.inventaire or {}).get("topology") if a else None,
        "variables": (a.inventaire or {}).get("variables", []) if a else [],
        "en_pause": bool(p.en_pause),
        "id": p.id,
        "agent": {"id": a.id, "hote": a.hote, "statut": a.statut, "empreinte": a.empreinte, "version": a.version, "dernier_signe": a.dernier_signe} if a else None,
    }


# ── Ordres ──────────────────────────────────────────────────────────────────
async def attente(s: AsyncSession, c: Courant, o: Ordre, decl: dict | None, envs_projet: list[str], cache: dict | None = None) -> dict:
    """Équipe (lot B) : « 1 sur 2 », qui peut encore signer, et si l'ordre attend MA signature (page À signer)."""
    # Lot I : une règle min_signers de la politique de l'agent exige des membres distincts en plus (l'agent tranche).
    n = await membres_requis_de(s, o, decl)
    signes = equipe.membres_de_l_ordre(o)
    passkeys_signees = [a["credential_id"] for a in o.approbations or []]
    cle = (o.env, o.action, tuple(envs_projet))
    if urgence.est_urgence(o):
        # Lot L : un ordre d'urgence se signe par des gestionnaires (et ceux que la politique de l'agent nomme).
        possibles = await urgence.signataires_possibles(s, o, envs_projet)
    elif cache is not None and cle in cache:
        possibles = cache[cle]
    else:
        possibles = await equipe.signataires_possibles(s, c.espace_id, o.env, o.action, envs_projet)
        if cache is not None:
            cache[cle] = possibles
    ouvert = o.statut == "draft" and o.expire_le > maintenant()
    restants = [u for u in possibles if not (n > 1 and u.id in signes)] if ouvert else []
    moi = next((u for u in possibles if u.id == c.utilisateur.id), None)
    attend_moi = bool(ouvert and moi is not None and c.passkey_id not in passkeys_signees and not (n > 1 and moi.id in signes))
    return {
        "membres_requis": n,
        "attend_ma_signature": attend_moi,
        "en_attente_de": [{"id": u.id, "nom": u.nom, "moi": u.id == c.utilisateur.id} for u in restants],
        "je_peux_signer": moi is not None,
    }


async def membres_requis_de(s: AsyncSession, o: Ordre, decl: dict | None) -> int:
    """Membres distincts exigés : `signers` de l'action, règle min_signers de la politique de l'agent ; lot J : pour
    une procédure, le plus grand de ses étapes."""
    if o.action == procedures.ACTION:
        return await procedures.membres_requis(s, o)
    if urgence.est_urgence(o):
        return await urgence.membres_requis(s, o, decl)
    return max(equipe.signataires_en(decl, o.env), politiques.min_signers(await s.get(Agent, o.agent_id), o.env, o.action))


async def preparer_ordre(s: AsyncSession, c: Courant, prep: Preparation, assistant: dict | None = None, interne: bool = False) -> tuple[Ordre, dict]:
    """Validation commune à la console et au serveur MCP (lot 6) : mêmes refus, mêmes octets. `interne` (lot I) :
    préparation par l'écran Politiques (politiques.py), seul chemin des ordres de gel et de politique."""
    from . import cycle

    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e) and not prep.action.startswith("core.space."):
        # Lot D (§42) : lecture seule ; seuls la fermeture et la réouverture des agents se préparent encore.
        raise cycle.refus_lecture_seule(e)
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == prep.projet))).scalar_one_or_none()
    if p is None or p.agent_id is None:
        raise HTTPException(404, "Projet inconnu ou sans agent.")
    a = await s.get(Agent, p.agent_id)
    if a.statut != "approved":
        raise HTTPException(409, "L'agent de ce projet n'est pas approuvé.")
    if p.en_attente_le is not None and not prep.action.startswith(formules.ACTIONS_LIBRES):
        # Formules (§36) : un projet arrivé au-delà de la formule n'a jamais été admis. Ce n'est pas « ce qui
        # existe déjà » : on ne lui prépare rien (sauf confiance des agents, pause et retrait du projet).
        d = formules.droits(await s.get(Espace, c.espace_id))
        raise HTTPException(
            402,
            {
                "code": "limite_formule",
                "ressource": "projets",
                "formule": d.nom,
                "limite": d.projets,
                "message": f"Le projet {p.nom} attend une place : la formule {d.libelle} compte {d.projets} projets au plus. "
                "Essayez Équipe 14 jours, ou retirez un projet.",
            },
        )
    if prep.env not in (p.environnements or []):
        raise HTTPException(422, "Environnement inconnu pour ce projet.")
    decl = next((d for d in _declarations(p) if d["id"] == prep.action), None)
    if decl is None:
        raise HTTPException(422, "Action absente de la liste fermée de ce projet.")
    if decl.get("environments") and prep.env not in decl["environments"]:
        raise HTTPException(422, f"Cette action n'est pas autorisée en {prep.env}.")
    # Équipe (lot B) : un lecteur ne prépare rien dans cet environnement ; une action à N membres distincts
    # n'est préparée que si l'espace les a (l'agent revérifie les deux).
    await equipe.exiger_preparation(s, c.utilisateur, prep.env, decl["id"])
    await equipe.controler_signataires(s, c.espace_id, decl, prep.env, p.environnements or [])
    if decl["id"].startswith(("core.freeze.", "core.policy.")) and not interne:
        # Lot I (§47) : gel et politique se préparent depuis l'écran Politiques (dates, pièce jointe, formule).
        raise HTTPException(422, "Le gel et la politique de l'agent se préparent depuis l'écran Politiques.")
    if decl["id"] == "core.drift.accept" and not interne:
        # Lot K (§49) : l'acceptation désigne des dérives et l'état observé exact ; elle se prépare depuis l'écran Dérive.
        raise HTTPException(422, "L'acceptation d'une dérive se prépare depuis l'écran Dérive du projet.")
    if decl["id"] == procedures.ACTION:
        # Lot J (§48) : une procédure porte ses étapes ; elle se prépare depuis la page Procédures du projet.
        raise HTTPException(422, "Les procédures se préparent depuis la page Procédures du projet.")
    if decl["id"] == planifies.ANNULER:
        raise HTTPException(422, "Un ordre planifié s'annule depuis son tiroir (Annuler) ou la page Planifiés.")
    if decl["id"] == urgence.OPPOSER:
        raise HTTPException(422, "L'opposition à un ordre d'urgence se prépare depuis le tiroir de cet ordre.")
    if decl["id"] == fichiers.ACTION and not interne:
        # Lot N8 (§60) : l'ordre porte l'empreinte d'un contenu joint ; il se prépare depuis la page Fichiers, avec lui.
        raise HTTPException(422, "Un fichier de configuration se modifie depuis la page Fichiers du projet, avec son contenu.")
    if decl["id"] == "core.secrets.apply":
        # Lot 5 : l'ordre porte l'empreinte d'un lot chiffré dans le navigateur ; il se prépare avec son lot.
        raise HTTPException(422, "Les variables se préparent depuis la page Variables du projet, avec leur lot chiffré.")
    try:
        params = valider(decl, prep.params)
        if decl["id"] == "core.preview.deploy":
            _branche_de_previsualisation(a, params)
        if decl["id"] in compose.ACTIONS:
            # Déploiement compose : seulement un commit annoncé par l'agent (le central n'en fabrique jamais).
            compose.controler(a.inventaire, decl["id"], prep.env, params)
        if decl["id"] == interrupteurs.ACTION:
            # Lot N3 : un interrupteur annoncé par l'agent, dans un environnement où il se bascule (l'agent revérifie).
            refus = interrupteurs.controler(a.inventaire, prep.env, params)
            if refus:
                raise ParametreInvalide(*refus)
        if decl["id"] in ("core.backup.run", "core.backup.test"):
            # Lot 5 : une sauvegarde se signe dans SON environnement (l'agent le revérifie).
            b = next((x for x in (a.inventaire or {}).get("backups") or [] if isinstance(x, dict) and x.get("name") == params.get("backup")), None)
            if b is not None and b.get("env") and b["env"] != prep.env:
                raise ParametreInvalide("backup", f"cette sauvegarde se signe en {b['env']}")
        if decl["id"] in connecteurs.ACTIONS:
            # Lot 6 : un geste se signe dans l'environnement de SON connecteur (l'agent le revérifie).
            cn = connecteurs.connecteur(a.inventaire, str(params.get("connector", "")))
            if cn is not None and cn.get("env") and cn["env"] != prep.env:
                raise ParametreInvalide("connector", f"ce connecteur se signe en {cn['env']}")
            if cn is not None and not cn.get("token_set"):
                raise ParametreInvalide("connector", f"jeton absent : saisissez la variable {cn.get('token')} du connecteur {cn.get('name')} (page Variables)")
    except ParametreInvalide as e:
        raise HTTPException(422, {"champ": e.nom, "message": f"{e.nom} : {e.raison}"}) from e
    # Écrans fidèles (D83) : garde « montant inhabituel ». Un assistant ne coche jamais à la place d'un humain.
    # Une case cochée d'avance (formulaire) entre dans les octets ; sinon l'humain coche à la relecture
    # (POST /ordres/{id}/verification), avant toute signature. Un assistant ne coche jamais.
    depasse = await gardes.depassees(s, c.espace_id, p.nom, decl, params)
    coches = [] if assistant is not None else prep.verifie
    verifies = {d["param"]: maintenant() for d in depasse if d["param"] in coches}
    if prep.differe_s is not None and prep.planifie_a is not None:
        raise HTTPException(422, "Un ordre est planifié ou en différé, pas les deux : l'ordre planifié a sa propre fenêtre.")
    if prep.differe_s is not None:
        # Lot G (§45) : Entreprise seulement (402), action différable, sous le plafond de l'espace, agent à jour.
        hors_ligne.controler(e, a, decl, prep.differe_s)
    fenetre = None
    if prep.planifie_a is not None:
        # Lot J (§48) : Entreprise (402), action différable, heure et fenêtre, agent à jour (409).
        fenetre = planifies.controler(e, a, [decl], prep.planifie_a, prep.fenetre_s)
    return await creer_ordre(s, c, p, a, prep.env, decl, params, assistant, verifies, prep.differe_s, planifie_a=prep.planifie_a, fenetre_s=fenetre), decl


@r.post("/ordres/preparation", status_code=201)
async def preparer(prep: Preparation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    o, decl = await preparer_ordre(s, c, prep)
    return await vue_preparee(s, c, o, decl)


async def vue_preparee(s: AsyncSession, c: Courant, o: Ordre, decl: dict) -> dict:
    """Ce que la console reçoit d'un ordre qu'elle vient de préparer (tiroir de relecture)."""
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    at = await attente(s, c, o, decl, (p.environnements if p else []) or [])
    return {
        **_vue_ordre(o, c.passkey_id, at["membres_requis"]),
        **at,
        "declaration": decl,
        "rp_id": domaines.rp_id_courant(),
        "gardes": await gardes.de_l_ordre(s, o, decl),
        # Lot I : ce que la politique de l'agent fera de cet ordre ; pièce jointe d'un core.policy.set.
        "politique": (verdict := await politiques.verdict_ordre(s, o)),
        "politique_jointe": await politiques.piece_de(s, o),
        # Lot N8 : contenu joint d'un core.config.apply (la console en revérifie l'empreinte avant de signer).
        "fichier_joint": fichiers.piece_de(o),
        # Lot L : la politique bloque cet ordre ; l'accès d'urgence est-il possible (et à quel prix) ?
        "urgence_offre": await urgence.offre(s, o, verdict),
        # Lot M (§51) : un budget dépassé couvre cette action qui coûte ; avertissement seulement, rien n'est bloqué.
        "budget": await budgets.avertissement(s, o),
    }


@r.get("/ordres")
async def lister(statut: str | None = None, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    q = select(Ordre).where(Ordre.espace_id == c.espace_id)
    if statut:
        q = q.where(Ordre.statut.in_(statut.split(",")))
    lignes = (await s.execute(q.order_by(Ordre.cree_le.desc()).limit(200))).scalars().all()
    t = maintenant()
    for o in lignes:  # un brouillon dont le délai est passé ne pourra plus être signé
        if o.statut in ("draft", "retenu") and o.expire_le <= t:
            o.statut = "expired"
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id))).scalars().all()
    libelles = {(p.nom, d["id"]): d.get("label") for p in projets for d in _declarations(p)}
    decls = {(p.nom, d["id"]): d for p in projets for d in _declarations(p)}
    envs = {p.nom: p.environnements or [] for p in projets}
    # Planche v8 (C:a-signer) : « Préparé par … » — le nom du membre qui a préparé l'ordre (hors octets signés).
    ids = {o.prepare_par for o in lignes if o.prepare_par}
    noms = dict((await s.execute(select(Utilisateur.id, Utilisateur.nom).where(Utilisateur.id.in_(ids)))).all()) if ids else {}
    cache: dict = {}
    sortie = []
    for o in lignes:
        at = await attente(s, c, o, decls.get((o.projet, o.action)), envs.get(o.projet, []), cache)
        sortie.append(
            {
                **_vue_ordre(o, c.passkey_id, at["membres_requis"]),
                **at,
                "libelle": libelles.get((o.projet, o.action)) or o.action,
                "prepare_par": noms.get(o.prepare_par or "") or (SCIM if o.prepare_par == "scim" else None),
                "politique": await politiques.verdict_ordre(s, o),
            }
        )
    return sortie


@r.get("/ordres/{ordre_id}")
async def detail(ordre_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    o = await s.get(Ordre, ordre_id)
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    decl = next((d for d in _declarations(p) if d["id"] == o.action), None) if p else None
    at = await attente(s, c, o, decl, (p.environnements if p else []) or [])
    preparateur = await s.get(Utilisateur, o.prepare_par) if o.prepare_par else None
    return {
        **_vue_ordre(o, c.passkey_id, at["membres_requis"]),
        **at,
        "prepare_par": preparateur.nom if preparateur else (SCIM if o.prepare_par == "scim" else None),
        "declaration": decl,
        "rp_id": domaines.rp_id_courant(),
        "lot": await vue_lot(s, o),
        "gardes": await gardes.de_l_ordre(s, o, decl),
        "politique": (verdict := await politiques.verdict_ordre(s, o)),
        "politique_jointe": await politiques.piece_de(s, o),
        "fichier_joint": fichiers.piece_de(o),
        "urgence_offre": await urgence.offre(s, o, verdict),
        # Lot M (§51) : un budget dépassé couvre cette action qui coûte ; avertissement seulement, rien n'est bloqué.
        "budget": await budgets.avertissement(s, o),
    }


@r.post("/ordres/{ordre_id}/approbations")
async def approuver(ordre_id: str, ap: Approbation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    o = (await s.execute(select(Ordre).where(Ordre.id == ordre_id).with_for_update())).scalar_one_or_none()
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    if o.statut != "draft":
        raise HTTPException(409, f"Cet ordre n'attend plus de signature ({o.statut}).")
    if o.expire_le <= maintenant():
        o.statut = "expired"
        await s.commit()
        raise HTTPException(410, "Ordre expiré : préparez-le à nouveau, il aura un nouveau sceau.")
    from . import cycle

    espace = await s.get(Espace, c.espace_id)
    if cycle.resilie(espace) and not o.action.startswith("core.space."):
        raise cycle.refus_lecture_seule(espace)
    pk = await s.get(Passkey, str(ap.credential.get("id", "")))
    if pk is None:
        raise HTTPException(401, "Passkey inconnue.")
    u = await s.get(Utilisateur, pk.utilisateur_id)
    if u is None or u.espace_id != c.espace_id:
        raise HTTPException(403, "Cette passkey n'appartient pas à l'espace.")
    if pk.suspendue_le:  # app mobile (M:signaler) : ses signatures ne sont plus relayées
        raise HTTPException(403, "Passkey suspendue : deux appareils de confiance doivent la réactiver.")
    if pk.desactivee_le:  # back-office V3 : désactivée par l'exploitant, ses signatures ne passent plus par le central
        raise HTTPException(403, {"code": "passkey_desactivee", "message": "Cette passkey a été désactivée par le support de Kantama : signez avec un autre appareil."})
    if pk.en_attente_le:  # SSO (lot F, D168) : une passkey pas encore approuvée ne signe rien
        raise HTTPException(403, {"code": "passkey_en_attente", "message": "Cette passkey attend l'approbation d'un gestionnaire : elle ne signe encore rien."})
    if u.id != c.utilisateur.id:
        raise HTTPException(403, "Chacun signe avec ses propres appareils, dans sa propre session.")
    if any(a["credential_id"] == pk.id for a in o.approbations):
        raise HTTPException(409, "Cet appareil a déjà signé : il faut un second appareil.")
    # Équipe (lot B) : même règle que l'agent (qui la revérifie) : rôle dans l'environnement, confiance des agents
    # signée par un membre qui signe partout, N membres distincts.
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    if urgence.est_urgence(o):
        # Lot L : gestionnaires seulement, et ceux que la politique de l'agent nomme (l'agent le revérifie).
        refus = await urgence.refus_signature(s, u, o, (p.environnements if p else []) or [])
    else:
        refus = await equipe.refus_signature(s, u, o.env, o.action, (p.environnements if p else []) or [])
    if refus:
        raise HTTPException(403, refus)
    decl = next((d for d in _declarations(p) if d["id"] == o.action), None) if p else None
    if (pl := planifies.planification(o)) is not None and pl["a"] <= maintenant():
        # Lot J : signer un ordre planifié après son heure le ferait partir aussitôt ; on le replanifie.
        raise HTTPException(409, "L'heure prévue de cet ordre est passée : préparez-le de nouveau.")
    membres_requis = await membres_requis_de(s, o, decl)
    if membres_requis > 1 and u.id in equipe.membres_de_l_ordre(o):
        raise HTTPException(409, f"Vous avez déjà signé : cet ordre attend la signature d'un autre membre ({membres_requis} membres distincts).")
    domaines.exiger_passkey_ici(pk.rp_id, u.espace_id)
    # Lot E et changement de domaine principal : une passkey ne compte pour l'agent que sur SON domaine épinglé ou sur
    # un domaine qu'il a accepté (core.rp.add signé) ; inutile de transmettre un ordre qu'il refuserait.
    rp_signature = domaines.rp_effectif(pk.rp_id)
    a = await s.get(Agent, o.agent_id)
    if not domaines.accepte(a, rp_signature):
        raise HTTPException(
            409,
            {
                "code": "domaine_inconnu_de_l_agent",
                "message": f"L'agent {a.hote if a else ''} n'accepte pas encore les signatures faites depuis {rp_signature} : signez depuis un domaine qu'il "
                "connaît, ou faites signer l'ordre qui lui ajoute ce domaine (écran Domaine et marque, ou Changement de domaine).",
            },
        )
    defi = Defi(id="ordre", but="ordre", defi=defi_ordre(de64(o.octets)), donnees={}, expire_le=o.expire_le)  # jamais enregistré
    pk.compteur = passkeys.verifier_connexion(defi, ap.credential, pk.cle_cose, pk.compteur)
    pk.utilise_le = maintenant()
    rep = ap.credential["response"]
    approbation = {
        "credential_id": pk.id,
        "authenticator_data": rep["authenticatorData"],
        "client_data_json": rep["clientDataJSON"],
        "signature": rep["signature"],
        "libelle": pk.libelle,
        "at": maintenant(),
        "membre": u.id,
        "nom": u.nom,
    }
    o.approbations = [*o.approbations, approbation]
    o.enveloppe = _enveloppe(o)
    requises = requises_de(o, membres_requis)
    membres = equipe.membres_de_l_ordre(o)
    await journal.inscrire(
        s,
        c.espace_id,
        "ordre.signe",
        {
            "ordre": o.id,
            "passkey": pk.id[:16],
            "libelle": pk.libelle,
            "par": u.id,
            "nom": u.nom,
            "signees": len(o.approbations),
            "requises": requises,
            **({"membres": len(membres), "membres_requis": membres_requis} if membres_requis > 1 else {}),
        },
    )
    if len(o.approbations) >= requises and len(membres) >= membres_requis and o.action == cycle.FERMER and not cycle.resilie(espace):
        # Lot D (§42) : une fermeture signée AVANT la résiliation est retenue ; elle part à la résiliation.
        o.statut = "retenu"
        await journal.inscrire(s, c.espace_id, "ordre.retenu", {"ordre": o.id, "agent": o.agent_id, "action": o.action, "par": u.id, "jusqua": "résiliation"})
    elif len(o.approbations) >= requises and len(membres) >= membres_requis and await urgence.apres_signature(s, o, u):
        # Lot L : ordre d'urgence signé avant la fin de sa carence : retenu, il part à son heure (boucle du central).
        pass
    elif len(o.approbations) >= requises and len(membres) >= membres_requis:
        o.statut = "waiting"
        await journal.inscrire(
            s,
            c.espace_id,
            "ordre.recu",
            {
                "ordre": o.id,
                "agent": o.agent_id,
                "action": o.action,
                "sha256": o.octets_sha256,
                "signataires": [a["credential_id"][:16] for a in o.approbations],
                "noms": [a.get("nom") for a in o.approbations if a.get("nom")],
                "par": u.id,
            },
        )
        o.statut = await transmettre(s, o)
    return {**_vue_ordre(o, c.passkey_id, membres_requis), **await attente(s, c, o, decl, (p.environnements if p else []) or [])}


@r.get("/ordres/{ordre_id}/execution")
async def execution(ordre_id: str, apres: int = 0, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Déroulé d'une exécution (informatif, non signé ; le résultat signé est dans l'ordre)."""
    o = await s.get(Ordre, ordre_id)
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    lignes = (
        (await s.execute(select(LigneExecution).where(LigneExecution.ordre_id == o.id, LigneExecution.id > apres).order_by(LigneExecution.id).limit(5000)))
        .scalars()
        .all()
    )
    return [{"id": x.id, "seq": x.seq, "at": x.at, "etape": x.etape, "texte": x.texte} for x in lignes]


@r.post("/projets/{nom}/actualiser", status_code=202)
async def actualiser(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Demande à l'agent un nouvel inventaire (git fetch compris). Lecture seule : aucune signature requise."""
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.agent_id is None:
        raise HTTPException(404, "Projet inconnu ou sans agent.")
    if not await registre.envoyer(p.agent_id, {"type": "refresh"}):
        raise HTTPException(409, "L'agent n'est pas connecté.")
    return {"demande": True}


async def _decl_de(s: AsyncSession, c: Courant, o: Ordre) -> dict | None:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    return next((d for d in _declarations(p) if d["id"] == o.action), None) if p else None


class Verification(BaseModel):
    params: list[str] = Field(min_length=1, max_length=8)


@r.post("/ordres/{ordre_id}/verification")
async def verifier_montant(ordre_id: str, v: Verification, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Écrans fidèles (D83) : « J'ai vérifié ce montant », coché à la relecture. Tant qu'AUCUNE signature n'est
    posée, les octets de l'ordre sont refaits avec « verified » (même identifiant, même échéance) : la case fait
    partie de ce que l'humain signe ensuite. Après une signature, l'ordre ne change plus."""
    o = (await s.execute(select(Ordre).where(Ordre.id == ordre_id).with_for_update())).scalar_one_or_none()
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    if o.statut != "draft" or o.approbations or o.expire_le <= maintenant():
        raise HTTPException(409, "Ordre déjà signé, transmis ou expiré : il ne change plus.")
    decl = await _decl_de(s, c, o)
    contenu = json.loads(de64(o.octets))
    depasse = {d["param"] for d in await gardes.depassees(s, c.espace_id, o.projet, decl or {"id": o.action, "params": []}, contenu.get("params") or {})}
    inconnus = [x for x in v.params if x not in depasse]
    if inconnus:
        raise HTTPException(422, {"champ": inconnus[0], "message": f"{inconnus[0]} : aucune garde dépassée sur ce paramètre"})
    contenu["verified"] = {**(contenu.get("verified") or {}), **{x: maintenant() for x in v.params}}
    octets = json.dumps(contenu, ensure_ascii=False, separators=(",", ":")).encode()
    o.octets, o.octets_sha256 = b64(octets), sha256(octets).hex()
    o.enveloppe = {"order": o.octets, "approvals": []}
    await journal.inscrire(s, c.espace_id, "ordre.verifie", {"ordre": o.id, "params": v.params, "par": c.utilisateur.id})
    return {**_vue_ordre(o, c.passkey_id), "declaration": decl, "rp_id": domaines.rp_id_courant(), "gardes": await gardes.de_l_ordre(s, o, decl)}


@r.post("/ordres/{ordre_id}/abandon")
async def abandonner(ordre_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    o = await s.get(Ordre, ordre_id)
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    if o.statut != "draft":
        raise HTTPException(409, "Seul un ordre en attente de signature peut être abandonné.")
    o.statut = "abandoned"
    await journal.inscrire(s, c.espace_id, "ordre.abandonne", {"ordre": o.id, "par": c.utilisateur.id})
    return _vue_ordre(o, c.passkey_id)


# ── Flux en direct (Server-Sent Events) ─────────────────────────────────────
@r.get("/flux")
async def flux(req: Request, apres: int | None = None):
    """Pousse chaque nouvel événement du journal de l'espace (une ligne SSE par événement).

    L'authentification se fait sur une session courte, refermée AVANT le flux : aucune connexion à
    la base n'est tenue pendant des heures. À la reconnexion, le navigateur renvoie Last-Event-ID et
    le flux reprend juste après : aucun événement n'est perdu."""
    async with fabrique()() as s:
        espace = (await courant(req, s)).espace_id
    from .auth import _jeton

    try:
        cle_session = sha256(de64(_jeton(req) or ""))
    except ValueError:
        cle_session = None
    if apres is None and (dernier_vu := req.headers.get("last-event-id", "")).isdigit():
        apres = int(dernier_vu)

    # Chaque lecture ouvre ET referme sa session dans une tâche protégée (asyncio.shield) : quand le
    # navigateur s'en va, Starlette annule le flux ; la lecture en cours finit quand même et rend sa
    # connexion proprement (sinon SQLAlchemy journalise « Exception terminating connection »).
    async def lire(requete):
        async with fabrique()() as s:
            return (await s.execute(requete)).scalars().all()

    async def lire_un(requete):
        async with fabrique()() as s:
            return (await s.execute(requete)).scalar_one_or_none()

    async def source():
        dernier = apres
        if dernier is None:
            dernier = await asyncio.shield(lire_un(select(func.max(Evenement.seq)).where(Evenement.espace_id == espace))) or 0
        derniere_ligne = await asyncio.shield(lire_un(select(func.max(LigneExecution.id)).where(LigneExecution.espace_id == espace))) or 0
        # Inventaires des agents : hors journal, signalés à part (« event: inventaire », sans « id: ») à
        # partir de l'ouverture ; à la reconnexion, la console relit d'elle-même ce qu'elle affiche.
        rang_inventaire = inventaires.rang()
        yield "retry: 3000\n\n"
        silence = 0
        tour = 0
        while not await req.is_disconnected():
            tour += 1
            # Lot H (§46) : session fermée (membre désactivé par SCIM, retiré, déconnecté) : le flux s'arrête aussi,
            # au plus 2 secondes après (la console, sans session, ne le rouvre pas).
            if (
                cle_session is not None
                and tour % 4 == 0
                and await asyncio.shield(lire_un(select(SessionOuverte.jeton_sha256).where(SessionOuverte.jeton_sha256 == cle_session))) is None
            ):
                yield "event: fin\ndata: {}\n\n"
                return
            lignes = await asyncio.shield(lire(select(Evenement).where(Evenement.espace_id == espace, Evenement.seq > dernier).order_by(Evenement.seq).limit(100)))
            deroule = await asyncio.shield(
                lire(select(LigneExecution).where(LigneExecution.espace_id == espace, LigneExecution.id > derniere_ligne).order_by(LigneExecution.id).limit(500))
            )
            # Déroulé en direct : sans « id: », pour que Last-Event-ID reste le rang du journal.
            for x in deroule:
                derniere_ligne = x.id
                ev = {"id": x.id, "ordre": x.ordre_id, "seq": x.seq, "at": x.at, "etape": x.etape, "texte": x.texte}
                yield f"event: execution\ndata: {json.dumps(ev, ensure_ascii=False)}\n\n"
            for e in lignes:
                dernier = e.seq
                ev = {"seq": e.seq, "type": e.type, "at": e.at, "data": e.donnees, "precedente": e.precedente.hex(), "empreinte": e.empreinte.hex()}
                yield f"id: {e.seq}\nevent: journal\ndata: {json.dumps(ev, ensure_ascii=False)}\n\n"
            recus = inventaires.depuis(espace, rang_inventaire)
            rang_inventaire = inventaires.rang()
            for x in recus:
                yield f"event: inventaire\ndata: {json.dumps(x, ensure_ascii=False)}\n\n"
            silence = 0 if lignes or deroule or recus else silence + 1
            if silence >= 30:
                yield ": battement\n\n"
                silence = 0
            await asyncio.sleep(0.5)

    return StreamingResponse(source(), media_type="text/event-stream", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
