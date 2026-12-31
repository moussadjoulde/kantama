"""Documentation publique (docs.<principal>) : « Cette page vous a-t-elle aidé ? » et « Signaler une erreur ».

Routes publiques, sans session (le relais de la console ne les laisse passer que depuis docs.<principal> ou le
domaine principal) :
  POST /v1/public/documentation/avis         {page, utile, empreinte?}   → 204
  POST /v1/public/documentation/signalement  {page, message, contact?}   → 201

Aucune donnée personnelle : ni adresse IP, ni cookie, ni compte. L'adresse ne sert qu'au limiteur de débit, en mémoire,
le temps de sa fenêtre. Seul le contact laissé volontairement dans un signalement est gardé (pour pouvoir répondre).

Back-office (routeur de l'opérateur) :
  GET  /v1/operateur/documentation                          avis par page sur 7 et 30 jours, signalements (support : lecture)
  POST /v1/operateur/documentation/signalements/{id}/etat   {traite, confirmation} (administrateur, passkey, journal)
"""

from __future__ import annotations

import ipaddress
import re

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, EmailStr, Field, field_validator
from sqlalchemy import case, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal
from .auth import Courant
from .config import reglages
from .crypto import identifiant, maintenant
from .db import session
from .modeles import AvisDocumentation, SignalementDocumentation
from .operateur import ADMIN, GESTES, Geste, _auteur, _confirmer, operateur, r

publique = APIRouter(prefix="/v1/public/documentation", tags=["public"])

PAGE = re.compile(r"^[a-z0-9-]{1,80}$")
EMPREINTE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
# Limiteurs en mémoire, par adresse : (nombre, fenêtre en secondes). Plafond global des avis : protège la table d'un
# remplissage par un réseau d'adresses.
LIMITES = {"avis": (30, 600), "signalement": (5, 3600)}
PLAFOND_AVIS_JOUR = 5000
_ESSAIS: dict[str, list[int]] = {}

GESTES.add("signalement_doc")


def _ip(req: Request) -> str:
    brut = req.headers.get("cf-connecting-ip") or (req.headers.get("x-forwarded-for") or "").split(",")[0]
    brut = (brut or "").strip() or (req.client.host if req.client else "")
    try:
        return str(ipaddress.ip_address(brut))
    except ValueError:
        return "?"


def _limiter(req: Request, genre: str) -> None:
    n, fenetre = LIMITES[genre]
    t = maintenant()
    cle = f"{genre}:{_ip(req)}"
    essais = [x for x in _ESSAIS.get(cle, []) if x > t - fenetre]
    if len(essais) >= n:
        raise HTTPException(429, "Trop d'envois depuis cette adresse : réessayez plus tard.")
    _ESSAIS[cle] = [*essais, t]
    if len(_ESSAIS) > 10_000:  # mémoire bornée : les fenêtres expirées partent d'abord
        for k in [k for k, v in _ESSAIS.items() if not v or v[-1] <= t - 3600]:
            del _ESSAIS[k]


def _page(v: str) -> str:
    v = (v or "").strip().strip("/")
    if v and not PAGE.match(v):
        raise ValueError("page invalide")
    return v


class Avis(BaseModel):
    page: str = Field(default="", max_length=80)
    utile: bool
    empreinte: str | None = Field(default=None, max_length=64)

    _p = field_validator("page")(lambda cls, v: _page(v))

    @field_validator("empreinte")
    @classmethod
    def _e(cls, v: str | None) -> str | None:
        if v is not None and not EMPREINTE.match(v):
            raise ValueError("empreinte invalide")
        return v


class Signalement(BaseModel):
    page: str = Field(default="", max_length=80)
    message: str = Field(min_length=10, max_length=2000)
    contact: EmailStr | None = Field(default=None, max_length=254)

    _p = field_validator("page")(lambda cls, v: _page(v))

    @field_validator("message")
    @classmethod
    def _m(cls, v: str) -> str:
        v = "".join(ch for ch in v if ch in "\n\t" or ch.isprintable()).strip()
        if len(v) < 10:
            raise ValueError("message trop court (10 caractères au moins)")
        return v

    @field_validator("contact", mode="before")
    @classmethod
    def _c(cls, v):
        return (v or "").strip() or None


@publique.post("/avis", status_code=204)
async def avis(x: Avis, req: Request, s: AsyncSession = Depends(session, scope="function")):
    _limiter(req, "avis")
    t = maintenant()
    jour = (await s.execute(select(func.count()).select_from(AvisDocumentation).where(AvisDocumentation.cree_le > t - 86400))).scalar_one()
    if jour >= PLAFOND_AVIS_JOUR:
        raise HTTPException(429, "Trop d'avis aujourd'hui : réessayez demain.")
    s.add(AvisDocumentation(page=x.page, utile=x.utile, empreinte=x.empreinte, cree_le=t))
    try:
        await s.commit()
    except IntegrityError:
        await s.rollback()  # même navigateur, même page : le premier vote reste, sans erreur pour le visiteur
    return Response(status_code=204)


@publique.post("/signalement", status_code=201)
async def signalement(x: Signalement, req: Request, s: AsyncSession = Depends(session, scope="function")):
    _limiter(req, "signalement")
    sg = SignalementDocumentation(id=identifiant("sgd"), page=x.page, message=x.message, contact=x.contact, cree_le=maintenant())
    s.add(sg)
    await s.commit()
    return {"id": sg.id}


# ── Back-office ─────────────────────────────────────────────────────────────
def _url(page: str) -> str:
    return f"https://docs.{reglages().rp_id}/{page}"


def _vue_signalement(x: SignalementDocumentation) -> dict:
    return {
        "id": x.id,
        "page": x.page,
        "url": _url(x.page),
        "message": x.message,
        "contact": x.contact,
        "cree_le": x.cree_le,
        "traite_le": x.traite_le,
        "etat": "traite" if x.traite_le else "a_traiter",
    }


@r.get("/documentation")
async def vue_documentation(c: Courant = Depends(operateur), s: AsyncSession = Depends(session, scope="function")):
    t = maintenant()

    async def par_page(depuis: int) -> dict[str, tuple[int, int]]:
        q = (
            select(
                AvisDocumentation.page,
                func.count().filter(AvisDocumentation.utile.is_(True)),
                func.count().filter(AvisDocumentation.utile.is_(False)),
            )
            .where(AvisDocumentation.cree_le > depuis)
            .group_by(AvisDocumentation.page)
        )
        return {p: (int(o), int(n)) for p, o, n in (await s.execute(q)).all()}

    sept, trente = await par_page(t - 7 * 86400), await par_page(t - 30 * 86400)
    pages = []
    for p in set(sept) | set(trente):
        o7, n7 = sept.get(p, (0, 0))
        o30, n30 = trente.get(p, (0, 0))
        pages.append({
            "page": p,
            "url": _url(p),
            "j7": {"oui": o7, "non": n7, "utile_pct": round(100 * o7 / (o7 + n7)) if o7 + n7 else None},
            "j30": {"oui": o30, "non": n30, "utile_pct": round(100 * o30 / (o30 + n30)) if o30 + n30 else None},
        })  # fmt: skip
    # Pages les moins utiles d'abord (sur 30 jours), puis les plus votées.
    pages.sort(key=lambda x: (x["j30"]["utile_pct"] if x["j30"]["utile_pct"] is not None else 101, -(x["j30"]["oui"] + x["j30"]["non"])))
    ordre = case((SignalementDocumentation.traite_le.is_(None), 0), else_=1)
    sig = (await s.execute(select(SignalementDocumentation).order_by(ordre, SignalementDocumentation.cree_le.desc()).limit(200))).scalars().all()
    return {
        "pages": pages,
        "signalements": [_vue_signalement(x) for x in sig],
        "a_traiter": sum(1 for x in sig if not x.traite_le),
    }


class EtatSignalement(Geste):
    traite: bool


@r.post("/documentation/signalements/{sid}/etat")
async def etat_signalement(sid: str, x: EtatSignalement, c: Courant = Depends(ADMIN), s: AsyncSession = Depends(session, scope="function")):
    sg = await s.get(SignalementDocumentation, sid)
    if sg is None:
        raise HTTPException(404, "Signalement introuvable.")
    await _confirmer(s, c, x.confirmation, "signalement_doc", sid)
    sg.traite_le, sg.traite_par = (maintenant(), c.utilisateur.id) if x.traite else (None, None)
    await journal.inscrire(s, c.espace_id, "operateur.signalement_documentation", {**_auteur(c), "signalement": sid, "page": sg.page, "traite": x.traite})
    await s.commit()
    return _vue_signalement(sg)
