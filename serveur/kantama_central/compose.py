"""Déploiement compose : un projet docker compose existant se met à jour par l'ordre signé core.compose.deploy.

L'agent annonce dans son inventaire (clé « source ») le clone de travail, les derniers commits de la branche déclarée
(après un fetch périodique), les services qui se reconstruisent, les gestes après déploiement et l'historique de ses
déploiements. Le central le garde pour la console et, à la préparation, refuse un commit que l'agent n'a pas annoncé :
il ne fabrique JAMAIS un SHA, il reprend ceux de l'agent — qui revérifie tout de toute façon (branche, arbre propre).
"""

from __future__ import annotations

import re

from .parametres import ParametreInvalide

DEPLOYER = "core.compose.deploy"
REVENIR = "core.compose.rollback"
ACTIONS = (DEPLOYER, REVENIR)
RE_SHA = re.compile(r"^[0-9a-f]{40}$")
RE_NOM = re.compile(r"^[a-z][a-z0-9_-]{0,62}$")
RE_ACTION = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
PHASES = ("verification", "arbre", "reconstruction", "sante", "gestes", "termine")


def _texte(v: object, n: int) -> str:
    return v[:n] if isinstance(v, str) else ""


def _entier(v: object) -> int | None:
    return v if isinstance(v, int) and not isinstance(v, bool) and 0 <= v < 2**53 else None


def _sha(v: object) -> str | None:
    return v if isinstance(v, str) and RE_SHA.match(v) else None


def _noms(v: object, motif: re.Pattern = RE_NOM, n: int = 64) -> list[str]:
    return [x for x in (v if isinstance(v, list) else []) if isinstance(x, str) and motif.match(x)][:n]


def _commit(c: object) -> dict | None:
    if not isinstance(c, dict) or not _sha(c.get("sha")):
        return None
    return {"sha": c["sha"], "subject": _texte(c.get("subject"), 300), "author": _texte(c.get("author"), 120), "at": _entier(c.get("at"))}


def _entree(e: object) -> dict | None:
    if not isinstance(e, dict) or not _sha(e.get("commit")):
        return None
    return {
        "order_id": _texte(e.get("order_id"), 64),
        "commit": e["commit"],
        "subject": _texte(e.get("subject"), 300),
        "previous": _sha(e.get("previous")),
        "services": _noms(e.get("services")),
        "rollback": e.get("rollback") is True,
        "status": "succeeded" if e.get("status") == "succeeded" else "failed",
        "reason": _texte(e.get("reason"), 500) or None,
        "phase": e.get("phase") if e.get("phase") in PHASES else None,
        "at": _entier(e.get("at")),
        "duration_ms": _entier(e.get("duration_ms")),
    }


def source_propre(x: object) -> dict | None:
    """Inventaire « source » de l'agent, borné et typé ; absent : agent sans déploiement compose (ou d'avant ce lot)."""
    if not isinstance(x, dict) or not isinstance(x.get("path"), str):
        return None
    return {
        "env": _texte(x.get("env"), 32),
        "path": _texte(x.get("path"), 500),
        "remote": _texte(x.get("remote"), 64),
        "branch": _texte(x.get("branch"), 200),
        "services": _noms(x.get("services")),
        "after_deploy": _noms(x.get("after_deploy"), RE_ACTION, 8),
        "head": _commit(x.get("head")),
        "on_branch": x.get("on_branch") is True,
        "modified": _entier(x.get("modified")) or 0,
        "commits": [c for c in (_commit(c) for c in (x.get("commits") if isinstance(x.get("commits"), list) else [])[:30]) if c],
        "fetched_at": _entier(x.get("fetched_at")),
        "fetch_every": _entier(x.get("fetch_every")),
        "error": _texte(x.get("error"), 500) or None,
        "history": [e for e in (_entree(e) for e in (x.get("history") if isinstance(x.get("history"), list) else [])[:30]) if e],
        "rollback_targets": [c for c in (x.get("rollback_targets") if isinstance(x.get("rollback_targets"), list) else [])[:60] if _sha(c)],
        "busy": x.get("busy") is True,
    }


def bilan_propre(x: object) -> dict | None:
    """Ce que le résultat signé dit d'un déploiement compose (le résultat complet reste dans ses octets signés)."""
    if not isinstance(x, dict):
        return None
    sante = [
        {"service": _texte(h.get("service"), 64), "state": _texte(h.get("state"), 300), "healthy": h.get("healthy") is True}
        for h in (x.get("health") if isinstance(x.get("health"), list) else [])[:64]
        if isinstance(h, dict)
    ]
    gestes = [
        {"action": _texte(g.get("action"), 64), "status": _texte(g.get("status"), 16), "reason": _texte(g.get("reason"), 300) or None}
        for g in (x.get("after_deploy") if isinstance(x.get("after_deploy"), list) else [])[:8]
        if isinstance(g, dict)
    ]
    return {
        "path": _texte(x.get("path"), 500),
        "branch": _texte(x.get("branch"), 200),
        "commit": _sha(x.get("commit")),
        "previous": _sha(x.get("previous")),
        "services": _noms(x.get("services")),
        "rollback": x.get("rollback") is True,
        "phase": x.get("phase") if x.get("phase") in PHASES else None,
        "tree_moved": x.get("tree_moved") is True,
        "health": sante,
        "after_deploy": gestes,
        "smoke": fumee_propre(x.get("smoke")),
        "duration_ms": _entier(x.get("duration_ms")),
    }


def fumee_propre(x: object) -> dict | None:
    """Rapport des tests de fumée (source.smoke), par liste blanche : nom, adresse, codes, durée, essais, raison courte.
    Ni corps ni en-têtes : l'agent ne les transmet pas, et rien d'autre n'est gardé."""
    if not isinstance(x, dict) or x.get("status") not in ("passed", "failed"):
        return None
    checks = [
        {
            "name": _texte(v.get("name"), 48),
            "url": _texte(v.get("url"), 500),
            "expect": _entier(v.get("expect")),
            "status": _entier(v.get("status")),
            "ok": v.get("ok") is True,
            "attempts": _entier(v.get("attempts")),
            "duration_ms": _entier(v.get("duration_ms")),
            "reason": _texte(v.get("reason"), 200) or None,
        }
        for v in (x.get("checks") if isinstance(x.get("checks"), list) else [])[:20]
        if isinstance(v, dict)
    ]
    return {"status": x["status"], "checks": checks, "at": _entier(x.get("at")), "duration_ms": _entier(x.get("duration_ms"))}


def controler(inventaire: dict | None, action: str, env: str, params: dict) -> None:
    """Préparation d'un ordre compose : épargne une signature que l'agent refuserait. Le commit doit être l'un de ceux
    que l'agent a annoncés (derniers commits de la branche, ou cibles de retour arrière) ; services et gestes, ceux de
    son manifeste. L'agent revérifie tout, et ce qui est signé reste le commit EXACT."""
    src = source_propre((inventaire or {}).get("source"))
    if src is None:
        raise ParametreInvalide("commit", "l'agent n'annonce pas encore de clone de travail (bloc source) : actualisez")
    if src["env"] and src["env"] != env:
        raise ParametreInvalide("commit", f"le déploiement compose se signe en {src['env']}")
    commit = str(params.get("commit", ""))
    if action == DEPLOYER and commit not in {c["sha"] for c in src["commits"]}:
        raise ParametreInvalide("commit", f"commit inconnu de l'agent : seuls les derniers commits de {src['remote']}/{src['branch']} qu'il annonce se déploient")
    if action == REVENIR and commit not in src["rollback_targets"]:
        raise ParametreInvalide("commit", "ce commit n'a jamais été déployé par l'agent : un retour arrière ne vise qu'un commit déjà déployé")
    services = [x for x in str(params.get("services", "")).split(",") if x]
    if not services or any(x not in src["services"] for x in services):
        raise ParametreInvalide("services", "choisissez parmi les services qui se reconstruisent (build: true)")
    if str(params.get("after_deploy", "")) != ",".join(src["after_deploy"]):
        raise ParametreInvalide("after_deploy", "les gestes après déploiement doivent être ceux de kantama.yaml, dans l'ordre")
