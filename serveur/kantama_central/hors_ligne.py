"""Agent hors ligne (lot G, formule Entreprise ; protocole central ↔ agent §45, décisions D176 à D187).

Un ordre « en différé » porte dans ses octets signés `"deferred": true` et une validité jusqu'à 72 h (au lieu de
5 minutes). C'est l'AGENT qui applique cette validité : le central ne fait que la proposer, sous le plafond réglé
par l'espace, et refuser de préparer un tel ordre hors Entreprise (402). Une fois toutes les signatures réunies, la
console peut télécharger l'ordre (fichier `.kantama-ordre`) pour le remettre à un agent coupé du central
(`kantama agent appliquer FICHIER`). À sa reconnexion, l'agent remonte le rapport SIGNÉ de ce qu'il a fait
(reçu et résultat « via: file ») : le central le vérifie (signature Ed25519 de l'agent, ordre, empreinte) puis
l'inscrit à l'Activité et au journal chaîné, avec la vraie date d'application ; il ne peut ni le fabriquer ni le
modifier. Un ordre appliqué par fichier et rejoué par la connexion est refusé par l'agent (registre écrit) : il
n'est exécuté qu'une fois.

Le retour à une formule inférieure ne bloque aucun ordre déjà préparé en différé : il se signe, se télécharge et
s'applique jusqu'à son expiration signée (D108). Seule la PRÉPARATION d'un nouvel ordre en différé est refusée.
"""

from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, formules, journal
from .auth import Courant, courant
from .crypto import DOMAINE_RECU, b64, de64, maintenant, message, sha256, verifier_agent
from .db import fabrique, session
from .modeles import Agent, Espace, LigneExecution, Ordre, Projet

r = APIRouter(prefix="/v1", tags=["hors ligne"])

PLAFOND_S = 72 * 3600  # ordre.DureeDiffereMax de l'agent : il n'accepte jamais plus
MIN_S = 3600  # en dessous, la connexion suffit : 5 min, ou une heure au moins en différé
CHOIX_S = (3600, 6 * 3600, 24 * 3600, 48 * 3600, 72 * 3600)
DUREE_ORDRE = 300
FORMAT_FICHIER = "kantama/ordre-hors-ligne/v1"
FORMAT_RAPPORT = "kantama/recu-hors-ligne/v1"
GOUVERNANCE = ("core.trust.", "core.member.", "core.space.", "core.rp.", "core.freeze.", "core.policy.", "core.drift.")


# ── Règles (les mêmes que l'agent, qui les revérifie) ─────────────────────────
def contenu_de(o: Ordre) -> dict:
    try:
        c = json.loads(de64(o.octets))
        return c if isinstance(c, dict) else {}
    except Exception:
        return {}


def validite(o: Ordre) -> dict | None:
    """Ordre en différé : {duree_s, expire_le} lus dans les octets signés ; None pour un ordre ordinaire."""
    c = contenu_de(o)
    if c.get("deferred") is not True:
        return None
    return {"duree_s": int(c.get("expires_at", 0)) - int(c.get("issued_at", 0)), "expire_le": int(c.get("expires_at", 0))}


def differable(decl: dict | None) -> str | None:
    """Raison pour laquelle l'action ne peut pas être différée ; None si elle le peut (manifeste.Differable)."""
    if decl is None:
        return "action inconnue"
    a = str(decl.get("id", ""))
    if a.startswith(GOUVERNANCE):
        return "les ordres qui touchent la confiance des agents, l'espace ou leur politique ne se diffèrent jamais"
    if a.startswith("core.project."):
        return "la pause, la reprise et le retrait du projet ne se diffèrent jamais"
    if a == "core.secrets.apply":
        return "un lot de variables vise une révision précise : il ne se diffère jamais"
    if a == "core.schedule.cancel":
        return "une annulation s'applique tout de suite : elle ne se diffère jamais"
    if decl.get("irreversible"):
        return "action déclarée irréversible : elle se signe au moment de l'exécuter, jamais en différé"
    return None


def max_espace(e: Espace) -> int:
    return min(PLAFOND_S, e.differe_max_s or PLAFOND_S)


def choix(e: Espace) -> list[int]:
    m = max_espace(e)
    return [x for x in CHOIX_S if x <= m] or [m]


def agent_sait(a: Agent | None) -> bool:
    """L'agent annonce `deferred_max` dans son inventaire depuis le lot G ; un agent ancien refuserait l'ordre."""
    n = (a.inventaire or {}).get("deferred_max") if a is not None else None
    return isinstance(n, int) and n >= MIN_S


def refus_formule(e: Espace) -> HTTPException:
    d = formules.droits(e)
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "hors_ligne",
            "formule": d.nom,
            "message": f"Les ordres signés en différé (agent hors ligne) font partie de la formule Entreprise (formule actuelle : {d.libelle}). "
            "Les ordres déjà signés en différé restent valables jusqu'à leur expiration.",
        },
    )


def controler(e: Espace, a: Agent | None, decl: dict | None, duree_s: int) -> None:
    """Préparation d'un ordre en différé : formule (402), action, durée sous le plafond de l'espace, agent à jour."""
    if not formules.droits(e).hors_ligne:
        raise refus_formule(e)
    raison = differable(decl)
    if raison:
        raise HTTPException(422, {"code": "non_differable", "message": raison})
    m = max_espace(e)
    if not isinstance(duree_s, int) or duree_s < MIN_S or duree_s > m:
        raise HTTPException(
            422, {"code": "duree_differe", "champ": "differe_s", "message": f"Validité en différé : entre {MIN_S // 3600} h et {m // 3600} h (réglage de l'espace)."}
        )
    if not agent_sait(a):
        raise HTTPException(
            409,
            {
                "code": "agent_a_mettre_a_jour",
                "message": f"L'agent {a.hote if a else ''} ne connaît pas encore les ordres en différé : mettez-le à jour, il refuserait cet ordre.",
            },
        )


def octets_de(contenu: dict) -> bytes:
    return json.dumps(contenu, ensure_ascii=False, separators=(",", ":")).encode()


# ── Ordre en différé, à la relecture ──────────────────────────────────────────
class Differe(BaseModel):
    # null : revenir à un ordre ordinaire (5 minutes).
    duree_s: int | None = Field(default=None, ge=MIN_S, le=PLAFOND_S)


@r.post("/ordres/{ordre_id}/differe")
async def rendre_differe(ordre_id: str, d: Differe, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Tant qu'AUCUNE signature n'est posée, l'ordre est refait « en différé » (ou ordinaire) : nouvelle émission,
    même identifiant. La validité fait partie des octets que chacun signe ensuite. Après une signature, rien ne change."""
    from . import cycle, domaines, gardes
    from .routes_ordres import _decl_de, _vue_ordre, attente

    o = (await s.execute(select(Ordre).where(Ordre.id == ordre_id).with_for_update())).scalar_one_or_none()
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    if o.statut != "draft" or o.approbations or o.expire_le <= maintenant():
        raise HTTPException(409, "Ordre déjà signé, transmis ou expiré : sa validité ne change plus.")
    e = await s.get(Espace, c.espace_id)
    if cycle.resilie(e):
        raise cycle.refus_lecture_seule(e)
    decl = await _decl_de(s, c, o)
    await equipe.exiger_preparation(s, c.utilisateur, o.env, o.action)
    if contenu_de(o).get("not_before") is not None:
        raise HTTPException(409, "Ordre planifié : sa validité suit son heure (changez sa planification).")
    if d.duree_s is not None:
        controler(e, await s.get(Agent, o.agent_id), decl, d.duree_s)
    contenu = contenu_de(o)
    t = maintenant()
    contenu["issued_at"] = t
    contenu["expires_at"] = t + (d.duree_s or DUREE_ORDRE)
    contenu.pop("deferred", None)
    if d.duree_s is not None:
        contenu["deferred"] = True
    octets = octets_de(contenu)
    o.octets, o.octets_sha256, o.expire_le = b64(octets), sha256(octets).hex(), contenu["expires_at"]
    o.enveloppe = {"order": o.octets, "approvals": []}
    await journal.inscrire(
        s, c.espace_id, "ordre.differe", {"ordre": o.id, "action": o.action, "projet": o.projet, "duree_s": d.duree_s, "sha256": o.octets_sha256, "par": c.utilisateur.id}
    )
    p_envs = await _envs(s, c, o)
    at = await attente(s, c, o, decl, p_envs)
    return {
        **_vue_ordre(o, c.passkey_id, at["membres_requis"]),
        **at,
        "declaration": decl,
        "rp_id": domaines.rp_id_courant(),
        "gardes": await gardes.de_l_ordre(s, o, decl),
    }


async def _envs(s: AsyncSession, c: Courant, o: Ordre) -> list[str]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == o.projet))).scalar_one_or_none()
    return (p.environnements if p else []) or []


def telechargeable(o: Ordre) -> bool:
    """Toutes les signatures réunies, pas encore de reçu, pas expiré ; en différé, ou fermeture de l'espace."""
    # Lot J : un ordre planifié ne passe jamais par fichier (l'agent le refuse) : il attend son heure chez l'agent.
    if contenu_de(o).get("not_before") is not None:
        return False
    return o.statut in ("waiting", "sent") and o.expire_le > maintenant() and (validite(o) is not None or o.action == "core.space.close")


@r.get("/ordres/{ordre_id}/fichier")
async def fichier(ordre_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Le fichier `.kantama-ordre` : l'enveloppe telle que l'agent la recevrait par la connexion. Rien d'autre n'y
    est cru par l'agent (les autres champs ne servent qu'à l'exploitant)."""
    o = await s.get(Ordre, ordre_id)
    if o is None or o.espace_id != c.espace_id:
        raise HTTPException(404, "Ordre inconnu.")
    if not telechargeable(o):
        raise HTTPException(
            409,
            "Seul un ordre signé en différé, dont toutes les signatures sont réunies, encore valable et sans reçu de l'agent, se télécharge.",
        )
    a = await s.get(Agent, o.agent_id)
    contenu = contenu_de(o)
    f = {
        "format": FORMAT_FICHIER,
        "envelope": o.enveloppe,
        "order_id": o.id,
        "agent": contenu.get("agent", a.empreinte if a else ""),
        "project": o.projet,
        "env": o.env,
        "action": o.action,
        "expires_at": o.expire_le,
        "exported_at": maintenant(),
    }
    await journal.inscrire(s, c.espace_id, "ordre.telecharge", {"ordre": o.id, "action": o.action, "projet": o.projet, "agent": o.agent_id, "par": c.utilisateur.id})
    nom = f"ordre-{o.id[-12:]}.kantama-ordre"
    return Response(
        json.dumps(f, ensure_ascii=False, indent=1),
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{nom}"', "Cache-Control": "no-store"},
    )


# ── Réglage de l'espace ──────────────────────────────────────────────────────
class Reglage(BaseModel):
    max_s: int = Field(ge=MIN_S, le=PLAFOND_S)


def vue_espace(e: Espace) -> dict:
    return {"droit": formules.droits(e).hors_ligne, "plafond_s": PLAFOND_S, "max_s": max_espace(e), "choix_s": choix(e), "min_s": MIN_S}


@r.get("/espace/hors-ligne")
async def lire_reglage(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return vue_espace(await s.get(Espace, c.espace_id))


@r.put("/espace/hors-ligne")
async def regler(rg: Reglage, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Validité maximale proposée aux ordres en différé de l'espace (gestionnaire, Entreprise). Un ordre déjà préparé
    garde la validité qu'il porte : elle est signée."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id, with_for_update=True)
    if not formules.droits(e).hors_ligne:
        raise refus_formule(e)
    e.differe_max_s = rg.max_s
    await journal.inscrire(s, e.id, "espace.hors_ligne", {"max_s": rg.max_s, "par": c.utilisateur.id})
    return vue_espace(e)


# ── Rapports remontés par l'agent (WebSocket) ────────────────────────────────
def _decoder(b: object) -> bytes:
    if not isinstance(b, str) or len(b) > 200_000:
        raise ValueError("champ attendu")
    return de64(b)


async def rapport(agent: Agent, m: dict) -> dict | None:
    """Rapport d'un ordre appliqué par fichier. Renvoie l'accusé de réception à envoyer à l'agent (qui efface alors
    le rapport), ou None si le rapport n'est pas signé par lui (il le renverra ; le central n'inscrit rien)."""
    rp = m.get("report")
    try:
        assert isinstance(rp, dict) and rp.get("format") == FORMAT_RAPPORT
        octets = _decoder(rp.get("receipt"))
        signature = _decoder(rp.get("receipt_signature"))
        rc = json.loads(octets)
        assert isinstance(rc, dict)
    except Exception:
        return None
    recu_sha = sha256(octets).hex()
    ack = {"type": "offline_ack", "order_id": str(rc.get("order_id", ""))[:64], "receipt_sha256": recu_sha}
    async with fabrique()() as s:
        a = await s.get(Agent, agent.id)
        if a is None:
            return None
        if not verifier_agent(a.cle_publique, signature, message(DOMAINE_RECU, octets)):
            await journal.inscrire(s, a.espace_id, "recu.signature_invalide", {"agent": a.id, "via": "fichier"})
            await s.commit()
            return None
        o = await s.get(Ordre, str(rc.get("order_id", "")), with_for_update=True)
        if o is None or o.agent_id != a.id or rc.get("order_sha256") != o.octets_sha256 or rc.get("agent") != a.empreinte or rc.get("via") != "file":
            await journal.inscrire(s, a.espace_id, "recu.incoherent", {"agent": a.id, "ordre": str(rc.get("order_id", ""))[:64], "via": "fichier"})
            await s.commit()
            return ack  # signé par l'agent mais inutilisable : inutile de le renvoyer
        hl = dict(o.hors_ligne or {})
        vus = {x.get("recu_sha256") for x in hl.get("refus") or []} | {(hl.get("recu") or {}).get("sha256")}
        if recu_sha in vus:
            return ack  # déjà inscrit (accusé perdu) : idempotent
        accepte = rc.get("status") == "accepted"
        at = rc.get("at") if isinstance(rc.get("at"), int) else None
        donnees_recu = {
            "octets": rp["receipt"],
            "signature": rp["receipt_signature"],
            "status": "accepted" if accepte else "refused",
            "reason": rc.get("reason"),
            "at": at,
            "sha256": recu_sha,
            "via": "fichier",
        }
        if not accepte or hl.get("recu"):
            # Refus par fichier (déjà exécuté, expiré…) : inscrit à l'Activité, sans changer l'issue de l'ordre.
            hl["refus"] = [*(hl.get("refus") or []), {"recu_sha256": recu_sha, "reason": rc.get("reason"), "at": at}][-20:]
            o.hors_ligne = hl
            await journal.inscrire(
                s,
                a.espace_id,
                "ordre.recu_agent",
                {
                    "ordre": o.id,
                    "agent": a.id,
                    "status": donnees_recu["status"],
                    "reason": rc.get("reason"),
                    "recu_sha256": recu_sha,
                    "via": "fichier",
                    "applique_le": at,
                },
            )
            await s.commit()
            return ack
        hl.update({"recu": donnees_recu, "applique_le": at, "remonte_le": maintenant()})
        o.hors_ligne = hl
        o.recu = donnees_recu
        if o.statut not in ("succeeded", "failed"):
            o.statut = "accepted"
        await journal.inscrire(
            s,
            a.espace_id,
            "ordre.recu_agent",
            {"ordre": o.id, "agent": a.id, "status": "accepted", "reason": None, "recu_sha256": recu_sha, "via": "fichier", "applique_le": at},
        )
        # Déroulé (informatif, non signé), borné comme par la connexion.
        for ligne in (rp.get("lines") or [])[:1000]:
            if not isinstance(ligne, dict):
                continue
            s.add(
                LigneExecution(
                    espace_id=o.espace_id,
                    ordre_id=o.id,
                    seq=ligne["seq"] if isinstance(ligne.get("seq"), int) else 0,
                    at=ligne["at"] if isinstance(ligne.get("at"), int) else (at or maintenant()) * 1000,
                    etape=str(ligne.get("step", ""))[:24],
                    texte=str(ligne.get("line", ""))[:4000],
                )
            )
        await s.commit()
    if isinstance(rp.get("result"), str) and isinstance(rp.get("result_signature"), str):
        from .ws import _resultat

        await _resultat(agent, {"result": rp["result"], "signature": rp["result_signature"]})
    return ack


def resume(o: Ordre) -> dict | None:
    """Ce que la console montre d'un ordre appliqué (ou tenté) par fichier."""
    hl = o.hors_ligne or {}
    if not hl:
        return None
    return {
        "applique_le": hl.get("applique_le"),
        "remonte_le": hl.get("remonte_le"),
        "accepte": bool(hl.get("recu")),
        "refus": [x.get("reason") for x in hl.get("refus") or []],
    }
