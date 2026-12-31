"""Lot 5 : alertes, état des sondes et des certificats, webhook de l'espace, page de statut publique.

Rien ici n'ordonne quoi que ce soit à un agent : prendre en main, mettre en sommeil ou résoudre une
alerte ne change que l'alerte. Agir reste un ordre signé par passkey.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, surveillance, webhooks
from .auth import Courant, courant
from .config import reglages
from .crypto import maintenant
from .db import session
from .modeles import Agent, AgregatSonde, Alerte, Certificat, Espace, LivraisonWebhook, Projet, Sonde, Webhook

r = APIRouter(prefix="/v1", tags=["surveillance"])
SOMMEILS = {3600, 4 * 3600, 24 * 3600, 7 * 24 * 3600}


class Sommeil(BaseModel):
    duree_s: int = Field(description="1 h, 4 h, 24 h ou 7 jours")


class ReglageWebhook(BaseModel):
    url: str = Field(max_length=500)


class ReglageStatut(BaseModel):
    public: bool


# ── Lectures pour la console ────────────────────────────────────────────────
def vue_sonde(x: Sonde, t: int) -> dict:
    perimee = t - x.derniere > max(3 * x.intervalle, 120)
    return {
        "id": x.id,
        "projet": x.projet,
        "cle": x.cle,
        "service": x.service,
        "env": x.env,
        "kind": x.kind,
        "cible": x.cible,
        "ok": x.ok,
        "perimee": perimee,
        "code": x.code,
        "latence_ms": x.latence_ms,
        "erreur": x.erreur,
        "echecs": x.echecs,
        "depuis": x.depuis,
        "derniere": x.derniere,
        "intervalle": x.intervalle,
        "recentes": x.recentes or [],
    }


def vue_certificat(c: Certificat, t: int) -> dict:
    j = surveillance.jugement_certificat(c, t)
    return {
        "hote": c.hote,
        "projet": c.projet,
        "service": c.service,
        "env": c.env,
        "tls": c.tls,
        "expire_le": c.expire_le,
        "emis_le": c.emis_le,
        "emetteur": c.emetteur,
        "valide": c.valide,
        "erreur": c.erreur,
        "releve_le": c.releve_le,
        "gravite": j[0] if j else None,
    }


async def sondes_de(s: AsyncSession, espace_id: str, projet: str | None = None) -> list[Sonde]:
    q = select(Sonde).where(Sonde.espace_id == espace_id, Sonde.active.is_(True))
    if projet is not None:
        q = q.where(Sonde.projet == projet)
    return list((await s.execute(q.order_by(Sonde.projet, Sonde.service, Sonde.env))).scalars().all())


async def certificats_de(s: AsyncSession, espace_id: str, projet: str | None = None) -> list[Certificat]:
    q = select(Certificat).where(Certificat.espace_id == espace_id)
    if projet is not None:
        q = q.where(Certificat.projet == projet)
    return list((await s.execute(q.order_by(Certificat.hote))).scalars().all())


def regles() -> dict:
    g = reglages()
    return {"sonde_echecs": g.sonde_echecs, "muet_s": g.muet_s, "cert_alerte_j": g.cert_alerte_j, "cert_panne_j": g.cert_panne_j}


@r.get("/surveillance")
async def etat(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Toutes les sondes actives et tous les certificats de l'espace, avec les seuils des règles."""
    t = maintenant()
    return {
        "sondes": [vue_sonde(x, t) for x in await sondes_de(s, c.espace_id)],
        "certificats": [vue_certificat(x, t) for x in await certificats_de(s, c.espace_id)],
        "regles": regles(),
    }


async def compte(s: AsyncSession, espace_id: str) -> dict:
    lignes = (await s.execute(select(Alerte.etat, func.count()).where(Alerte.espace_id == espace_id, Alerte.etat.in_(surveillance.ACTIVES)).group_by(Alerte.etat))).all()
    n = dict(lignes)
    return {"ouvertes": n.get("ouverte", 0), "prises": n.get("prise", 0), "sommeil": n.get("sommeil", 0)}


@r.get("/alertes/compte")
async def compter(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await compte(s, c.espace_id)


@r.get("/alertes")
async def lister(etat: str | None = None, projet: str | None = None, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """`etat` : actives (défaut), resolues, ou un état précis. Les résolues : 100 dernières."""
    q = select(Alerte).where(Alerte.espace_id == c.espace_id)
    if etat in (None, "", "actives"):
        q = q.where(Alerte.etat.in_(surveillance.ACTIVES)).order_by(Alerte.ouverte_le.desc())
    elif etat == "resolues":
        q = q.where(Alerte.etat == "resolue").order_by(Alerte.resolue_le.desc()).limit(100)
    else:
        q = q.where(Alerte.etat == etat).order_by(Alerte.ouverte_le.desc())
    if projet:
        q = q.where(Alerte.projet == projet)
    lignes = (await s.execute(q.limit(200))).scalars().all()
    # Lot N12 (§64) : la procédure proposée par un lien règle → procédure, pour une alerte active (rien n'est lancé).
    from . import runbooks

    props = await runbooks.propositions(s, c.espace_id, [a for a in lignes if a.etat in surveillance.ACTIVES])
    return {
        "alertes": [{**surveillance.vue_alerte(a), "procedure_proposee": props.get(a.id)} for a in lignes],
        "compte": await compte(s, c.espace_id),
        "regles": regles(),
    }


async def _alerte(s: AsyncSession, c: Courant, alerte_id: str) -> Alerte:
    a = (await s.execute(select(Alerte).where(Alerte.id == alerte_id).with_for_update())).scalar_one_or_none()
    if a is None or a.espace_id != c.espace_id:
        raise HTTPException(404, "Alerte inconnue.")
    if a.etat == "resolue":
        raise HTTPException(409, "Cette alerte est déjà résolue.")
    return a


async def _changer(s: AsyncSession, a: Alerte, nom: str, **extra) -> dict:
    effets: surveillance.Effets = []
    a.maj_le = maintenant()
    await surveillance._evenement(s, effets, a, nom, **extra)
    await s.commit()
    webhooks.notifier(effets)
    return surveillance.vue_alerte(a)


@r.post("/alertes/{alerte_id}/prise")
async def prendre(alerte_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    a = await _alerte(s, c, alerte_id)
    a.etat, a.prise_par, a.prise_par_nom, a.sommeil_jusqua = "prise", c.utilisateur.id, c.utilisateur.nom, None
    return await _changer(s, a, "prise_en_main", par=c.utilisateur.id)


@r.post("/alertes/{alerte_id}/sommeil")
async def endormir(alerte_id: str, d: Sommeil, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    if d.duree_s not in SOMMEILS:
        raise HTTPException(422, "Durée de sommeil : 1 h, 4 h, 24 h ou 7 jours.")
    a = await _alerte(s, c, alerte_id)
    if a.regle == "urgence":
        # Lot L (§50) : l'alerte d'un accès d'urgence ne s'endort pas ; elle se ferme par la revue après coup.
        raise HTTPException(409, "L'alerte d'un accès d'urgence ne s'endort pas : elle se ferme par la revue après coup (écran Accès d'urgence).")
    a.etat, a.sommeil_jusqua = "sommeil", maintenant() + d.duree_s
    return await _changer(s, a, "en_sommeil", par=c.utilisateur.id, jusqua=a.sommeil_jusqua)


@r.post("/alertes/{alerte_id}/reveil")
async def reveiller(alerte_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    a = await _alerte(s, c, alerte_id)
    if a.etat != "sommeil":
        raise HTTPException(409, "Cette alerte n'est pas en sommeil.")
    a.etat, a.sommeil_jusqua = "ouverte", None
    return await _changer(s, a, "reveillee", raison="manuelle", par=c.utilisateur.id)


@r.post("/alertes/{alerte_id}/resolution")
async def resoudre(alerte_id: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Résolution manuelle (une exécution en échec, typiquement). Si la condition persiste — une sonde
    toujours en échec —, la règle rouvre une NOUVELLE alerte à la mesure suivante."""
    a = await _alerte(s, c, alerte_id)
    if a.regle in ("urgence", "revue"):
        # Lot L (§50) : une urgence se ferme par sa revue après coup ; une revue en retard, par la clôture de la campagne.
        raise HTTPException(409, "Cette alerte se ferme par la revue (écran Accès d'urgence ou Revue des accès), pas à la main.")
    t = maintenant()
    a.etat, a.resolue_le, a.cause, a.sommeil_jusqua = "resolue", t, "manuelle", None
    return await _changer(s, a, "resolue", cause="manuelle", par=c.utilisateur.id)


# ── Webhook de l'espace ─────────────────────────────────────────────────────
def _vue_livraison(x: LivraisonWebhook) -> dict:
    return {
        "id": x.id,
        "evenement": x.evenement,
        "alerte": x.alerte_id,
        "at": x.at,
        "ok": x.ok,
        "statut_http": x.statut_http,
        "duree_ms": x.duree_ms,
        "tentatives": x.tentatives,
        "erreur": x.erreur,
    }


@r.get("/webhook")
async def lire_webhook(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    w = await s.get(Webhook, c.espace_id)
    if w is None:
        return {"webhook": None, "livraisons": []}
    livs = (await s.execute(select(LivraisonWebhook).where(LivraisonWebhook.espace_id == c.espace_id).order_by(LivraisonWebhook.at.desc()).limit(10))).scalars().all()
    # Le secret n'est JAMAIS renvoyé : seulement son début, pour reconnaître lequel est en place.
    return {
        "webhook": {"url": w.url, "cree_le": w.cree_le, "secret_debut": w.secret[:10], "desactive_le": w.desactive_le},
        "livraisons": [_vue_livraison(x) for x in livs],
    }


@r.put("/webhook")
async def regler_webhook(d: ReglageWebhook, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Enregistre l'adresse et génère un NOUVEAU secret, renvoyé cette fois seulement."""
    try:
        url = await webhooks.verifier_adresse(d.url)
    except webhooks.AdresseRefusee as e:
        raise HTTPException(422, {"champ": "url", "message": str(e)}) from e
    w = await s.get(Webhook, c.espace_id)
    secret, t = webhooks.nouveau_secret(), maintenant()
    if w is None:
        w = Webhook(espace_id=c.espace_id, url=url, secret=secret, cree_le=t, cree_par=c.utilisateur.id)
        s.add(w)
    else:
        # Réenregistrer réactive un webhook désactivé par l'exploitant (nouvelle adresse vérifiée, nouveau secret).
        w.url, w.secret, w.cree_le, w.cree_par, w.desactive_le = url, secret, t, c.utilisateur.id, None
    await journal.inscrire(s, c.espace_id, "webhook.configure", {"url": url, "secret_debut": secret[:10], "par": c.utilisateur.id})
    return {"url": url, "secret": secret, "cree_le": t}


@r.delete("/webhook")
async def retirer_webhook(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    w = await s.get(Webhook, c.espace_id)
    if w is None:
        raise HTTPException(404, "Aucun webhook.")
    await s.delete(w)
    await journal.inscrire(s, c.espace_id, "webhook.retire", {"url": w.url, "par": c.utilisateur.id})
    return {"retire": True}


@r.post("/webhook/essai")
async def essayer_webhook(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Envoie tout de suite un événement « webhook.essai » et renvoie le compte rendu."""
    if await s.get(Webhook, c.espace_id) is None:
        raise HTTPException(404, "Aucun webhook.")
    return await webhooks.livrer_maintenant(c.espace_id, "webhook.essai", None)


# ── Page de statut : réglage (console) ──────────────────────────────────────
@r.get("/statut")
async def lire_statut(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    e = await s.get(Espace, c.espace_id)
    projets = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id).order_by(Projet.nom))).scalars().all()
    return {"slug": e.slug, "chemin": f"/statut/{e.slug}", "projets": [{"nom": p.nom, "libelle": p.libelle or p.nom, "public": bool(p.statut_public)} for p in projets]}


@r.post("/projets/{nom}/statut")
async def regler_statut(nom: str, d: ReglageStatut, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None:
        raise HTTPException(404, "Projet inconnu.")
    if bool(p.statut_public) != d.public:
        p.statut_public = d.public
        await journal.inscrire(s, c.espace_id, "statut.publie" if d.public else "statut.retire", {"projet": p.nom, "par": c.utilisateur.id})
    return {"nom": p.nom, "public": p.statut_public}


# ── Page de statut publique (aucune session) ────────────────────────────────
JOURS_PUBLICS = 90


def _classe_jour(mesures: int, echecs: int) -> str:
    """Barre d'un jour : « ok » ≥ 99,5 %, « a » (dégradé) ≥ 95 %, « r » (incident) en dessous, « » sans mesure."""
    if not mesures:
        return ""
    d = (mesures - echecs) / mesures
    return "ok" if d >= 0.995 else "a" if d >= 0.95 else "r"


@r.get("/public/statut/{slug}", tags=["public"])
async def statut_public(slug: str, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    """Disponibilité des services des projets publiés par l'espace. Lecture seule, sans session.

    Ne contient AUCUNE donnée sensible : ni adresse sondée, ni domaine, ni hôte, ni sortie, ni message
    d'erreur, ni identifiant interne. Seulement : libellés, nom du service, état, disponibilité par jour
    et incidents (début, fin)."""
    e = (await s.execute(select(Espace).where(Espace.slug == slug[:48]))).scalar_one_or_none()
    projets = (await s.execute(select(Projet).where(Projet.espace_id == e.id, Projet.statut_public.is_(True)).order_by(Projet.nom))).scalars().all() if e else []
    if not projets:
        raise HTTPException(404, "Aucune page de statut publique à cette adresse.")
    t = maintenant()
    aujourdhui = t // surveillance.JOUR * surveillance.JOUR
    premier = aujourdhui - (JOURS_PUBLICS - 1) * surveillance.JOUR
    sortie, en_panne, incidents = [], 0, []
    for p in projets:
        agent = await s.get(Agent, p.agent_id) if p.agent_id else None
        muet = agent is None or agent.statut != "approved" or agent.dernier_signe is None or t - agent.dernier_signe > reglages().muet_s
        composants = []
        for x in await sondes_de(s, e.id, p.nom):
            if agent is None or x.agent_id != agent.id:
                continue
            aggs = (
                (await s.execute(select(AgregatSonde).where(AgregatSonde.sonde_id == x.id, AgregatSonde.pas == surveillance.JOUR, AgregatSonde.debut >= premier)))
                .scalars()
                .all()
            )
            par_jour = {g.debut: g for g in aggs}
            jours = []
            for k in range(JOURS_PUBLICS):
                g = par_jour.get(premier + k * surveillance.JOUR)
                jours.append(_classe_jour(g.mesures, g.echecs) if g else "")
            mesures = sum(g.mesures for g in aggs)
            echecs = sum(g.echecs for g in aggs)
            perimee = muet or t - x.derniere > max(3 * x.intervalle, 120)
            etat_ = "inconnu" if perimee else "ok" if x.ok else "panne"
            en_panne += etat_ == "panne"
            composants.append(
                {
                    "nom": surveillance._nom_sonde(x.service, x.env),
                    "etat": etat_,
                    "disponibilite": round(100 * (mesures - echecs) / mesures, 2) if mesures else None,
                    "jours": jours,
                }
            )
        sortie.append({"nom": p.libelle or p.nom, "composants": composants})
        # Incidents : alertes « sonde » de ce projet, 30 derniers jours (titre réécrit, sans détail).
        als = (
            (
                await s.execute(
                    select(Alerte)
                    .where(Alerte.espace_id == e.id, Alerte.projet == p.nom, Alerte.regle == "sonde", Alerte.ouverte_le >= t - 30 * surveillance.JOUR)
                    .order_by(Alerte.ouverte_le.desc())
                    .limit(20)
                )
            )
            .scalars()
            .all()
        )
        for a in als:
            d = a.donnees or {}
            nom = surveillance._nom_sonde(str(d.get("service", "service")), str(d.get("env", "")))
            fin = a.resolue_le if a.etat == "resolue" else None
            incidents.append({"projet": p.libelle or p.nom, "service": nom, "debut": a.ouverte_le, "fin": fin, "en_cours": a.etat != "resolue"})
    incidents.sort(key=lambda i: i["debut"], reverse=True)
    reponse.headers["Cache-Control"] = "public, max-age=30"
    return {
        "espace": e.nom,
        "maj_le": t,
        "en_panne": en_panne,
        "premier_jour": premier,
        "projets": sortie,
        "incidents": incidents[:20],
    }
