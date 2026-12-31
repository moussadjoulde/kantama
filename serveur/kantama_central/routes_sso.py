"""Authentification unique (lot F, docs/protocole-central-agent.md §44, décisions D164 et suivantes).

Le SSO fait ENTRER dans la console ; seules les passkeys signent. Parcours (OIDC, authorization code + PKCE) :

  1. Gestionnaire (Entreprise) : PUT /v1/sso (émetteur, client, secret chiffré, domaines e-mail ; confirmation par
     passkey), puis POST /v1/sso/test (aller-retour réel chez le fournisseur, sans session), puis activation.
  2. Personne (sans session) : GET /v1/sso/debut?espace=… → 302 chez le fournisseur ; `state`, `nonce` et le
     vérificateur PKCE sont gardés au central (usage unique, 10 min), liés au navigateur par un témoin `kantama_sso`
     (SameSite=Lax, chemin /v1/sso) et à l'hôte (console principale ou domaine du client, lot E).
  3. GET /v1/sso/retour?code&state : code échangé, jeton d'identité validé (sso.py), membre retrouvé (identité
     rattachée, sinon adresse e-mail d'un domaine autorisé), ou créé « en attente » (provisionnement juste à temps,
     rôle lecteur partout) ; session ouverte, marquée « sso:… » : elle ne signe rien et ne confirme rien.
  4. Une passkey créée depuis une telle session est « en attente » : POST /v1/passkeys/{id}/approbation par un
     gestionnaire (code comparé) ou par le membre lui-même avec une passkey déjà approuvée.
"""

from __future__ import annotations

import contextlib
import html
import json
import re
import secrets

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import confirmations, domaines, equipe, formules, journal, sso
from .auth import Courant, courant, ouvrir
from .config import reglages, url_console
from .crypto import maintenant, sha256
from .db import session
from .modeles import Defi, Espace, FournisseurSso, Passkey, SessionOuverte, Utilisateur

r = APIRouter(prefix="/v1", tags=["sso"])
COOKIE = "kantama_sso"
CHEMIN_COOKIE = "/v1/sso"
_STATE = re.compile(r"^[0-9a-f]{32}$")
DUREE_MIN_S, DUREE_MAX_S = 15 * 60, 24 * 3600


class Config(BaseModel):
    nom: str = Field(min_length=1, max_length=60)
    emetteur: str = Field(min_length=8, max_length=512)
    client_id: str = Field(min_length=1, max_length=255)
    domaines: list[str] = Field(min_length=1, max_length=20)
    provisionnement: bool = False
    obligatoire: bool = False
    actif: bool = False
    session_duree_s: int = Field(default=8 * 3600, ge=DUREE_MIN_S, le=DUREE_MAX_S)
    confirmation: confirmations.Confirmation


class Geste(BaseModel):
    confirmation: confirmations.Confirmation


# ── Aides ───────────────────────────────────────────────────────────────────
async def fournisseur(s: AsyncSession, espace_id: str) -> FournisseurSso | None:
    return await s.get(FournisseurSso, espace_id)


def droit(e: Espace) -> bool:
    return formules.droits(e).sso


def en_vigueur(e: Espace, f: FournisseurSso | None) -> bool:
    """SSO actif ET compris dans la formule : la connexion par SSO, le provisionnement et « obligatoire » valent."""
    return f is not None and f.actif and droit(e)


async def obligatoire_pour(s: AsyncSession, u: Utilisateur) -> bool:
    """SSO obligatoire pour ce compte : la passkey seule n'ouvre plus de session (sauf le propriétaire, D167)."""
    if equipe.proprietaire(u):
        return False
    f = await fournisseur(s, u.espace_id)
    return en_vigueur(u.espace, f) and f.obligatoire


def refus_obligatoire(f: FournisseurSso | None) -> HTTPException:
    nom = f.nom if f else "le fournisseur de l'espace"
    return HTTPException(
        403,
        {
            "code": "sso_obligatoire",
            "message": f"Connexion par {nom} obligatoire dans cet espace : utilisez « Continuer avec {nom} ». Votre passkey sert ensuite à signer.",
        },
    )


def redirect_uri() -> str:
    """Adresse de retour POUR L'HÔTE de la requête : console principale, ou domaine personnalisé du client (lot E)."""
    d = domaines.domaine_courant()
    return (domaines.origine(d) if d else url_console()).rstrip("/") + "/v1/sso/retour"


def redirect_uris(nom_domaine: str | None) -> list[str]:
    sortie = [url_console().rstrip("/") + "/v1/sso/retour"]
    if nom_domaine:
        sortie.append(domaines.origine(nom_domaine).rstrip("/") + "/v1/sso/retour")
    return sortie


def _suite(x: str | None) -> str:
    return x if x and x.startswith("/") and not x.startswith("//") and "\\" not in x and len(x) < 300 else "/"


async def fermer_sessions_sso(s: AsyncSession, espace_id: str) -> int:
    ids = select(Utilisateur.id).where(Utilisateur.espace_id == espace_id)
    return (await s.execute(delete(SessionOuverte).where(SessionOuverte.utilisateur_id.in_(ids), SessionOuverte.passkey_id.like("sso:%")))).rowcount or 0


async def _passkeys_approuvees(s: AsyncSession, u: Utilisateur) -> int:
    q = select(Passkey.id).where(Passkey.utilisateur_id == u.id, Passkey.en_attente_le.is_(None), Passkey.suspendue_le.is_(None))
    return len((await s.execute(q)).scalars().all())


async def vue_moi(s: AsyncSession, c: Courant) -> dict:
    """Ce que /v1/moi dit du SSO : comment la session s'est ouverte, les passkeys (approuvées / en attente), et
    l'avis « SSO désactivé par la formule » (D171)."""
    pks = (await s.execute(select(Passkey).where(Passkey.utilisateur_id == c.utilisateur.id))).scalars().all()
    f = await fournisseur(s, c.espace_id)
    return {
        "connexion": c.connexion,
        "passkeys": {"approuvees": sum(1 for p in pks if not p.en_attente_le and not p.suspendue_le), "en_attente": sum(1 for p in pks if p.en_attente_le)},
        "sso": None
        if f is None or not f.actif
        else {"nom": f.nom, "obligatoire": bool(f.obligatoire and droit(c.utilisateur.espace)), "desactive_formule": not droit(c.utilisateur.espace)},
    }


async def _vue(s: AsyncSession, c: Courant) -> dict:
    e = await s.get(Espace, c.espace_id)
    f = await fournisseur(s, e.id)
    gest = await equipe.gestionnaire(s, c.utilisateur)
    d = await domaines.domaine_de(s, e.id)
    sans_passkey = []
    if gest and f is not None:
        for u in await equipe.membres_actifs(s, e.id):
            if await _passkeys_approuvees(s, u) == 0:
                sans_passkey.append({"id": u.id, "nom": u.nom})
    vue_f = None
    if f is not None:
        test = f.test or None
        vue_f = {
            "nom": f.nom,
            "emetteur": f.emetteur,
            "client_id": f.client_id,
            "secret_defini": f.secret_chiffre is not None,  # le secret lui-même n'est JAMAIS renvoyé
            "domaines": list(f.domaines or []),
            "actif": f.actif,
            "obligatoire": f.obligatoire,
            "provisionnement": f.provisionnement,
            "session_duree_s": f.session_duree_s,
            "test": test,
            "test_valide": bool(test and test.get("ok") and test.get("empreinte") == f.empreinte),
            "maj_le": f.maj_le,
        }
        if vue_f["test"]:
            vue_f["test"] = {k: v for k, v in test.items() if k != "empreinte"}
    return {
        "droit": droit(e),
        "formule": formules.droits(e).libelle,
        "fige": f is not None and not droit(e),
        "gestionnaire": gest,
        "chiffrement": bool(reglages().sso_cle.strip()),
        "redirect_uris": redirect_uris(d.nom if d is not None and d.actif_le else None),
        "duree_defaut_s": reglages().sso_session_duree_s,
        "duree_bornes_s": [DUREE_MIN_S, DUREE_MAX_S],
        "fournisseur": vue_f,
        "membres_sans_passkey": sans_passkey,
    }


def _refus_formule(e: Espace) -> HTTPException:
    d = formules.droits(e)
    return HTTPException(
        402,
        {
            "code": "limite_formule",
            "ressource": "sso",
            "formule": d.nom,
            "message": f"L'authentification unique fait partie de la formule Entreprise (formule actuelle : {d.libelle}).",
        },
    )


def _erreurs(e: ValidationError) -> list[dict]:
    """Erreurs de validation SANS la valeur saisie (FastAPI la renverrait : le secret ne doit jamais revenir)."""
    return [{"champ": ".".join(str(x) for x in err.get("loc", ())), "message": err.get("msg", "invalide")} for err in e.errors()]


# ── Configuration (gestionnaire) ────────────────────────────────────────────
@r.get("/sso")
async def lire(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    return await _vue(s, c)


@r.put("/sso")
async def configurer(req: Request, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Enregistre le fournisseur. Corps lu à la main : le secret client est retiré AVANT toute validation, pour
    qu'aucune réponse d'erreur ne puisse le renvoyer. `client_secret` absent : inchangé ; "" : retiré."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id)
    if not droit(e):
        raise _refus_formule(e)
    try:
        corps = json.loads(await req.body() or b"{}")
    except ValueError as err:
        raise HTTPException(422, "Corps JSON illisible.") from err
    if not isinstance(corps, dict):
        raise HTTPException(422, "Objet JSON attendu.")
    secret = corps.pop("client_secret", None)
    if secret is not None and (not isinstance(secret, str) or len(secret) > 1024):
        raise HTTPException(422, {"code": "secret_invalide", "message": "Secret client : texte de 1024 caractères au plus."})
    try:
        cfg = Config.model_validate(corps)
    except ValidationError as err:
        raise HTTPException(422, {"code": "configuration_invalide", "message": "Configuration incomplète ou invalide.", "erreurs": _erreurs(err)}) from err
    try:
        doms = sorted({sso.domaine_email(x) for x in cfg.domaines})
    except sso.RefusSso as err:
        raise HTTPException(422, {"code": "domaine_invalide", "message": str(err)}) from err
    f = await fournisseur(s, e.id)
    pk = await confirmations.verifier(s, c, cfg.confirmation, "sso.configuration", e.id)
    emetteur = cfg.emetteur.strip()
    nouveau_secret = secret is not None and secret.strip() != ""
    identite_change = f is None or f.emetteur != emetteur or f.client_id != cfg.client_id.strip() or nouveau_secret or (secret == "" and f.secret_chiffre is not None)
    try:
        decouverte = await sso.decouvrir(emetteur) if identite_change or not (f and f.decouverte) else f.decouverte
        boite = sso.chiffrer(secret.strip(), e.id) if secret else None
    except sso.RefusSso as err:
        await s.commit()  # le défi de confirmation est consommé ; rien d'autre n'a changé
        raise HTTPException(503 if "KANTAMA_SSO_CLE" in str(err) else 422, {"code": "fournisseur_refuse", "message": f"Fournisseur refusé : {err}."}) from err
    t = maintenant()
    if f is None:
        f = FournisseurSso(espace_id=e.id, cree_le=t, decouverte={}, empreinte="", domaines=[], session_duree_s=cfg.session_duree_s, maj_le=t, maj_par=c.utilisateur.id)
        s.add(f)
    avant = {"actif": f.actif, "obligatoire": f.obligatoire}
    f.nom, f.emetteur, f.client_id, f.domaines = " ".join(cfg.nom.split()), emetteur, cfg.client_id.strip(), doms
    f.provisionnement, f.session_duree_s, f.decouverte = cfg.provisionnement, cfg.session_duree_s, decouverte
    if secret == "":
        f.secret_chiffre = None
    elif boite is not None:
        f.secret_chiffre = boite
    if identite_change:
        # Nouvelle identité de fournisseur : un test réussi est de nouveau exigé avant l'activation (D166).
        f.empreinte, f.teste_le, f.test = secrets.token_hex(16), None, None
    test_valide = bool(f.test and f.test.get("ok") and f.test.get("empreinte") == f.empreinte)
    if cfg.actif and not test_valide:
        raise HTTPException(409, {"code": "test_requis", "message": "Testez d'abord la connexion avec ce fournisseur : l'activation suit un test réussi."})
    if cfg.obligatoire and not cfg.actif:
        raise HTTPException(409, {"code": "actif_requis", "message": "Le SSO doit être actif pour devenir obligatoire."})
    f.actif, f.obligatoire, f.maj_le, f.maj_par = cfg.actif, cfg.obligatoire, t, c.utilisateur.id
    fermees = 0
    if f.obligatoire and not avant["obligatoire"]:
        # Les sessions ouvertes par passkey seule des membres (pas le propriétaire, pas cette session) se ferment :
        # chacun revient par le fournisseur (D167).
        membres = select(Utilisateur.id).where(Utilisateur.espace_id == e.id, Utilisateur.role_espace != "proprietaire")
        q = delete(SessionOuverte).where(
            SessionOuverte.utilisateur_id.in_(membres),
            ~SessionOuverte.passkey_id.like("sso:%"),
            ~SessionOuverte.passkey_id.like("secours:%"),
        )
        if c.utilisateur.role_espace != "proprietaire":
            q = q.where(SessionOuverte.passkey_id != c.passkey_id)
        fermees = (await s.execute(q)).rowcount or 0
        # Révision du 2026-11-17 (D167) : les sessions ouvertes par code de secours des membres qui ne sont pas
        # gestionnaires se ferment aussi (le code ne leur ouvre plus rien ; avant, la session restait ouverte 12 h).
        simples = [u.id for u in (await s.execute(select(Utilisateur).where(Utilisateur.id.in_(membres)))).scalars().all() if not await equipe.gestionnaire(s, u)]
        if simples:
            q = delete(SessionOuverte).where(SessionOuverte.utilisateur_id.in_(simples), SessionOuverte.passkey_id.like("secours:%"))
            fermees += (await s.execute(q)).rowcount or 0
    await journal.inscrire(
        s,
        e.id,
        "sso.configure",
        {
            "nom": f.nom,
            "emetteur": f.emetteur,
            "client_id": f.client_id,
            "domaines": doms,
            "actif": f.actif,
            "obligatoire": f.obligatoire,
            "provisionnement": f.provisionnement,
            "session_duree_s": f.session_duree_s,
            "secret": "retiré" if secret == "" else "défini" if boite is not None else "inchangé",  # jamais sa valeur
            "identite_changee": bool(identite_change),
            "sessions_fermees": fermees,
            "par": c.utilisateur.id,
            "via": pk.libelle,
        },
    )
    await s.flush()
    return await _vue(s, c)


@r.delete("/sso")
async def retirer(d: Geste, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Retire le fournisseur (toutes formules) : sessions SSO fermées, identités rattachées oubliées ; les membres
    se connectent par passkey (ceux qui n'en ont pas sont listés avant, dans l'écran)."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    f = await fournisseur(s, c.espace_id)
    if f is None:
        raise HTTPException(404, "Aucun fournisseur configuré.")
    pk = await confirmations.verifier(s, c, d.confirmation, "sso.configuration", c.espace_id)
    n = await fermer_sessions_sso(s, c.espace_id)
    for u in (await s.execute(select(Utilisateur).where(Utilisateur.espace_id == c.espace_id, Utilisateur.sso_sub.is_not(None)))).scalars():
        u.sso_emetteur = u.sso_sub = None
    await s.delete(f)
    await journal.inscrire(s, c.espace_id, "sso.retire", {"nom": f.nom, "emetteur": f.emetteur, "sessions_fermees": n, "par": c.utilisateur.id, "via": pk.libelle})
    await s.flush()
    return await _vue(s, c)


# ── Aller chez le fournisseur ───────────────────────────────────────────────
async def _commencer(s: AsyncSession, e: Espace, f: FournisseurSso, reponse: Response, mode: str, suite: str, par: str | None, indice: str | None = None) -> str:
    t = maintenant()
    await s.execute(delete(Defi).where(Defi.but == "sso", Defi.expire_le < t))
    decouverte = f.decouverte
    if t - int(decouverte.get("lu_le") or 0) > 3600:
        with contextlib.suppress(sso.RefusSso):  # la découverte gardée sert encore ; l'échange dira si le fournisseur répond
            decouverte = f.decouverte = await sso.decouvrir(f.emetteur)
    navigateur = secrets.token_urlsafe(32)
    verifier, defi_pkce = sso.pkce()
    nonce = secrets.token_urlsafe(24)
    state = secrets.token_hex(16)
    ru = redirect_uri()
    s.add(
        Defi(
            id=state,
            but="sso",
            defi=secrets.token_bytes(32),
            donnees={
                "espace": e.id,
                "nonce": nonce,
                "verifier": verifier,
                "navigateur": sha256(navigateur.encode()).hex(),
                "hote": domaines.domaine_courant(),
                "mode": mode,
                "suite": suite,
                "par": par,
                "redirect_uri": ru,
                "empreinte": f.empreinte,
                "debut": t,
            },
            expire_le=t + reglages().sso_tentative_duree_s,
        )
    )
    reponse.set_cookie(COOKIE, navigateur, max_age=reglages().sso_tentative_duree_s, httponly=True, secure=reglages().cookie_securise, samesite="lax", path=CHEMIN_COOKIE)
    return sso.url_autorisation(decouverte, f.client_id, ru, state, nonce, defi_pkce, indice)


async def _espace_public(s: AsyncSession, slug: str) -> Espace | None:
    e = (await s.execute(select(Espace).where(Espace.slug == slug.strip().lower(), Espace.supprime_le.is_(None)))).scalar_one_or_none()
    rp = domaines.courant()
    if e is None or (rp.espace_id is not None and rp.espace_id != e.id):
        return None  # sur le domaine d'un client, seul son espace
    return e


@r.get("/sso/espace/{slug}")
async def annonce(slug: str, s: AsyncSession = Depends(session, scope="function")):
    """Sans session : l'espace propose-t-il « Continuer avec <fournisseur> » ? (nom affiché seulement)."""
    e = await _espace_public(s, slug)
    f = await fournisseur(s, e.id) if e else None
    if e is None or f is None or not f.actif:
        return {"sso": False}
    return {"sso": True, "nom": f.nom, "obligatoire": bool(f.obligatoire and droit(e)), "desactive_formule": not droit(e)}


@r.get("/sso/debut")
async def debut(espace: str, suite: str | None = None, indice: str | None = None, s: AsyncSession = Depends(session, scope="function")):
    e = await _espace_public(s, espace)
    f = await fournisseur(s, e.id) if e else None
    if e is None or f is None or not f.actif:
        return _page("Connexion par SSO indisponible", "Cet espace ne propose pas de connexion par fournisseur d'identité.", 404)
    reponse = RedirectResponse("about:blank", status_code=302)
    url = await _commencer(s, e, f, reponse, "connexion", _suite(suite), None, indice[:254] if indice else None)
    reponse.headers["location"] = url
    reponse.headers["cache-control"] = "no-store"
    reponse.headers["referrer-policy"] = "no-referrer"
    return reponse


@r.post("/sso/test")
async def tester(reponse: Response, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Aller-retour RÉEL chez le fournisseur, sans ouvrir de session : le retour enregistre le résultat (qui, quel
    domaine, raison d'un échec) et revient à l'écran. Un test réussi est exigé avant l'activation."""
    await equipe.exiger_gestionnaire(s, c.utilisateur)
    e = await s.get(Espace, c.espace_id)
    if not droit(e):
        raise _refus_formule(e)
    f = await fournisseur(s, e.id)
    if f is None:
        raise HTTPException(409, "Enregistrez d'abord le fournisseur.")
    url = await _commencer(s, e, f, reponse, "test", "/authentification-unique", c.utilisateur.id)
    return {"url": url}


# ── Retour du fournisseur ───────────────────────────────────────────────────
def _page(titre: str, message: str, statut: int = 200, aller: str | None = None) -> HTMLResponse:
    """Page minimale (le navigateur revient d'un autre site). `aller` : navigation de MÊME ORIGINE vers la console,
    pour que le témoin de session (SameSite=Strict) accompagne la requête suivante."""
    t, m = html.escape(titre), html.escape(message)
    tete = f'<meta http-equiv="refresh" content="0;url={html.escape(aller)}">' if aller else ""
    lien = f'<p><a href="{html.escape(aller or "/connexion")}" style="color:#8DB4FF">{"Continuer" if aller else "Revenir à la connexion"}</a></p>'
    corps = (
        f'<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<meta name="referrer" content="no-referrer">{tete}<title>{t}</title></head>'
        '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#08090A;color:#EDEEF0;font:15px/1.6 system-ui,sans-serif">'
        f'<main style="max-width:460px;padding:24px" data-sso-retour="{"ok" if aller else "refus"}"><h1 style="font-size:20px;margin:0 0 8px">{t}</h1>'
        f'<p style="color:#8A8F98;margin:0">{m}</p>{lien}</main></body></html>'
    )
    rep = HTMLResponse(corps, status_code=statut, headers={"cache-control": "no-store", "referrer-policy": "no-referrer"})
    rep.delete_cookie(COOKIE, path=CHEMIN_COOKIE)
    return rep


async def _refuser(s: AsyncSession, espace_id: str | None, raison: str, mode: str = "connexion", email: str | None = None) -> HTMLResponse:
    if espace_id:
        await journal.inscrire(s, espace_id, "sso.refuse", {"raison": raison[:200], "mode": mode, **({"email": email} if email else {})})
        await s.commit()
    return _page("Connexion refusée", f"{raison[:1].upper()}{raison[1:]}.", 403)


@r.get("/sso/retour")
async def retour(
    req: Request,
    state: str = "",
    code: str | None = None,
    error: str | None = None,
    error_description: str | None = None,
    iss: str | None = None,
    s: AsyncSession = Depends(session, scope="function"),
):
    if not _STATE.match(state):
        return _page("Connexion refusée", "Réponse du fournisseur sans état valable : recommencez depuis la page de connexion.", 400)
    d = await s.get(Defi, state)
    if d is None or d.but != "sso":
        return _page("Connexion refusée", "Cette connexion est inconnue ou a déjà servi : recommencez depuis la page de connexion.", 400)
    await s.delete(d)  # usage unique, même si la suite échoue
    await s.commit()
    info = d.donnees
    espace_id = info.get("espace")
    if d.expire_le < maintenant():
        return await _refuser(s, espace_id, "la connexion a pris trop de temps (10 minutes) : recommencez", info.get("mode", "connexion"))
    navigateur = req.cookies.get(COOKIE, "")
    if not navigateur or not secrets.compare_digest(sha256(navigateur.encode()).hex(), str(info.get("navigateur"))):
        return await _refuser(s, espace_id, "cette connexion a été commencée dans un autre navigateur", info.get("mode", "connexion"))
    if info.get("hote") != domaines.domaine_courant():
        return await _refuser(s, espace_id, "cette connexion a été commencée sur une autre adresse", info.get("mode", "connexion"))
    e = await s.get(Espace, espace_id)
    f = await fournisseur(s, espace_id) if e else None
    if e is None or f is None or e.supprime_le is not None:
        return _page("Connexion refusée", "Cet espace ne propose plus de connexion par fournisseur d'identité.", 403)
    mode = info.get("mode", "connexion")
    if error:
        raison = "le fournisseur a refusé la connexion" + (f" ({error[:40]})" if error else "")
        if error == "access_denied":
            raison = "le fournisseur a refusé la connexion (compte suspendu, accès retiré, ou connexion annulée)"
        return await _fin_test(s, f, info, False, raison) if mode == "test" else await _refuser(s, e.id, raison, mode)
    if iss is not None and iss != f.emetteur:
        # RFC 9207 : réponse d'un autre émetteur (attaque par confusion de fournisseurs).
        return await _refuser(s, e.id, "réponse d'un autre émetteur que celui de l'espace", mode)
    if not code:
        return await _refuser(s, e.id, "réponse du fournisseur sans code", mode)
    if info.get("empreinte") != f.empreinte:
        return await _refuser(s, e.id, "la configuration du fournisseur a changé pendant la connexion : recommencez", mode)
    try:
        secret = sso.dechiffrer(f.secret_chiffre, e.id) if f.secret_chiffre else None
        jeton = await sso.echanger(f.decouverte, f.client_id, secret, code, info["redirect_uri"], info["verifier"])
        del secret
        claims = await sso.valider(jeton, f.decouverte, f.client_id, info["nonce"], int(info.get("debut") or 0))
    except sso.RefusSso as err:
        return await _fin_test(s, f, info, False, str(err)) if mode == "test" else await _refuser(s, e.id, str(err), mode)
    except Exception:  # secret indéchiffrable (clé changée) : jamais de détail
        return (
            await _fin_test(s, f, info, False, "secret client illisible (clé de chiffrement changée ?)")
            if mode == "test"
            else await _refuser(s, e.id, "configuration du fournisseur illisible sur ce serveur", mode)
        )
    if mode == "test":
        return await _fin_test(s, f, info, True, None, claims)
    if not f.actif:
        return await _refuser(s, e.id, "la connexion par ce fournisseur n'est pas activée", mode)
    try:
        u = await _membre(s, e, f, claims)
    except sso.RefusSso as err:
        return await _refuser(s, e.id, str(err), mode, _email(claims))
    rep = _page("Connexion réussie", f"Bienvenue, {u.nom}. Ouverture de la console…", 200, info.get("suite") or "/")
    duree = max(DUREE_MIN_S, min(DUREE_MAX_S, f.session_duree_s or reglages().sso_session_duree_s))
    await ouvrir(s, rep, u.id, f"sso:{e.id}", duree)
    await journal.inscrire(s, e.id, "sso.connexion", {"membre": u.id, "nom": u.nom, "email": _email(claims), "etat": u.etat, "jusqua": maintenant() + duree})
    await s.commit()
    return rep


def _email(claims: dict) -> str | None:
    e = claims.get("email")
    return e.strip().lower()[:254] if isinstance(e, str) else None


async def _fin_test(s: AsyncSession, f: FournisseurSso, info: dict, ok: bool, raison: str | None, claims: dict | None = None) -> HTMLResponse:
    """Résultat du test, gardé avec l'empreinte testée (un changement d'identité du fournisseur l'invalide)."""
    email = _email(claims or {})
    domaine_ok = bool(email) and sso.domaine_de(email) in (f.domaines or [])
    reussi = ok and domaine_ok and (claims or {}).get("email_verified") is not False
    if ok and not reussi:
        dom = sso.domaine_de(email or "") or "aucune adresse"
        raison = "adresse e-mail non vérifiée chez le fournisseur" if (claims or {}).get("email_verified") is False else f"domaine e-mail non autorisé ({dom})"
    t = maintenant()
    if info.get("empreinte") == f.empreinte:
        f.teste_le = t
        f.test = {"ok": reussi, "at": t, "raison": raison, "email": email, "sub": (claims or {}).get("sub"), "domaine_ok": domaine_ok, "empreinte": f.empreinte}
    await journal.inscrire(s, f.espace_id, "sso.teste", {"ok": reussi, "raison": raison, "email": email, "par": info.get("par")})
    await s.commit()
    return _page("Test terminé", "Résultat enregistré : retour à l'écran Authentification unique…", 200, f"/authentification-unique?test={'ok' if reussi else 'echec'}")


async def _membre(s: AsyncSession, e: Espace, f: FournisseurSso, claims: dict) -> Utilisateur:
    """Retrouve (ou crée, en attente) le membre de cette identité. Lève RefusSso."""
    sub = claims["sub"]
    email = _email(claims)
    if claims.get("email_verified") is False:
        raise sso.RefusSso("adresse e-mail non vérifiée chez le fournisseur")
    if not email or "@" not in email:
        raise sso.RefusSso("le fournisseur n'a pas donné d'adresse e-mail (portée « email »)")
    if sso.domaine_de(email) not in (f.domaines or []):
        raise sso.RefusSso(f"le domaine {sso.domaine_de(email)} n'est pas autorisé dans cet espace")
    u = (await s.execute(select(Utilisateur).where(Utilisateur.sso_emetteur == f.emetteur, Utilisateur.sso_sub == sub))).scalar_one_or_none()
    if u is not None and u.espace_id != e.id:
        raise sso.RefusSso("aucun compte de cet espace pour cette identité")
    rattacher = False
    if u is None:
        u = (await s.execute(select(Utilisateur).where(Utilisateur.email == email))).scalar_one_or_none()
        if u is not None:
            if u.espace_id != e.id or u.retire_le is not None:
                raise sso.RefusSso("aucun compte de cet espace pour cette identité")
            if u.sso_sub is not None:
                raise sso.RefusSso("ce compte est déjà rattaché à une autre identité du fournisseur")
            rattacher = True
    if u is None:
        if not f.provisionnement or not droit(e):
            raise sso.RefusSso("aucun membre de l'espace avec cette adresse : demandez une invitation à un gestionnaire")
        if e.resilie_le is not None:
            raise sso.RefusSso("espace résilié : plus personne n'y entre")
        try:
            await formules.verifier_ajout(s, e.id, "membres")
        except HTTPException as err:
            raise sso.RefusSso("la formule de l'espace n'a plus de place pour un membre") from err
        nom = claims.get("name") if isinstance(claims.get("name"), str) and claims.get("name").strip() else email.split("@")[0]
        u = Utilisateur(
            id=f"usr_{secrets.token_hex(8)}",
            espace_id=e.id,
            nom=" ".join(str(nom).split())[:120],
            email=email,
            handle=secrets.token_bytes(32),
            cree_le=maintenant(),
            role_espace="membre",
            etat="en_attente",  # lot B : rien n'est lisible avant l'approbation d'un gestionnaire (code comparé)
            code_approbation=f"{secrets.randbelow(10**6):06d}",
            sso_emetteur=f.emetteur,
            sso_sub=sub,
        )
        s.add(u)
        await s.flush()
        await s.refresh(u, ["espace"])
        await journal.inscrire(s, e.id, "membre.rejoint", {"membre": u.id, "nom": u.nom, "via": "sso", "email": email})
        return u
    if u.retire_le is not None:
        raise sso.RefusSso("ce membre a été retiré de l'espace")
    if u.suspendu_le is not None:
        raise sso.RefusSso("accès désactivé par le fournisseur d'identité (SCIM)")
    if not droit(e) and await _passkeys_approuvees(s, u) > 0:
        # Retour à une formule inférieure (D171) : le SSO est désactivé ; il ne reste qu'un pont pour ceux qui n'ont
        # pas encore de passkey approuvée, pour que personne ne soit enfermé dehors.
        raise sso.RefusSso("la formule de l'espace ne comprend plus le SSO : connectez-vous avec votre passkey")
    if rattacher:
        # Première connexion par SSO d'un membre existant : son identité (émetteur + sub) lui est rattachée ;
        # ensuite, seul le `sub` compte (une adresse changée chez le fournisseur ne fait pas changer de compte).
        u.sso_emetteur, u.sso_sub = f.emetteur, sub
        await journal.inscrire(s, e.id, "sso.rattache", {"membre": u.id, "nom": u.nom, "email": email})
    return u


# ── Passkey en attente (créée depuis une session SSO) ───────────────────────
@r.post("/passkeys/{passkey_id}/approbation")
async def approuver_passkey(passkey_id: str, d: Geste, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Approuve une passkey en attente : par le membre lui-même avec une AUTRE passkey déjà approuvée, ou par un
    gestionnaire avec la sienne, après comparaison du code affiché chez le membre (comme une invitation, lot B)."""
    pk = await s.get(Passkey, passkey_id)
    u = await s.get(Utilisateur, pk.utilisateur_id) if pk else None
    if pk is None or u is None or u.espace_id != c.espace_id or u.retire_le is not None:
        raise HTTPException(404, "Passkey inconnue.")
    if not pk.en_attente_le:
        raise HTTPException(409, "Cette passkey n'attend pas d'approbation.")
    if u.id != c.utilisateur.id:
        await equipe.exiger_gestionnaire(s, c.utilisateur)
        if u.etat == "en_attente":
            raise HTTPException(409, "Ce membre attend lui-même son approbation : approuvez le membre (page Membres), ses appareils avec lui.")
    conf = await confirmations.verifier(s, c, d.confirmation, "passkey.approbation", pk.id, exclure={pk.id})
    pk.en_attente_le = pk.code_approbation = None
    await journal.inscrire(
        s, c.espace_id, "passkey.approuvee", {"passkey": pk.id[:16], "libelle": pk.libelle, "membre": u.id, "nom": u.nom, "par": c.utilisateur.id, "via": conf.libelle}
    )
    return {"id": pk.id, "approuvee": True, "membre": u.id}
