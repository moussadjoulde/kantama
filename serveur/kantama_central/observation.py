"""Écrans fidèles : séries « Observer un service » et journaux relayés (D81, D82 — provisoires).

- Mesures (message « metrics » de l'agent, toutes les 30 s, non signé) : processeur et mémoire de
  chaque conteneur du projet, requêtes vues par kamal-proxy (nombre, 5xx, p50/p95/p99, routes). Les
  latences des sondes (§9.1) s'y ajoutent. Gardées 8 jours en points bruts (table « mesures »),
  servies par fenêtre en 60 cases.
- Journaux : jamais gardés par le central. Une demande de la console part à l'agent (« logs_request ») ;
  l'agent lit `docker logs` de SES conteneurs, masque, filtre et répond ; le central relaie la réponse
  telle quelle à la console qui l'a demandée, puis l'oublie. La conservation est celle du pilote de
  journaux de Docker sur le serveur.
"""

from __future__ import annotations

import asyncio
import contextlib
import secrets as _secrets

from sqlalchemy import delete

from . import webhooks
from .connexions import registre
from .crypto import maintenant
from .db import fabrique
from .modeles import Agent, Mesure

CONSERVATION = 8 * 86400
CLES = {"cpu", "mem", "req", "err", "p50", "p95", "p99", "route", "sonde", "sonde_ok"}  # + hote.CLES (lot N1)
_purges: dict[str, int] = {}


def _projet_de(a: Agent) -> str:
    m = (a.inventaire or {}).get("manifest") or {}
    return str(m.get("project", ""))[:64] if isinstance(m, dict) else ""


def _nombre(x, maxi: float = 1e15) -> float | None:
    if isinstance(x, bool) or not isinstance(x, int | float):
        return None
    return float(x) if 0 <= x <= maxi else None


async def _purger(s, espace_id: str, t: int) -> None:
    """Au plus une purge par heure et par espace : les points de plus de 8 jours."""
    if t - _purges.get(espace_id, 0) < 3600:
        return
    _purges[espace_id] = t
    await s.execute(delete(Mesure).where(Mesure.espace_id == espace_id, Mesure.at < t - CONSERVATION))


async def mesures(agent_id: str, m: dict) -> None:
    """Message « metrics » : un point par conteneur (cpu, mem) et par service servi (requêtes)."""
    t = maintenant()
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet = _projet_de(a)
        if not projet:
            return
        at = m.get("at") if isinstance(m.get("at"), int) and abs(m["at"] - t) < 3600 else t
        points: list[Mesure] = []

        def point(cle: str, service, env, etiquette, valeur) -> None:
            v = _nombre(valeur)
            if v is not None and len(points) < 600:
                points.append(
                    Mesure(
                        espace_id=a.espace_id,
                        agent_id=a.id,
                        projet=projet,
                        cle=cle,
                        service=str(service or "")[:64],
                        env=str(env or "")[:32],
                        etiquette=str(etiquette or "")[:160],
                        at=at,
                        valeur=v,
                    )
                )

        for c in (m.get("containers") or [])[:100]:
            if isinstance(c, dict):
                point("cpu", c.get("service"), c.get("env"), c.get("name"), c.get("cpu"))
                point("mem", c.get("service"), c.get("env"), c.get("name"), c.get("mem"))
        for r in (m.get("requests") or [])[:50]:
            if not isinstance(r, dict):
                continue
            for cle, champ in (("req", "count"), ("err", "errors"), ("p50", "p50_ms"), ("p95", "p95_ms"), ("p99", "p99_ms")):
                if cle in ("p50", "p95", "p99") and not r.get("count"):
                    continue
                point(cle, r.get("service"), r.get("env"), "", r.get(champ))
            for x in (r.get("routes") or [])[:8]:
                if isinstance(x, dict):
                    point("route", r.get("service"), r.get("env"), x.get("route"), x.get("count"))
        # Lot N1 (§53) : ressources de l'hôte (champ « host »), points puis seuils.
        from . import hote  # importé ici : hote → surveillance → observation

        h = hote.propre(m.get("host"))
        for cle, etq, v in hote.points(h) if h else []:
            point(cle, "", "", etq, v)
        s.add_all(points)
        effets = await hote.recevoir(s, a, projet, at, h, t) if h else []
        await _purger(s, a.espace_id, t)
        await s.commit()
    if effets:
        webhooks.notifier(effets)


def points_sonde(a: Agent, projet: str, sonde_cle: str, service: str, env: str, at: int, ok: bool, latence: int | None) -> list[Mesure]:
    """Points d'une mesure de sonde (§9.1) : réussite (1/0) et latence."""
    base = {"espace_id": a.espace_id, "agent_id": a.id, "projet": projet, "service": service[:64], "env": env[:32], "etiquette": sonde_cle[:160], "at": at}
    p = [Mesure(cle="sonde_ok", valeur=1.0 if ok else 0.0, **base)]
    if latence is not None and ok:
        p.append(Mesure(cle="sonde", valeur=float(latence), **base))
    return p


# ── Journaux à la demande ───────────────────────────────────────────────────
_attentes: dict[str, tuple[str, asyncio.Future]] = {}
DELAI_JOURNAUX = 20.0


class AgentInjoignable(Exception):
    pass


async def demander_journaux(agent_id: str, demande: dict) -> dict:
    """Envoie la demande à l'agent et attend SA réponse (20 s au plus)."""
    ident = "jrn_" + _secrets.token_urlsafe(12)
    fut: asyncio.Future = asyncio.get_running_loop().create_future()
    _attentes[ident] = (agent_id, fut)
    try:
        if not await registre.envoyer(agent_id, {"type": "logs_request", "request": {**demande, "id": ident}}):
            raise AgentInjoignable("agent hors ligne")
        return await asyncio.wait_for(asyncio.shield(fut), DELAI_JOURNAUX)
    except TimeoutError as e:
        raise AgentInjoignable("l'agent n'a pas répondu à temps") from e
    finally:
        _attentes.pop(ident, None)
        if not fut.done():
            fut.cancel()


def reponse_journaux(agent_id: str, m: dict) -> None:
    """Message « logs » de l'agent : remis à la seule demande en attente qui porte cet identifiant,
    et seulement si elle avait été envoyée À CET agent."""
    ident = m.get("id")
    if not isinstance(ident, str):
        return
    attente = _attentes.get(ident)
    if attente is None or attente[0] != agent_id:
        return
    with contextlib.suppress(asyncio.InvalidStateError):
        attente[1].set_result(m)
