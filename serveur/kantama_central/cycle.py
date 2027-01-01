"""Cycle de vie de l'espace (lot D, docs/protocole-central-agent.md §42, décisions D147 à D153).

Résiliation, par un gestionnaire, avec la confirmation forte (D74) :

  1. la console prépare un ordre `core.space.close` par agent approuvé qui le connaît (`preparer_fermetures`) ;
     le gestionnaire les signe AVANT de résilier ; signés, ils sont RETENUS (statut « retenu ») : rien ne part
     tant que l'espace n'est pas résilié ;
  2. `resilier` : l'espace passe en lecture seule (KANTAMA_LECTURE_SEULE_J, 30 jours) ; les ordres en cours
     sont abandonnés ; les fermetures retenues partent aux agents, et celles des agents injoignables leur sont
     transmises à leur reconnexion (valables 30 jours et 12 heures) ; l'abonnement s'arrête, sans
     remboursement ; un agent qui ne connaît pas `core.space.close` (version ancienne) est SIGNALÉ ;
  3. pendant la lecture seule : consultation et export seulement (auth.py refuse toute écriture), plus les
     ordres du socle `core.space.*` (fermer un agent qui ne l'est pas encore, rouvrir) ;
  4. `rouvrir` (pendant les 30 jours) : l'espace revient, en Solo ; chaque agent fermé se rouvre par un ordre
     signé `core.space.reopen` (la console le prépare) ;
  5. `suppressions` (boucle du central, horloge injectable) : à J+30, toutes les données de l'espace sont
     effacées ; la ligne de l'espace reste, anonymisée, avec ses factures et leurs paiements (obligation légale).

La garantie « les agents cessent d'accepter des ordres » tient CHEZ L'AGENT (garde.EtatEspace, Go) : le
central ne peut ni la poser (il ne signe rien) ni la lever.
"""

from __future__ import annotations

import logging

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import equipe, formules, journal
from .auth import Courant
from .config import reglages
from .crypto import maintenant
from .db import Base, fabrique
from .modeles import Abonnement, Agent, Espace, Facture, Invitation, Ordre, Paiement, Projet

log = logging.getLogger("kantama.cycle")
JOUR = 86400
FERMER, ROUVRIR = "core.space.close", "core.space.reopen"
# Validité d'un ordre de fermeture : la lecture seule, plus une marge ; l'agent en accepte 31 jours au plus.
DUREE_FERMETURE = 30 * JOUR + 12 * 3600
# Tables gardées à la suppression définitive : l'espace (anonymisé), ses factures et leurs règlements.
GARDEES = {"espaces", "factures", "paiements"}
OUVERTS = ("draft", "retenu", "waiting")


def lecture_jusqua(e: Espace) -> int | None:
    return e.resilie_le + reglages().lecture_seule_j * JOUR if e.resilie_le else None


def resilie(e: Espace | None) -> bool:
    return e is not None and e.resilie_le is not None


def refus_lecture_seule(e: Espace) -> HTTPException:
    jusqua = lecture_jusqua(e)
    return HTTPException(
        403,
        {
            "code": "espace_resilie",
            "jusqua": jusqua,
            "message": "Espace résilié : lecture seule (consultation et export de l'Activité) jusqu'à sa suppression définitive.",
        },
    )


def projet_de_l_agent(projets: list[Projet], a: Agent) -> Projet | None:
    siens = [p for p in projets if p.agent_id == a.id and p.retire_le is None]
    return siens[0] if siens else next((p for p in projets if p.agent_id == a.id), None)


def declare(p: Projet | None, action: str) -> dict | None:
    if p is None:
        return None
    return next((d for d in (p.actions or []) if isinstance(d, dict) and d.get("id") == action), None)


def ferme_chez_l_agent(a: Agent) -> bool:
    etat = (a.inventaire or {}).get("space_state")
    return isinstance(etat, dict) and etat.get("closed") is True


async def _agents(s: AsyncSession, espace_id: str) -> list[tuple[Agent, Projet | None]]:
    agents = (await s.execute(select(Agent).where(Agent.espace_id == espace_id, Agent.statut == "approved").order_by(Agent.cree_le))).scalars().all()
    projets = list((await s.execute(select(Projet).where(Projet.espace_id == espace_id))).scalars().all())
    return [(a, projet_de_l_agent(projets, a)) for a in agents]


async def _fermeture(s: AsyncSession, a: Agent, statuts: tuple[str, ...] | None = None, apres: int = 0) -> Ordre | None:
    """Ordre de fermeture de l'agent le plus récent (parmi `statuts`, encore valable après `apres`)."""
    q = select(Ordre).where(Ordre.agent_id == a.id, Ordre.action == FERMER, Ordre.expire_le > apres)
    if statuts:
        q = q.where(Ordre.statut.in_(statuts))
    return (await s.execute(q.order_by(Ordre.cree_le.desc(), Ordre.transmis_le.desc().nulls_first()).limit(1))).scalars().first()


async def etat_des_agents(s: AsyncSession, e: Espace) -> list[dict]:
    """Pour la console : chaque agent approuvé, s'il connaît la fermeture, son ordre de fermeture et ce qu'il
    annonce (fermé ou non, d'après son inventaire, informatif)."""
    sortie = []
    for a, p in await _agents(s, e.id):
        o = await _fermeture(s, a)
        sortie.append(
            {
                "id": a.id,
                "hote": a.hote,
                "empreinte": a.empreinte,
                "version": a.version,
                "projet": p.nom if p else None,
                "env": (p.environnements or [None])[0] if p else None,
                "sait_fermer": declare(p, FERMER) is not None,
                "ferme": ferme_chez_l_agent(a),
                "fermeture": None
                if o is None
                else {"ordre": o.id, "statut": o.statut, "expire_le": o.expire_le, "raison": (o.recu or {}).get("reason") if o.statut == "refused" else None},
            }
        )
    return sortie


async def vue(s: AsyncSession, e: Espace, u) -> dict:
    return {
        "id": e.id,
        "slug": e.slug,
        "nom": e.nom,
        "resilie_le": e.resilie_le,
        "lecture_jusqua": lecture_jusqua(e),
        "lecture_seule_j": reglages().lecture_seule_j,
        "gestionnaire": await equipe.gestionnaire(s, u),
        "export": formules.droits(e).export_activite or resilie(e),
        "agents": await etat_des_agents(s, e),
    }


async def preparer_fermetures(s: AsyncSession, c: Courant) -> dict:
    """Prépare (ou reprend) un ordre core.space.close par agent approuvé qui le connaît. Un ordre encore
    signable ou déjà signé et retenu est repris tel quel ; les agents qui ne le connaissent pas sont listés."""
    from .routes_ordres import creer_ordre

    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id)
    t = maintenant()
    ordres, anciens = [], []
    for a, p in await _agents(s, e.id):
        decl = declare(p, FERMER)
        if decl is None:
            anciens.append({"id": a.id, "hote": a.hote, "version": a.version, "projet": p.nom if p else None})
            continue
        if resilie(e) and ferme_chez_l_agent(a):
            continue
        # Un ordre encore signable, déjà signé (retenu) ou en route vers l'agent est repris tel quel.
        o = await _fermeture(s, a, ("retenu", "draft", "waiting", "sent") if resilie(e) else ("retenu", "draft"), t + 3600)
        if o is None:
            o = await creer_ordre(s, c, p, a, (p.environnements or ["production"])[0], decl, {})
        ordres.append(o)
    return {"ordres": ordres, "anciens": anciens}


async def resilier(s: AsyncSession, c: Courant, e: Espace, nom: str, par_passkey: str) -> dict:
    """Résilie l'espace (confirmation forte DÉJÀ vérifiée par l'appelant). Voir l'en-tête du module."""
    t = maintenant()
    if resilie(e):
        raise HTTPException(409, "Cet espace est déjà résilié.")
    if nom.strip() != e.slug:
        raise HTTPException(422, {"champ": "nom", "message": f"Tapez exactement l'adresse de l'espace : {e.slug}"})
    a_signer, anciens, retenus = [], [], []
    for a, p in await _agents(s, e.id):
        if declare(p, FERMER) is None:
            anciens.append({"id": a.id, "hote": a.hote, "version": a.version})
            continue
        o = await _fermeture(s, a, ("retenu",), t)
        if o is None:
            a_signer.append({"id": a.id, "hote": a.hote})
        else:
            retenus.append(o)
    if a_signer:
        raise HTTPException(
            409,
            {
                "code": "fermetures_a_signer",
                "agents": a_signer,
                "message": "Signez d'abord la fermeture de chaque agent : dès la résiliation, ils doivent refuser tout ordre.",
            },
        )
    e.resilie_le, e.resilie_par = t, c.utilisateur.id
    e.formule_suivante = e.formule_suivante_le = None
    # Les ordres en cours sont abandonnés : rien d'autre ne partira plus vers les agents.
    ouverts = (await s.execute(select(Ordre).where(Ordre.espace_id == e.id, Ordre.statut.in_(OUVERTS), Ordre.action != FERMER))).scalars().all()
    for o in ouverts:
        o.statut = "abandoned"
        await journal.inscrire(s, e.id, "ordre.abandonne", {"ordre": o.id, "par": c.utilisateur.id, "raison": "résiliation de l'espace"})
    for inv in (await s.execute(select(Invitation).where(Invitation.espace_id == e.id, Invitation.utilisee_le.is_(None), Invitation.revoquee_le.is_(None)))).scalars():
        inv.revoquee_le = t
    facturation = await _arreter_facturation(s, e, t)
    await journal.inscrire(
        s,
        e.id,
        "espace.resilie",
        {
            "par": c.utilisateur.id,
            "nom": c.utilisateur.nom,
            "passkey": par_passkey[:16],
            "lecture_jusqua": lecture_jusqua(e),
            "fermetures": [o.id for o in retenus],
            "agents_anciens": [x["id"] for x in anciens],
            **facturation,
        },
    )
    for o in retenus:
        o.statut = "waiting"
        await journal.inscrire(
            s, e.id, "ordre.recu", {"ordre": o.id, "agent": o.agent_id, "action": o.action, "sha256": o.octets_sha256, "par": c.utilisateur.id, "raison": "résiliation"}
        )
    return {"retenus": [o.id for o in retenus], "anciens": anciens}


async def _arreter_facturation(s: AsyncSession, e: Espace, t: int) -> dict:
    """L'abonnement s'arrête sans remboursement (la période payée n'est pas rendue) ; plus rien n'est dû :
    facture à régler annulée, tentative en cours abandonnée (page du prestataire expirée)."""
    from .prestataires import PAR_NOM

    ab = (await s.execute(select(Abonnement).where(Abonnement.espace_id == e.id).with_for_update())).scalar_one_or_none()
    termine = False
    if ab is not None and ab.etat != "termine":
        ab.etat, ab.maj_le, ab.fin_motif, ab.grace_jusqua = "termine", t, "résiliation de l'espace", None
        termine = True
    annulees = []
    for f in (await s.execute(select(Facture).where(Facture.espace_id == e.id, Facture.etat.in_(("brouillon", "a_regler"))))).scalars():
        if f.etat == "a_regler":
            f.etat, f.annulee_le, f.motif = "annulee", t, "résiliation de l'espace : rien n'est dû"
            annulees.append(f.numero)
        else:
            f.etat = "abandonnee"
    for p in (await s.execute(select(Paiement).where(Paiement.espace_id == e.id, Paiement.etat == "en_attente"))).scalars():
        p.etat, p.detail, p.maj_le = "echoue", "abandonné à la résiliation de l'espace", t
        if p.reference and p.prestataire in PAR_NOM:
            try:
                await PAR_NOM[p.prestataire].expirer(p.reference)
            except Exception:  # le prestataire injoignable n'empêche pas de résilier ; un paiement tardif sera « en double »
                log.warning("résiliation : page de paiement %s non expirée", p.id)
    return {"abonnement_termine": termine, "factures_annulees": annulees}


async def rouvrir(s: AsyncSession, c: Courant, e: Espace) -> dict:
    """Pendant la lecture seule : l'espace revient, en Solo (l'abonnement arrêté ne reprend pas). Les fermetures
    pas encore remises aux agents sont abandonnées ; les agents déjà fermés attendent un core.space.reopen signé."""
    t = maintenant()
    if not resilie(e):
        raise HTTPException(409, "Cet espace n'est pas résilié.")
    if t >= lecture_jusqua(e):
        raise HTTPException(410, "Les 30 jours de lecture sont passés : l'espace va être supprimé.")
    e.resilie_le = e.resilie_par = None
    abandonnees = []
    for o in (await s.execute(select(Ordre).where(Ordre.espace_id == e.id, Ordre.action == FERMER, Ordre.statut.in_(OUVERTS)))).scalars():
        o.statut = "abandoned"
        abandonnees.append(o.id)
    if e.formule != "solo":
        await formules.changer(s, e, "solo", "defaut", c.utilisateur.id, "réouverture après résiliation", t)
    e.periode_payee_jusqua = None
    await journal.inscrire(s, e.id, "espace.rouvert", {"par": c.utilisateur.id, "nom": c.utilisateur.nom, "fermetures_abandonnees": abandonnees})
    return {"fermetures_abandonnees": abandonnees}


async def supprimer(s: AsyncSession, e: Espace, t: int) -> dict:
    """Suppression définitive : toutes les lignes de l'espace, sauf l'espace lui-même (anonymisé), ses factures
    et leurs règlements. Les tables filles sans `espace_id` partent par cascade."""
    from sqlalchemy import text

    # Même verrou que journal.inscrire : une écriture en cours pour cet espace finit avant, ou échoue après.
    await s.execute(text("SELECT pg_advisory_xact_lock(hashtext(:e))"), {"e": e.id})
    comptes = {}
    for table in reversed(Base.metadata.sorted_tables):
        if table.name in GARDEES or "espace_id" not in table.c:
            continue
        n = (await s.execute(table.delete().where(table.c.espace_id == e.id))).rowcount
        if n:
            comptes[table.name] = n
    slug = e.slug
    e.slug, e.nom = f"supprime-{e.id}"[:48], "Espace supprimé"
    e.avis_formule = e.formule_suivante = e.formule_suivante_le = e.periode_payee_jusqua = None
    # Plus aucune échéance ne doit le concerner (fin d'essai, retour programmé) : il n'a plus de formule à vivre.
    e.formule, e.formule_origine, e.essai_fin_le = "solo", "defaut", None
    e.supprime_le = t
    factures = (await s.execute(select(Facture.numero).where(Facture.espace_id == e.id, Facture.numero.is_not(None)))).scalars().all()
    return {"espace": slug, "id": e.id, "supprime_le": t, "lignes": comptes, "factures_gardees": list(factures)}


async def suppressions(t: int | None = None, slugs: list[str] | None = None) -> list[dict]:
    """Boucle du central (horloge injectable) : espaces résiliés dont la lecture seule est passée (tous, ou
    ceux de `slugs`)."""
    t = maintenant() if t is None else t
    limite = t - reglages().lecture_seule_j * JOUR
    faits = []
    async with fabrique()() as s:
        q = select(Espace.id).where(Espace.resilie_le.is_not(None), Espace.resilie_le <= limite, Espace.supprime_le.is_(None))
        if slugs:
            q = q.where(Espace.slug.in_(slugs))
        ids = (await s.execute(q)).scalars().all()
    for espace_id in ids:
        async with fabrique()() as s:
            e = await s.get(Espace, espace_id, with_for_update=True)
            if e is None or e.supprime_le is not None or e.resilie_le is None or e.resilie_le > limite:
                continue
            agents = (await s.execute(select(Agent.id).where(Agent.espace_id == e.id))).scalars().all()
            r = await supprimer(s, e, t)
            await s.commit()
            faits.append(r)
        await _deconnecter(agents)
        log.info("espace %s supprimé définitivement (%s)", r["espace"], r["lignes"])
    return faits


async def _deconnecter(agents: list[str]) -> None:
    """Les agents d'un espace supprimé n'ont plus d'identité au central : leur canal est fermé."""
    import contextlib

    from .connexions import registre

    for a in agents:
        ws = registre._canaux.get(a)
        if ws is not None:
            with contextlib.suppress(Exception):
                await ws.close(4403, "espace supprimé")
