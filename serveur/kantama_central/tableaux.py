"""Lot N11 : tableaux enregistrés (docs/protocole-central-agent.md §63, décisions D381 à D385).

Un tableau regroupe des panneaux sur un écran ; chaque panneau trace 1 à 4 séries DÉJÀ gardées par le central dans `mesures` :
ressources de l'hôte (N1, clés `h_*`), requêtes PromQL déclarées (N2, clé `prom`), latence des sondes (lot 5, clé `sonde`). Rien de
nouveau n'est demandé à l'agent ; une série sans point sur la fenêtre est dite vide, jamais complétée. Formule : `tableaux`
(3 par espace en Solo ; au-delà, 402 à la création ; les tableaux existants restent).
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal
from .auth import Courant, courant
from .crypto import identifiant, maintenant
from .db import session
from .modeles import Agent, Espace, Projet, Tableau

r = APIRouter(prefix="/v1", tags=["tableaux"])

FENETRES = (3600, 21600, 86400, 7 * 86400)
CASES = 60
PANNEAUX_MAX = 12
SERIES_MAX = 4
# Clés permises (et leur libellé, leur unité) : des séries que le central garde déjà.
HOTE = {
    "h_cpu": ("Processeur", "%"),
    "h_mem": ("Mémoire", "%"),
    "h_swap": ("Échange", "%"),
    "h_load1": ("Charge 1 min", ""),
    "h_load5": ("Charge 5 min", ""),
    "h_load15": ("Charge 15 min", ""),
    "h_disk": ("Disque", "%"),
    "h_inode": ("Inodes", "%"),
    "h_rx": ("Reçu", "o/s"),
    "h_tx": ("Émis", "o/s"),
}
CLES = (*HOTE, "prom", "sonde")


class Serie(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cle: str = Field(max_length=16)
    etiquette: str = Field(default="", max_length=160)


class Panneau(BaseModel):
    model_config = ConfigDict(extra="forbid")
    titre: str = Field(min_length=1, max_length=80)
    series: list[Serie] = Field(min_length=1, max_length=SERIES_MAX)


class Saisie(BaseModel):
    model_config = ConfigDict(extra="forbid")
    nom: str = Field(min_length=1, max_length=80)
    fenetre: int = 21600
    panneaux: list[Panneau] = Field(default_factory=list, max_length=PANNEAUX_MAX)


async def _projet(s: AsyncSession, c: Courant, nom: str) -> tuple[Projet, Agent | None]:
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    return p, (await s.get(Agent, p.agent_id) if p.agent_id else None)


def _libelle(a: Agent | None, cle: str, etq: str, service: str) -> tuple[str, str]:
    if cle in HOTE:
        lib, unite = HOTE[cle]
        return (f"{lib} {etq}" if etq else lib), unite
    if cle == "prom":
        source, _, ident = etq.partition("/")
        for x in ((a.suivi or {}).get("sources") or []) if a else []:
            if x.get("name") == source:
                for q in x.get("queries") or []:
                    if q.get("id") == ident:
                        return f"{q.get('label') or ident} ({source})", q.get("unit") or ""
        return etq, ""
    return f"Sonde {service or etq} · latence", "ms"


async def catalogue(s: AsyncSession, espace_id: str, p: Projet, a: Agent | None) -> list[dict]:
    """Séries que le central garde pour ce projet (8 derniers jours) : ce qu'un panneau peut viser."""
    lignes = (
        await s.execute(
            text(
                "SELECT DISTINCT cle, etiquette, service FROM mesures WHERE espace_id = :e AND projet = :p AND at >= :d AND cle = ANY(:cles) "
                "AND cle <> 'h_disk_o' ORDER BY cle, etiquette LIMIT 300"
            ),
            {"e": espace_id, "p": p.nom, "d": maintenant() - 8 * 86400, "cles": list(CLES)},
        )
    ).all()
    sortie = []
    for cle, etq, service in lignes:
        lib, unite = _libelle(a, cle, etq, service)
        sortie.append({"cle": cle, "etiquette": etq, "libelle": lib, "unite": unite})
    return sortie


def _vue(t: Tableau) -> dict:
    return {"id": t.id, "nom": t.nom, "fenetre": t.fenetre, "panneaux": t.panneaux, "cree_le": t.cree_le, "maj_le": t.maj_le}


def _controler(x: Saisie, permis: list[dict]) -> list[dict]:
    if x.fenetre not in FENETRES:
        raise HTTPException(422, {"champ": "fenetre", "message": "1 h, 6 h, 24 h ou 7 j."})
    connues = {(y["cle"], y["etiquette"]) for y in permis}
    for i, pn in enumerate(x.panneaux):
        for se in pn.series:
            if se.cle not in CLES or (se.cle, se.etiquette) not in connues:
                raise HTTPException(422, {"champ": f"panneaux.{i}", "message": f"« {se.cle} {se.etiquette} » n'est pas une série gardée pour ce projet."})
    return [pn.model_dump() for pn in x.panneaux]


@r.get("/projets/{nom}/tableaux")
async def lister(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a = await _projet(s, c, nom)
    e = await s.get(Espace, c.espace_id)
    ts = (await s.execute(select(Tableau).where(Tableau.espace_id == c.espace_id, Tableau.projet == p.nom).order_by(Tableau.cree_le))).scalars().all()
    usage = (await s.execute(select(func.count()).select_from(Tableau).where(Tableau.espace_id == c.espace_id))).scalar_one()
    return {
        "tableaux": [_vue(t) for t in ts],
        "series": await catalogue(s, c.espace_id, p, a),
        "limite": formules.droits(e).tableaux,
        "usage": usage,
        "fenetres": list(FENETRES),
    }


@r.post("/projets/{nom}/tableaux", status_code=201)
async def creer(nom: str, x: Saisie, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, a = await _projet(s, c, nom)
    e = await s.get(Espace, c.espace_id)
    d = formules.droits(e)
    usage = (await s.execute(select(func.count()).select_from(Tableau).where(Tableau.espace_id == c.espace_id))).scalar_one()
    if d.tableaux is not None and usage >= d.tableaux:
        raise HTTPException(
            402,
            {
                "code": "limite_formule",
                "ressource": "tableaux",
                "formule": d.nom,
                "limite": d.tableaux,
                "message": f"La formule {d.libelle} compte {d.tableaux} tableaux au plus ; les tableaux existants restent. Équipe n'a pas de limite.",
            },
        )
    panneaux = _controler(x, await catalogue(s, c.espace_id, p, a))
    t = maintenant()
    tab = Tableau(
        id=identifiant("tab"), espace_id=c.espace_id, projet=p.nom, nom=x.nom, fenetre=x.fenetre, panneaux=panneaux, cree_le=t, cree_par=c.utilisateur.id, maj_le=t
    )
    s.add(tab)
    await journal.inscrire(s, c.espace_id, "tableau.cree", {"projet": p.nom, "tableau": tab.id, "nom": x.nom, "panneaux": len(panneaux), "par": c.utilisateur.id})
    await s.commit()
    return _vue(tab)


async def _tableau(s: AsyncSession, c: Courant, p: Projet, ident: str) -> Tableau:
    t = await s.get(Tableau, ident)
    if t is None or t.espace_id != c.espace_id or t.projet != p.nom:
        raise HTTPException(404, "Tableau inconnu.")
    return t


@r.put("/projets/{nom}/tableaux/{ident}")
async def modifier(nom: str, ident: str, x: Saisie, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Modifier un tableau existant se fait toujours, même au-delà de la formule (elle n'empêche que d'en ajouter)."""
    p, a = await _projet(s, c, nom)
    t = await _tableau(s, c, p, ident)
    t.panneaux, t.nom, t.fenetre, t.maj_le = _controler(x, await catalogue(s, c.espace_id, p, a)), x.nom, x.fenetre, maintenant()
    await journal.inscrire(s, c.espace_id, "tableau.modifie", {"projet": p.nom, "tableau": t.id, "nom": x.nom, "panneaux": len(t.panneaux), "par": c.utilisateur.id})
    await s.commit()
    return _vue(t)


@r.delete("/projets/{nom}/tableaux/{ident}", status_code=204)
async def retirer(nom: str, ident: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p, _a = await _projet(s, c, nom)
    t = await _tableau(s, c, p, ident)
    await journal.inscrire(s, c.espace_id, "tableau.retire", {"projet": p.nom, "tableau": t.id, "nom": t.nom, "par": c.utilisateur.id})
    await s.delete(t)
    await s.commit()


@r.get("/projets/{nom}/tableaux/{ident}/donnees")
async def donnees(
    nom: str,
    ident: str,
    fenetre: int | None = Query(None),
    c: Courant = Depends(courant),
    s: AsyncSession = Depends(session, scope="function"),
):
    """Les séries de chaque panneau, en 60 cases (moyenne par case), lues dans `mesures`. Une case sans point reste vide."""
    p, a = await _projet(s, c, nom)
    t = await _tableau(s, c, p, ident)
    f = fenetre if fenetre in FENETRES else t.fenetre
    fin = maintenant() + 1
    debut, pas = fin - f, f // CASES
    voulues = {(se["cle"], se["etiquette"]) for pn in t.panneaux for se in pn["series"]}
    valeurs: dict[tuple, list] = {k: [None] * CASES for k in voulues}
    if voulues:
        for cle, etq, b, moy in (
            await s.execute(
                text(
                    f"""SELECT cle, etiquette, LEAST(FLOOR((at - :debut) / :pas)::int, {CASES - 1}) AS b, AVG(valeur)
                    FROM mesures WHERE espace_id = :e AND projet = :p AND cle = ANY(:cles) AND at >= :debut AND at < :fin
                    GROUP BY cle, etiquette, b"""
                ),
                {"debut": debut, "fin": fin, "pas": pas, "e": c.espace_id, "p": p.nom, "cles": sorted({k[0] for k in voulues})},
            )
        ).all():
            if (cle, etq) in valeurs:
                valeurs[(cle, etq)][b] = round(float(moy), 3)
    cat = {(y["cle"], y["etiquette"]): y for y in await catalogue(s, c.espace_id, p, a)}
    return {
        "debut": debut,
        "fin": fin,
        "pas": pas,
        "panneaux": [
            {
                "titre": pn["titre"],
                "series": [
                    {
                        "cle": se["cle"],
                        "etiquette": se["etiquette"],
                        "libelle": (cat.get((se["cle"], se["etiquette"])) or {}).get("libelle") or f"{se['cle']} {se['etiquette']}".strip(),
                        "unite": (cat.get((se["cle"], se["etiquette"])) or {}).get("unite") or "",
                        "valeurs": valeurs[(se["cle"], se["etiquette"])],
                    }
                    for se in pn["series"]
                ],
            }
            for pn in t.panneaux
        ],
    }
