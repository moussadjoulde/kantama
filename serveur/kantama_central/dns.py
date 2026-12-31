"""Lot N10 : enregistrements DNS attendus (docs/protocole-central-agent.md §62, décisions D376 à D380).

Le bloc `dns` de `kantama.yaml` déclare ce que les noms du projet doivent résoudre ; l'agent résout lui-même, depuis le serveur,
toutes les 10 minutes et sur « Actualiser » (message « dns_report », non signé). Le central :
  - garde le dernier relevé nettoyé (`agents.dns`) ;
  - juge la règle d'alerte `dns` : un enregistrement qui ne correspond plus à son attente, ou qui ne se résout pas, ouvre une
    alerte ; la première résolution conforme la résout ; un enregistrement retiré du manifeste ferme la sienne ;
  - le montre sur la page DNS du projet (`GET /v1/projets/{nom}/dns`).
Le central ne résout rien lui-même : ce qui compte est ce que voit le serveur.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import surveillance, webhooks
from .auth import Courant, courant
from .crypto import maintenant
from .db import fabrique, session
from .modeles import Agent, Alerte, Projet

r = APIRouter(prefix="/v1", tags=["dns"])

TYPES = ("A", "AAAA", "CNAME", "MX", "TXT", "NS")
MODES = ("expect", "within", "contains")


def _t(x, n: int) -> str:
    return x[:n] if isinstance(x, str) else ""


def _l(x, n: int = 20) -> list[str]:
    return [_t(v, 255) for v in (x or [])[:n] if isinstance(v, str)] if isinstance(x, list) else []


def propre(brut) -> dict | None:
    if not isinstance(brut, dict) or not isinstance(brut.get("records"), list):
        return None
    enr = []
    for e in brut["records"][:50]:
        if not isinstance(e, dict) or e.get("type") not in TYPES or not _t(e.get("name"), 253):
            continue
        enr.append(
            {
                "name": _t(e["name"], 253),
                "type": e["type"],
                "mode": e.get("mode") if e.get("mode") in MODES else "expect",
                "expected": _l(e.get("expected")),
                "values": _l(e.get("values")),
                "ok": e.get("ok") is True,
                "error": _t(e.get("error"), 200) or None,
                "missing": _l(e.get("missing")),
                "extra": _l(e.get("extra")),
            }
        )
    at = brut.get("at")
    return {"at": at if isinstance(at, int) and at > 0 else None, "resolver": _t(brut.get("resolver"), 64) or "système", "records": enr}


def _cle(agent_id: str, e: dict) -> str:
    return f"dns:{agent_id}:{e['name']}:{e['type']}"


def _detail(e: dict) -> str:
    if e["error"]:
        return f"{e['name']} {e['type']} : {e['error']}"
    morceaux = []
    if e["missing"]:
        morceaux.append("manque " + ", ".join(e["missing"][:5]))
    if e["extra"]:
        morceaux.append(("hors des plages " if e["mode"] == "within" else "en trop ") + ", ".join(e["extra"][:5]))
    if e["mode"] == "contains":
        morceaux.append(f"aucun TXT ne contient « {e['expected'][0] if e['expected'] else ''} »")
    return f"{e['name']} {e['type']} : " + " ; ".join(morceaux or ["différent de l'attente"])


async def recevoir(agent_id: str, m: dict) -> None:
    """Message « dns_report » : relevé gardé, alertes jugées."""
    x = propre(m.get("report"))
    if x is None:
        return
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet = surveillance._projet_de(a)
        a.dns, a.dns_le = x, maintenant()
        cles = set()
        for e in x["records"]:
            cle = _cle(a.id, e)
            cles.add(cle)
            if e["ok"]:
                await surveillance.resoudre(s, effets, a.espace_id, cle, "retour")
            else:
                titre = f"DNS {e['name']} {e['type']} " + ("introuvable" if e["error"] else "différent de l'attente")
                await surveillance.ouvrir(
                    s, effets, a.espace_id, cle, "dns", projet or None, titre, _detail(e), "alerte", {"agent": a.id, "nom": e["name"], "type": e["type"]}
                )
        for al in (
            await s.execute(
                select(Alerte).where(Alerte.espace_id == a.espace_id, Alerte.regle == "dns", Alerte.etat.in_(surveillance.ACTIVES), Alerte.cle.like(f"dns:{a.id}:%"))
            )
        ).scalars():
            if al.cle not in cles:
                await surveillance.resoudre(s, effets, a.espace_id, al.cle, "retiree")
        await s.commit()
    webhooks.notifier(effets)


@r.get("/projets/{nom}/dns")
async def vue(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    a = await s.get(Agent, p.agent_id) if p.agent_id else None
    return {"releve": a.dns if a else None, "recu_le": a.dns_le if a else None}
