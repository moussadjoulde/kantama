"""Domaine et marque personnalisés (lot E, docs/protocole-central-agent.md §43, D154 à D163).

GET    /v1/tls/autorise?domain=…        (sans session) 200 si le domaine est vérifié : pour le proxy qui émet les certificats
GET    /v1/hote                         (sans session) ce que sert cet hôte : principal, ou domaine d'un espace et sa marque
GET    /v1/domaine                      état : droit, domaine, enregistrement DNS, vérification, agents, marque
POST   /v1/domaine {nom}                ajoute le domaine (jeton de vérification)                 gestionnaire, Entreprise
POST   /v1/domaine/verification         requête DNS réelle : TXT _kantama.<domaine>               gestionnaire, Entreprise
POST   /v1/domaine/activation {conf.}   le central sert ce domaine ; prépare core.rp.add          gestionnaire, Entreprise, passkey
POST   /v1/domaine/diffusion            (re)prépare core.rp.add pour les agents qui ne l'ont pas    gestionnaire
POST   /v1/domaine/arrivee {conf.}      ticket d'arrivée (5 min, usage unique) pour créer une passkey sur le domaine
POST   /v1/domaine/arrivee/options      (sur le domaine, sans session) ticket → options d'inscription WebAuthn
POST   /v1/domaine/arrivee/verifier     (sur le domaine) passkey créée sur ce RP ID, session ouverte sur ce domaine
DELETE /v1/domaine {conf.}              retire le domaine ; prépare core.rp.remove                gestionnaire, passkey
GET    /v1/marque                       marque de l'hôte (domaine) ou de l'espace de la session
PUT    /v1/marque {nom?, couleur?}      gestionnaire, Entreprise
PUT    /v1/marque/logo                  corps brut PNG ou SVG (assaini)                           gestionnaire, Entreprise
DELETE /v1/marque/logo | /v1/marque     gestionnaire (retirer reste permis après un retour à une formule inférieure)
GET    /v1/marque/logo                  logo servi avec une politique de sécurité stricte

Formule (D160) : ajouter, vérifier, activer un domaine et changer la marque demandent le droit
`domaine_personnalise` (Entreprise, sinon 402). Après un retour à une formule inférieure, le domaine et la
marque sont GARDÉS ET FIGÉS : connexion, signature et ordres continuent ; seuls le retrait et l'arrivée d'un
nouvel appareil restent possibles. Rien n'est coupé.
"""

from __future__ import annotations

import secrets

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, domaines, equipe, formules, journal, marque, passkeys
from .auth import Courant, courant, ouvrir
from .config import reglages, url_console
from .crypto import b64, identifiant, maintenant, sha256
from .db import session
from .modeles import Agent, Defi, Domaine, Espace, Marque, Ordre, Passkey, SessionOuverte, Utilisateur

r = APIRouter(prefix="/v1", tags=["domaine"])


class Ajout(BaseModel):
    nom: str = Field(max_length=300)


class AvecConfirmation(BaseModel):
    confirmation: confirmations.Confirmation


class Ticket(BaseModel):
    ticket: str = Field(max_length=128)
    libelle: str = Field(default="Cet appareil", min_length=1, max_length=120)


class Reponse(BaseModel):
    defi_id: str = Field(max_length=64)
    credential: dict


class ChangementMarque(BaseModel):
    nom: str | None = Field(default=None, max_length=200)
    couleur: str | None = Field(default=None, max_length=16)


def _droit(e: Espace) -> bool:
    return formules.droits(e).domaine_personnalise


def _exiger_droit(e: Espace, geste: str) -> None:
    if not _droit(e):
        d = formules.droits(e)
        raise HTTPException(
            402,
            {
                "code": "limite_formule",
                "ressource": "domaine",
                "formule": d.nom,
                "message": f"{geste} : réservé à la formule Entreprise. Un domaine et une marque déjà en place restent tels quels (figés), rien n'est coupé.",
            },
        )


async def _espace(s: AsyncSession, c: Courant, verrou: bool = False) -> Espace:
    return await s.get(Espace, c.espace_id, with_for_update=verrou)


async def _vue_agents(s: AsyncSession, e: Espace, d: Domaine | None) -> list[dict]:
    from .cycle import _agents

    sortie = []
    for a, p in await _agents(s, e.id):
        en_cours = None
        if d is not None:
            o = await _ordre_rp(s, a, "core.rp.add", d.nom)
            if o is not None:
                en_cours = {"id": o.id, "statut": o.statut, "expire_le": o.expire_le}
        sortie.append(
            {
                "id": a.id,
                "hote": a.hote,
                "projet": p.nom if p else None,
                "version": a.version,
                "sait": domaines.agent_sait(a),
                "connait": bool(d) and domaines.agent_connait(a, d.nom),
                "ordre": en_cours,
            }
        )
    return sortie


async def _ordre_rp(s: AsyncSession, a: Agent, action: str, nom: str) -> Ordre | None:
    """Ordre core.rp.* encore signable ou en route pour cet agent et ce domaine (le plus récent)."""
    t = maintenant()
    lignes = (
        (
            await s.execute(
                select(Ordre)
                .where(Ordre.agent_id == a.id, Ordre.action == action, Ordre.statut.in_(("draft", "waiting", "sent")), Ordre.expire_le > t)
                .order_by(Ordre.cree_le.desc())
            )
        )
        .scalars()
        .all()
    )
    import json

    from .crypto import de64

    for o in lignes:
        try:
            if json.loads(de64(o.octets)).get("params", {}).get("rp_id") == nom:
                return o
        except (ValueError, TypeError):
            continue
    return None


async def _marque(s: AsyncSession, espace_id: str) -> Marque | None:
    return await s.get(Marque, espace_id)


async def vue(s: AsyncSession, c: Courant) -> dict:
    e = await _espace(s, c)
    d = await domaines.domaine_de(s, e.id)
    m = await _marque(s, e.id)
    droit = _droit(e)
    dom = None
    if d is not None:
        dom = {
            "nom": d.nom,
            "enregistrement": domaines.enregistrement(d.nom, d.jeton),
            "cible": domaines.cible(),
            "origine": domaines.origine(d.nom),
            "cree_le": d.cree_le,
            "verifie_le": d.verifie_le,
            "verification": d.verification,
            "actif_le": d.actif_le,
        }
    return {
        "droit": droit,
        "formule": formules.droits(e).libelle,
        # Retour à une formule inférieure (D160) : ce qui existe reste en place, figé.
        "fige": not droit and (d is not None or m is not None),
        "gestionnaire": await equipe.gestionnaire(s, c.utilisateur),
        "principal": url_console(),
        "ici": domaines.domaine_courant(),
        "domaine": dom,
        "agents": await _vue_agents(s, e, d),
        "marque": marque.vue(m, droit) or {"nom": None, "couleur": None, "logo": None, "logo_type": None, "propulse_par": "Kantama", "figee": not droit},
        "mes_passkeys_ici": (
            len((await s.execute(select(Passkey.id).where(Passkey.utilisateur_id == c.utilisateur.id, Passkey.rp_id == d.nom))).scalars().all()) if d else 0
        ),
    }


# ── Hôte (console, sans session) ───────────────────────────────────────────
@r.get("/hote")
async def hote(s: AsyncSession = Depends(session, scope="function")):
    """Ce que sert l'hôte de la requête (en-tête X-Kantama-Hote posé par la console). Un hôte inconnu n'arrive
    jamais ici (421 du middleware). Lu par la console avant de rendre une page."""
    rp = domaines.courant()
    if rp.domaine is None:
        return {"principal": True, "domaine": None, "rp_id": rp.rp_id, "marque": None}
    e = await s.get(Espace, rp.espace_id)
    m = await _marque(s, e.id)
    return {"principal": False, "domaine": rp.domaine, "rp_id": rp.rp_id, "espace": {"slug": e.slug, "nom": e.nom}, "marque": marque.vue(m, _droit(e))}


@r.get("/tls/autorise")
async def tls_autorise(domain: str = "", s: AsyncSession = Depends(session, scope="function")):
    """Pour le proxy de l'exploitant qui émet les certificats à la demande (Caddy `on_demand_tls { ask … }`) :
    200 seulement pour un domaine VÉRIFIÉ d'un espace existant, sinon 404. Le central n'émet aucun certificat."""
    from .config import hote_de

    nom = hote_de(domain)
    d = (
        await s.execute(
            select(Domaine).join(Espace, Espace.id == Domaine.espace_id).where(Domaine.nom == nom, Domaine.verifie_le.is_not(None), Espace.supprime_le.is_(None))
        )
    ).scalar_one_or_none()
    if d is None:
        raise HTTPException(404, "Domaine non vérifié.")
    return {"ok": True}


# ── Domaine ────────────────────────────────────────────────────────────────
@r.get("/domaine")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await vue(s, c)


@r.post("/domaine", status_code=201)
async def ajouter(a: Ajout, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await _espace(s, c, verrou=True)
    _exiger_droit(e, "Un domaine personnalisé")
    nom = domaines.normaliser(a.nom)
    if await domaines.domaine_de(s, e.id) is not None:
        raise HTTPException(409, "Cet espace a déjà un domaine : retirez-le avant d'en ajouter un autre.")
    if (await s.execute(select(Domaine).where(Domaine.nom == nom, Domaine.verifie_le.is_not(None)))).scalar_one_or_none():
        # D155 : un domaine vérifié n'appartient qu'à un espace. Une demande NON vérifiée n'empêche personne.
        raise HTTPException(409, {"code": "domaine_pris", "message": "Ce domaine est déjà relié à un autre espace."})
    d = Domaine(id=identifiant("dom"), espace_id=e.id, nom=nom, jeton=domaines.nouveau_jeton(), cree_le=maintenant(), cree_par=c.utilisateur.id)
    s.add(d)
    await journal.inscrire(s, e.id, "domaine.ajoute", {"domaine": nom, "par": c.utilisateur.id})
    await s.flush()
    return await vue(s, c)


@r.post("/domaine/verification")
async def verifier(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await _espace(s, c, verrou=True)
    d = await domaines.domaine_de(s, e.id)
    if d is None:
        raise HTTPException(404, "Aucun domaine à vérifier.")
    if d.verifie_le is None:
        _exiger_droit(e, "La vérification d'un domaine")
    resultat = await domaines.verifier_dns(d.nom, d.jeton)
    t = maintenant()
    d.verification = {"at": t, **resultat}
    if resultat["ok"] and d.verifie_le is None:
        # Verrou de la ligne du nom : deux espaces qui prouvent le même domaine au même instant → un seul gagne
        # (l'index unique partiel le garantit aussi en base).
        autre = (await s.execute(select(Domaine).where(Domaine.nom == d.nom, Domaine.verifie_le.is_not(None), Domaine.id != d.id))).scalar_one_or_none()
        if autre is not None:
            d.verification = {"at": t, "ok": False, "raison": "domaine déjà relié à un autre espace", "trouve": resultat["trouve"]}
            await s.commit()
            raise HTTPException(409, {"code": "domaine_pris", "message": "Ce domaine est déjà relié à un autre espace."})
        d.verifie_le = t
        await journal.inscrire(s, e.id, "domaine.verifie", {"domaine": d.nom, "par": c.utilisateur.id})
    elif not resultat["ok"]:
        await journal.inscrire(s, e.id, "domaine.verification_echouee", {"domaine": d.nom, "raison": resultat["raison"], "par": c.utilisateur.id})
    await s.flush()
    return await vue(s, c)


async def _preparer_rp(s: AsyncSession, c: Courant, action: str, params: dict, nom: str) -> tuple[list, list]:
    """Un ordre `action` (core.rp.add / core.rp.remove) par agent approuvé qui le déclare. Le central PRÉPARE,
    un gestionnaire relit et signe, l'agent exécute : jamais l'inverse (D156)."""
    from .cycle import _agents, declare
    from .routes_ordres import Preparation, preparer_ordre

    ordres, sans = [], []
    for a, p in await _agents(s, c.espace_id):
        if p is None:
            continue
        if declare(p, action) is None:
            sans.append({"agent": a.id, "hote": a.hote, "projet": p.nom, "raison": "Agent à mettre à jour : il ne connaît pas les domaines personnalisés."})
            continue
        # Domaine épinglé de l'agent (changement de domaine principal) : déjà accepté, jamais un core.rp.add.
        connu = domaines.accepte(a, nom) if action == "core.rp.add" else domaines.agent_connait(a, nom)
        if (action == "core.rp.add" and connu) or (action == "core.rp.remove" and not connu):
            continue
        deja = await _ordre_rp(s, a, action, nom)
        if deja is not None:
            ordres.append({"id": deja.id, "projet": p.nom, "agent": a.id, "hote": a.hote})
            continue
        try:
            o, _ = await preparer_ordre(s, c, Preparation(projet=p.nom, env=(p.environnements or ["production"])[0], action=action, params=params))
            ordres.append({"id": o.id, "projet": p.nom, "agent": a.id, "hote": a.hote})
        except HTTPException as err:
            sans.append({"agent": a.id, "hote": a.hote, "projet": p.nom, "raison": err.detail if isinstance(err.detail, str) else str(err.detail)})
    return ordres, sans


@r.post("/domaine/activation")
async def activer(d_: AvecConfirmation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    domaines.exiger_principal("L'activation d'un domaine")
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await _espace(s, c, verrou=True)
    _exiger_droit(e, "L'activation d'un domaine")
    d = await domaines.domaine_de(s, e.id)
    if d is None or d.verifie_le is None:
        raise HTTPException(409, "Vérifiez d'abord le domaine (enregistrement DNS).")
    await confirmations.verifier(s, c, d_.confirmation, "domaine.activation", d.nom)
    if d.actif_le is None:
        d.actif_le, d.actif_par = maintenant(), c.utilisateur.id
        await journal.inscrire(s, e.id, "domaine.active", {"domaine": d.nom, "origine": domaines.origine(d.nom), "par": c.utilisateur.id})
    ordres, sans = await _preparer_rp(s, c, "core.rp.add", {"rp_id": d.nom, "origins": domaines.origine(d.nom)}, d.nom)
    await s.flush()
    domaines.oublier()
    return {**await vue(s, c), "ordres": ordres, "sans_ordre": sans}


@r.post("/domaine/diffusion")
async def diffuser(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Agents enrôlés après l'activation, ou ordre échu : prépare de nouveau core.rp.add là où il manque. Permis
    aussi après un retour à une formule inférieure : un domaine gardé doit continuer de fonctionner (D160)."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await _espace(s, c)
    d = await domaines.domaine_de(s, e.id)
    if d is None or d.actif_le is None:
        raise HTTPException(409, "Aucun domaine activé.")
    ordres, sans = await _preparer_rp(s, c, "core.rp.add", {"rp_id": d.nom, "origins": domaines.origine(d.nom)}, d.nom)
    return {"ordres": ordres, "sans_ordre": sans}


async def _sso_obligatoire(s: AsyncSession, u: Utilisateur) -> None:
    """D157 et D167 (révisées le 2026-11-17) : l'arrivée sur le domaine ouvre une session par passkey seule ; sous SSO
    obligatoire, elle suit donc la règle de la connexion : refusée (403 `sso_obligatoire`), sauf au propriétaire. Un
    membre soumis au SSO entre sur le domaine par le fournisseur, et y crée sa passkey depuis cette session (lot F)."""
    from . import routes_sso

    if await routes_sso.obligatoire_pour(s, u):
        raise routes_sso.refus_obligatoire(await routes_sso.fournisseur(s, u.espace_id))


@r.post("/domaine/arrivee")
async def arrivee(d_: AvecConfirmation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Ticket pour créer une passkey sur le domaine (D157) : on ne peut pas s'y connecter avec les passkeys du
    domaine principal (autre RP ID). Confirmation forte par une passkey de la personne, ici ; le ticket (32 octets,
    5 minutes, usage unique, gardé haché) part dans le fragment de l'URL (jamais envoyé au serveur ni au Referer)."""
    domaines.exiger_principal("Le passage vers votre domaine")
    if c.passkey_id.startswith("secours:"):
        raise HTTPException(403, "Une session ouverte par code de secours ne crée pas d'appareil sur un autre domaine.")
    await _sso_obligatoire(s, c.utilisateur)
    e = await _espace(s, c)
    d = await domaines.domaine_de(s, e.id)
    if d is None or d.actif_le is None:
        raise HTTPException(409, "Le domaine n'est pas encore activé.")
    await confirmations.verifier(s, c, d_.confirmation, "domaine.arrivee", d.nom)
    ticket = secrets.token_bytes(32)
    t = maintenant()
    s.add(
        Defi(
            id=sha256(ticket).hex()[:32],
            but="arrivee",
            defi=secrets.token_bytes(32),
            donnees={"utilisateur": c.utilisateur.id, "domaine": d.nom},
            expire_le=t + reglages().arrivee_duree_s,
        )
    )
    await journal.inscrire(s, e.id, "domaine.arrivee_preparee", {"domaine": d.nom, "par": c.utilisateur.id})
    return {"url": f"{domaines.origine(d.nom)}/arrivee#t={b64(ticket)}", "expire_le": t + reglages().arrivee_duree_s}


@r.post("/domaine/arrivee/options")
async def arrivee_options(tk: Ticket, s: AsyncSession = Depends(session, scope="function")):
    rp = domaines.courant()
    if rp.domaine is None:
        raise HTTPException(403, "Ouvrez ce lien sur votre domaine.")
    from .crypto import de64

    try:
        brut = de64(tk.ticket)
    except ValueError as err:
        raise HTTPException(404, "Ticket inconnu ou expiré : recommencez depuis la console principale.") from err
    x = await s.get(Defi, sha256(brut).hex()[:32])
    if x is None or x.but != "arrivee" or x.expire_le < maintenant() or x.donnees.get("domaine") != rp.domaine:
        raise HTTPException(404, "Ticket inconnu ou expiré : recommencez depuis la console principale.")
    u = await s.get(Utilisateur, x.donnees["utilisateur"])
    await s.delete(x)  # usage unique : brûlé ici, même si la passkey n'est jamais créée
    if u is None or u.retire_le is not None or u.etat != "actif" or u.espace_id != rp.espace_id:
        await s.commit()
        raise HTTPException(403, "Ce compte ne peut pas entrer sur ce domaine.")
    try:
        await _sso_obligatoire(s, u)  # SSO devenu obligatoire depuis le ticket
    except HTTPException:
        await s.commit()  # le ticket reste brûlé
        raise
    existantes = (await s.execute(select(Passkey.id).where(Passkey.utilisateur_id == u.id, Passkey.rp_id == rp.domaine))).scalars().all()
    df = await passkeys.nouveau_defi(s, "arrivee_pk", {"utilisateur": u.id, "domaine": rp.domaine, "libelle": tk.libelle})
    return {**passkeys.options_inscription(df, u.handle, u.email, u.nom, list(existantes)), "nom": u.nom}


@r.post("/domaine/arrivee/verifier", status_code=201)
async def arrivee_verifier(rep: Reponse, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    rp = domaines.courant()
    df = await passkeys.consommer_defi(s, rep.defi_id, "arrivee_pk")
    if rp.domaine is None or df.donnees.get("domaine") != rp.domaine:
        raise HTTPException(403, "Ce défi concerne un autre domaine.")
    u = await s.get(Utilisateur, df.donnees["utilisateur"])
    if u is None or u.retire_le is not None or u.espace_id != rp.espace_id:
        raise HTTPException(403, "Ce compte ne peut pas entrer sur ce domaine.")
    await _sso_obligatoire(s, u)  # aucune passkey créée, aucune session ouverte
    pk = passkeys.verifier_inscription(df, rep.credential)
    if await s.get(Passkey, pk["id"]):
        raise HTTPException(409, "Cette passkey est déjà enregistrée.")
    t = maintenant()
    libelle = df.donnees.get("libelle") or "Cet appareil"
    s.add(
        Passkey(
            id=pk["id"],
            utilisateur_id=u.id,
            cle_cose=pk["cose"],
            cle_spki=pk["spki"],
            alg=pk["alg"],
            libelle=libelle,
            compteur=pk["compteur"],
            cree_le=t,
            utilise_le=t,
            rp_id=rp.domaine,
        )
    )
    await s.flush()
    await journal.inscrire(
        s, u.espace_id, "passkey.ajoutee", {"passkey": pk["id"][:16], "libelle": libelle, "par": u.id, "via": f"arrivée sur {rp.domaine}", "domaine": rp.domaine}
    )
    await ouvrir(s, reponse, u.id, pk["id"])
    return {"passkey": {"id": pk["id"], "libelle": libelle, "domaine": rp.domaine}, "utilisateur": {"id": u.id, "nom": u.nom}}


@r.delete("/domaine")
async def retirer(d_: AvecConfirmation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Retire le domaine (permis dans toutes les formules : cela ne fait que réduire). Les sessions ouvertes sur
    lui sont fermées ; ses passkeys ne servent plus au central ; chaque agent qui l'avait accepté reçoit un
    core.rp.remove préparé (à signer). Refusé si un membre n'avait d'appareil que sur ce domaine (D159)."""
    domaines.exiger_principal("Le retrait du domaine")
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await _espace(s, c, verrou=True)
    d = await domaines.domaine_de(s, e.id)
    if d is None:
        raise HTTPException(404, "Aucun domaine.")
    await confirmations.verifier(s, c, d_.confirmation, "domaine.retrait", d.nom)
    membres = (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == e.id, Utilisateur.retire_le.is_(None)))).scalars().all()
    bloques = []
    for u in membres:
        pks = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == u.id))).scalars().all()
        if pks and all(p.rp_id == d.nom for p in pks):
            bloques.append(u.nom)
    if bloques:
        raise HTTPException(
            409,
            {
                "code": "membres_sans_appareil",
                "message": f"Ces personnes n'ont d'appareil que sur {d.nom} : {', '.join(bloques)}. "
                "Qu'elles ajoutent d'abord un appareil sur la console principale (code de secours ou téléphone lié).",
            },
        )
    nom = d.nom
    ordres, sans = await _preparer_rp(s, c, "core.rp.remove", {"rp_id": nom}, nom)
    await s.execute(delete(SessionOuverte).where(SessionOuverte.hote == nom))
    # Les passkeys de ce domaine restent liées à leurs comptes (historique, Activité) mais ne servent plus : aucun
    # hôte ne les accepte. Elles sont retirées du central, comme un appareil retiré (D159).
    retirees = (await s.execute(delete(Passkey).where(Passkey.rp_id == nom, Passkey.utilisateur_id.in_([u.id for u in membres])).returning(Passkey.id))).scalars().all()
    await s.delete(d)
    await journal.inscrire(s, e.id, "domaine.retire", {"domaine": nom, "par": c.utilisateur.id, "passkeys_retirees": len(retirees), "ordres": len(ordres)})
    await s.flush()
    domaines.oublier()
    return {**await vue(s, c), "ordres": ordres, "sans_ordre": sans}


# ── Marque ─────────────────────────────────────────────────────────────────
async def _espace_de_la_marque(req: Request, s: AsyncSession) -> Espace | None:
    """Domaine personnalisé → son espace ; sinon l'espace de la session, s'il y en a une."""
    rp = domaines.courant()
    if rp.espace_id is not None:
        return await s.get(Espace, rp.espace_id)
    try:
        c = await courant(req, s)
    except HTTPException:
        return None
    return await s.get(Espace, c.espace_id)


@r.get("/marque")
async def lire_marque(req: Request, s: AsyncSession = Depends(session, scope="function")):
    e = await _espace_de_la_marque(req, s)
    if e is None:
        return {"marque": None}
    return {"marque": marque.vue(await _marque(s, e.id), _droit(e))}


@r.get("/marque/logo")
async def logo(req: Request, s: AsyncSession = Depends(session, scope="function")):
    e = await _espace_de_la_marque(req, s)
    m = await _marque(s, e.id) if e else None
    if m is None or not m.logo:
        raise HTTPException(404, "Aucun logo.")
    return Response(
        m.logo,
        media_type=m.logo_type,
        headers={
            "Content-Security-Policy": marque.CSP_LOGO,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=300",
            "Content-Disposition": f'inline; filename="logo.{"svg" if m.logo_type == "image/svg+xml" else "png"}"',
        },
    )


async def _marque_a_ecrire(s: AsyncSession, c: Courant) -> Marque:
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await _espace(s, c, verrou=True)
    _exiger_droit(e, "La marque personnalisée")
    m = await _marque(s, e.id)
    if m is None:
        m = Marque(espace_id=e.id, maj_le=maintenant(), maj_par=c.utilisateur.id)
        s.add(m)
    return m


@r.put("/marque")
async def changer_marque(ch: ChangementMarque, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    m = await _marque_a_ecrire(s, c)
    champs = []
    if ch.nom is not None:
        m.nom = marque.valider_nom(ch.nom) if ch.nom.strip() else None
        champs.append("nom")
    if ch.couleur is not None:
        m.couleur = marque.valider_couleur(ch.couleur) if ch.couleur.strip() else None
        champs.append("couleur")
    m.maj_le, m.maj_par = maintenant(), c.utilisateur.id
    await journal.inscrire(s, c.espace_id, "marque.modifiee", {"champs": champs, "nom": m.nom, "couleur": m.couleur, "par": c.utilisateur.id})
    await s.flush()
    return await vue(s, c)


@r.put("/marque/logo")
async def deposer_logo(req: Request, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    corps = await req.body()
    if len(corps) > reglages().marque_logo_max:
        raise HTTPException(413, {"code": "logo_trop_grand", "message": f"Logo : {reglages().marque_logo_max // 1024} Kio au plus."})
    octets, type_, retires = marque.valider_logo(corps, req.headers.get("content-type", ""))
    m = await _marque_a_ecrire(s, c)
    m.logo, m.logo_type, m.logo_sha256 = octets, type_, marque.empreinte(octets)
    m.maj_le, m.maj_par = maintenant(), c.utilisateur.id
    await journal.inscrire(
        s, c.espace_id, "marque.logo", {"type": type_, "octets": len(octets), "sha256": m.logo_sha256[:16], "retires": retires[:20], "par": c.utilisateur.id}
    )
    await s.flush()
    return {**await vue(s, c), "retires": retires}


@r.delete("/marque/logo")
async def retirer_logo(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    m = await _marque(s, c.espace_id)
    if m is not None and m.logo:
        m.logo = m.logo_type = m.logo_sha256 = None
        m.maj_le, m.maj_par = maintenant(), c.utilisateur.id
        await journal.inscrire(s, c.espace_id, "marque.logo_retire", {"par": c.utilisateur.id})
    await s.flush()
    return await vue(s, c)


@r.delete("/marque")
async def retirer_marque(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Revenir à la marque Kantama : permis dans toutes les formules (cela ne fait que retirer)."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    m = await _marque(s, c.espace_id)
    if m is not None:
        await s.delete(m)
        await journal.inscrire(s, c.espace_id, "marque.retiree", {"par": c.utilisateur.id})
    await s.flush()
    return await vue(s, c)
