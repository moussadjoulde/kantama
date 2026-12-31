"""Changement de domaine principal (ex. kantama.kaloumshop.example → kantama.app), sans perdre l'accès.

Contraintes : en WebAuthn, une passkey appartient à SON domaine (RP ID) et n'en change jamais ; un agent n'accepte un
domaine que par l'ordre SIGNÉ `core.rp.add` (deux appareils de gouvernance, D6/D156) — le central prépare, ne signe
jamais. D'où la transition :

1. KANTAMA_RP_ID = le nouveau domaine, KANTAMA_RP_ANCIENS = l'ancien. À la première requête, `domaines.synchroniser`
   rattache explicitement à l'ancien les passkeys et sessions principales existantes et le domaine épinglé des agents.
   L'ancien hôte reste servi : on s'y connecte et on y signe avec les passkeys de l'ancien domaine.
2. Ici, depuis l'ancien hôte : préparer `core.rp.add {nouveau}` pour chaque agent (à signer à deux appareils, sur
   l'ancien hôte : ce sont les passkeys que l'agent connaît).
3. Arrivée : un ticket (confirmé par une passkey de la personne, sur l'ancien hôte) ouvre la création d'une passkey sur
   le NOUVEAU domaine (`/demenagement`), puis sa diffusion aux agents (`core.trust.add {rp_id: nouveau}` pour ceux dont
   le domaine épinglé est l'ancien), signée elle aussi à deux appareils connus.
4. Fin : retirer l'ancien de KANTAMA_RP_ANCIENS (son hôte répond 421 au relais de la console). Les agents gardent
   l'ancien comme domaine épinglé (rien à retirer : plus aucune session ne peut y signer) ; changer leur --central vers
   le nouveau domaine avant de couper l'ancien tunnel.
"""

from __future__ import annotations

import secrets

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, domaines, equipe, journal, passkeys
from .auth import Courant, courant, ouvrir
from .config import PREFIXE_ANDROID, reglages, url_console
from .crypto import b64, maintenant, sha256
from .db import session
from .modeles import Defi, Passkey, Utilisateur
from .routes_domaine import AvecConfirmation, Reponse, Ticket, _preparer_rp, _sso_obligatoire

r = APIRouter(prefix="/v1", tags=["domaine principal"])

BUT_ARRIVEE = "domaine_principal.arrivee"


def _origines_web() -> list[str]:
    return [o.rstrip("/") for o in reglages().origines if not o.startswith(PREFIXE_ANDROID)]


def _ici_ancien() -> bool:
    rp = domaines.courant()
    return rp.espace_id is None and rp.domaine is not None and rp.domaine in domaines.anciens()


@r.get("/domaine-principal/annonce")
async def annonce():
    """Public (bandeau de la console, page de connexion) : la requête arrive-t-elle sur un ancien domaine principal ?"""
    return {"principal": reglages().rp_id, "url": url_console(), "ancien": _ici_ancien(), "ici": domaines.rp_id_courant(), "anciens": sorted(domaines.anciens())}


@r.get("/domaine-principal")
async def etat(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Où en est l'espace : domaine de chaque passkey de la personne, et, par agent, si le nouveau domaine est accepté."""
    from .cycle import _agents

    nouveau = reglages().rp_id
    pks = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == c.utilisateur.id).order_by(Passkey.rang))).scalars().all()
    agents = []
    for a, p in await _agents(s, c.espace_id):
        agents.append(
            {
                "agent": a.id,
                "hote": a.hote,
                "projet": p.nom if p else None,
                "domaine_epingle": domaines.principal_de_agent(a),
                "accepte": domaines.accepte(a, nouveau),
                "sait": domaines.agent_sait(a),
            }
        )
    return {
        "principal": nouveau,
        "url": url_console(),
        "anciens": sorted(domaines.anciens()),
        "ici": domaines.rp_id_courant(),
        "ici_ancien": _ici_ancien(),
        "passkeys": [{"id": x.id, "libelle": x.libelle, "domaine": domaines.rp_effectif(x.rp_id), "suspendue": x.suspendue_le is not None} for x in pks],
        "agents": agents,
    }


@r.post("/domaine-principal/agents")
async def preparer_agents(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Prépare `core.rp.add {nouveau domaine}` pour chaque agent qui ne l'accepte pas encore. Rien ne part sans deux
    signatures d'appareils que l'agent connaît (passkeys de l'ancien domaine, signées sur l'ancien hôte)."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    nouveau = reglages().rp_id
    params = {"rp_id": nouveau, "origins": ",".join(_origines_web())}
    ordres, sans = await _preparer_rp(s, c, "core.rp.add", params, nouveau)
    await journal.inscrire(s, c.espace_id, "domaine_principal.agents_prepares", {"domaine": nouveau, "ordres": len(ordres), "par": c.utilisateur.id})
    return {"ordres": ordres, "sans_ordre": sans}


@r.post("/domaine-principal/arrivee")
async def arrivee(d_: AvecConfirmation, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Ticket pour créer une passkey sur le NOUVEAU domaine principal : depuis l'ancien hôte (on ne peut pas se connecter
    au nouveau avec une passkey de l'ancien). Confirmation forte par une passkey de la personne ; ticket de 32 octets,
    usage unique, durée courte, gardé haché, transmis dans le fragment de l'URL (jamais au serveur ni au Referer)."""
    if not _ici_ancien():
        raise HTTPException(409, "Ouvrez ce geste depuis l'ancienne adresse de Kantama : c'est là que vos passkeys actuelles fonctionnent.")
    if c.passkey_id.startswith("secours:"):
        raise HTTPException(403, "Une session ouverte par code de secours ne crée pas d'appareil sur un autre domaine.")
    await _sso_obligatoire(s, c.utilisateur)
    nouveau = reglages().rp_id
    await confirmations.verifier(s, c, d_.confirmation, BUT_ARRIVEE, nouveau)
    ticket = secrets.token_bytes(32)
    t = maintenant()
    s.add(
        Defi(
            id=sha256(ticket).hex()[:32],
            but="arrivee_dp",
            defi=secrets.token_bytes(32),
            donnees={"utilisateur": c.utilisateur.id, "domaine": nouveau},
            expire_le=t + reglages().arrivee_duree_s,
        )
    )
    await journal.inscrire(s, c.espace_id, "domaine_principal.arrivee_preparee", {"domaine": nouveau, "par": c.utilisateur.id})
    return {"url": f"{url_console()}/demenagement#t={b64(ticket)}", "expire_le": t + reglages().arrivee_duree_s}


@r.post("/domaine-principal/arrivee/options")
async def arrivee_options(tk: Ticket, s: AsyncSession = Depends(session, scope="function")):
    rp = domaines.courant()
    if rp.domaine is not None:
        raise HTTPException(403, "Ouvrez ce lien sur la nouvelle adresse de Kantama.")
    from .crypto import de64

    try:
        brut = de64(tk.ticket)
    except ValueError as err:
        raise HTTPException(404, "Lien inconnu ou expiré : recommencez depuis l'ancienne adresse.") from err
    x = await s.get(Defi, sha256(brut).hex()[:32])
    if x is None or x.but != "arrivee_dp" or x.expire_le < maintenant() or x.donnees.get("domaine") != rp.rp_id:
        raise HTTPException(404, "Lien inconnu ou expiré : recommencez depuis l'ancienne adresse.")
    u = await s.get(Utilisateur, x.donnees["utilisateur"])
    await s.delete(x)  # usage unique : brûlé ici, même si la passkey n'est jamais créée
    if u is None or u.retire_le is not None or u.etat != "actif":
        await s.commit()
        raise HTTPException(403, "Ce compte ne peut pas entrer ici.")
    try:
        await _sso_obligatoire(s, u)
    except HTTPException:
        await s.commit()
        raise
    existantes = (await s.execute(select(Passkey.id).where(Passkey.utilisateur_id == u.id, Passkey.rp_id.is_(None)))).scalars().all()
    df = await passkeys.nouveau_defi(s, "arrivee_dp_pk", {"utilisateur": u.id, "domaine": rp.rp_id, "libelle": tk.libelle})
    return {**passkeys.options_inscription(df, u.handle, u.email, u.nom, list(existantes)), "nom": u.nom}


@r.post("/domaine-principal/arrivee/verifier", status_code=201)
async def arrivee_verifier(rep: Reponse, reponse: Response, s: AsyncSession = Depends(session, scope="function")):
    rp = domaines.courant()
    df = await passkeys.consommer_defi(s, rep.defi_id, "arrivee_dp_pk")
    if rp.domaine is not None or df.donnees.get("domaine") != rp.rp_id:
        raise HTTPException(403, "Ce défi concerne une autre adresse.")
    u = await s.get(Utilisateur, df.donnees["utilisateur"])
    if u is None or u.retire_le is not None or u.etat != "actif":
        raise HTTPException(403, "Ce compte ne peut pas entrer ici.")
    await _sso_obligatoire(s, u)
    pk = passkeys.verifier_inscription(df, rep.credential)
    if await s.get(Passkey, pk["id"]):
        raise HTTPException(409, "Cette passkey est déjà enregistrée.")
    t = maintenant()
    libelle = df.donnees.get("libelle") or "Cet appareil"
    s.add(
        Passkey(
            id=pk["id"], utilisateur_id=u.id, cle_cose=pk["cose"], cle_spki=pk["spki"], alg=pk["alg"], libelle=libelle, compteur=pk["compteur"], cree_le=t, utilise_le=t
        )
    )
    await s.flush()
    await journal.inscrire(
        s, u.espace_id, "passkey.ajoutee", {"passkey": pk["id"][:16], "libelle": libelle, "par": u.id, "via": f"déménagement vers {rp.rp_id}", "domaine": rp.rp_id}
    )
    await ouvrir(s, reponse, u.id, pk["id"])
    return {"passkey": {"id": pk["id"], "libelle": libelle, "domaine": rp.rp_id}, "utilisateur": {"id": u.id, "nom": u.nom}}
