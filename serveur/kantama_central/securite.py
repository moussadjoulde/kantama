"""Lot N9 : sécurité de l'hôte (docs/protocole-central-agent.md §61, décisions D370 à D375).

L'agent lit lui-même, sans lancer de commande, les mises à jour en attente (update-notifier), le redémarrage requis, la fin
du journal d'authentification (connexions SSH aux adresses TRONQUÉES, nombre d'échecs), la configuration du serveur SSH et
ufw ; il l'envoie toutes les 10 minutes (message « host_security », non signé). Le central :
  - garde le dernier relevé, nettoyé et borné (`agents.securite`) ;
  - juge la règle d'alerte `securite` : mises à jour de sécurité en attente, redémarrage requis depuis plus de 7 jours,
    connexion root par mot de passe permise ; chacune se résout d'elle-même au relevé qui ne la montre plus ;
  - le montre sur la page Serveur (`GET /v1/projets/{nom}/securite`).
Une section que l'agent n'a pas pu lire reste « inconnue » : le central ne suppose rien.
"""

from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, surveillance, webhooks
from .auth import Courant, courant
from .crypto import maintenant
from .db import fabrique, session
from .modeles import Agent, Espace, Projet

r = APIRouter(prefix="/v1", tags=["securite"])

REDEMARRAGE_ALERTE_S = 7 * 86400
_ADRESSE = re.compile(r"^(\d{1,3}\.\d{1,3}\.\d{1,3}\.0/24|[0-9a-f:]{2,40}/48|nom d'hôte)$")
_ROOT = ("yes", "no", "prohibit-password", "without-password", "forced-commands-only")


def _t(x, n: int) -> str:
    return x[:n] if isinstance(x, str) else ""


def _n(x, maxi: int = 10**12) -> int:
    return x if isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= maxi else 0


def propre(brut) -> dict | None:
    """Relevé nettoyé et borné ; None s'il n'a pas la forme attendue. Une adresse non tronquée n'est jamais gardée."""
    if not isinstance(brut, dict):
        return None
    u = brut.get("updates") if isinstance(brut.get("updates"), dict) else {}
    rb = brut.get("reboot") if isinstance(brut.get("reboot"), dict) else {}
    s = brut.get("ssh") if isinstance(brut.get("ssh"), dict) else {}
    f = brut.get("firewall") if isinstance(brut.get("firewall"), dict) else {}
    connexions = []
    for c in (s.get("accepted") or [])[:20]:
        if not isinstance(c, dict):
            continue
        de = _t(c.get("from"), 60)
        connexions.append(
            {
                "user": _t(c.get("user"), 32),
                "method": _t(c.get("method"), 40),
                "from": de if _ADRESSE.match(de) else "masquée",
                "at": _n(c.get("at")),
            }
        )
    regles = [
        {
            "action": _t(x.get("action"), 12),
            "proto": _t(x.get("proto"), 8),
            "port": _t(x.get("port"), 40),
            "from": "partout" if x.get("from") == "partout" else "restreint",
            "ipv6": x.get("ipv6") is True,
            "direction": _t(x.get("direction"), 24),
        }
        for x in (f.get("rules") or [])[:50]
        if isinstance(x, dict)
    ]
    root = _t(s.get("permit_root_login"), 32)
    return {
        "at": _n(brut.get("at")),
        "updates": {
            "known": u.get("known") is True,
            "reason": _t(u.get("reason"), 200) or None,
            "pending": _n(u.get("pending"), 100000),
            "security": _n(u.get("security"), 100000),
            "computed_at": _n(u.get("computed_at")) or None,
            "lists_updated_at": _n(u.get("lists_updated_at")) or None,
        },
        "reboot": {
            "known": rb.get("known") is True,
            "reason": _t(rb.get("reason"), 200) or None,
            "required": rb.get("required") is True,
            "since": _n(rb.get("since")) or None,
            "packages": [_t(p, 100) for p in (rb.get("packages") or [])[:20] if isinstance(p, str)],
        },
        "ssh": {
            "log_known": s.get("log_known") is True,
            "log_reason": _t(s.get("log_reason"), 200) or None,
            "log": _t(s.get("log"), 40) or None,
            "window_from": _n(s.get("window_from")) or None,
            "accepted": connexions,
            "accepted_count": _n(s.get("accepted_count"), 10**6),
            "failed": _n(s.get("failed"), 10**7),
            "failed_sources": _n(s.get("failed_sources"), 10**6),
            "config_known": s.get("config_known") is True,
            "config_reason": _t(s.get("config_reason"), 200) or None,
            "permit_root_login": root if root in _ROOT else (None if not root else "inconnu"),
            "password_authentication": _t(s.get("password_authentication"), 8) or None,
            "kbd_interactive_authentication": _t(s.get("kbd_interactive_authentication"), 8) or None,
            "defaults": [_t(d, 40) for d in (s.get("defaults") or [])[:10] if isinstance(d, str)],
        },
        "firewall": {
            "kind": "ufw",
            "known": f.get("known") is True,
            "reason": _t(f.get("reason"), 200) or None,
            "enabled": f.get("enabled") is True,
            "rules": regles,
        },
    }


def constats(x: dict, t: int) -> list[tuple[str, str, str]]:
    """(suffixe de clé, titre, détail) de chaque alerte que ce relevé ouvre."""
    sortie = []
    u, rb, s = x["updates"], x["reboot"], x["ssh"]
    if u["known"] and u["security"] > 0:
        sortie.append(
            (
                "maj",
                f"{u['security']} mise(s) à jour de sécurité en attente",
                f"{u['pending']} mise(s) à jour en attente dont {u['security']} de sécurité (update-notifier).",
            )
        )
    if rb["known"] and rb["required"] and rb["since"] and t - rb["since"] >= REDEMARRAGE_ALERTE_S:
        jours = (t - rb["since"]) // 86400
        paquets = ", ".join(rb["packages"][:3])
        sortie.append(("redemarrage", f"Redémarrage requis depuis {jours} jours", f"Redémarrage requis depuis {jours} jours" + (f" ({paquets})." if paquets else ".")))
    if s["config_known"] and s["permit_root_login"] == "yes" and s["password_authentication"] == "yes":
        sortie.append(("ssh_root", "Connexion root par mot de passe permise", "sshd_config : PermitRootLogin yes et PasswordAuthentication yes."))
    return sortie


SUJETS = ("maj", "redemarrage", "ssh_root")


async def recevoir(agent_id: str, m: dict) -> None:
    """Message « host_security » : relevé gardé, alertes jugées."""
    x = propre(m.get("report"))
    if x is None:
        return
    t = maintenant()
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet = surveillance._projet_de(a)
        a.securite, a.securite_le = x, t
        ouverts = set()
        for suffixe, titre, detail in constats(x, t):
            ouverts.add(suffixe)
            await surveillance.ouvrir(
                s, effets, a.espace_id, f"securite:{a.id}:{suffixe}", "securite", projet or None, f"{titre} · {a.hote}", detail, "alerte", {"agent": a.id}
            )
        for suffixe in SUJETS:
            if suffixe not in ouverts:
                await surveillance.resoudre(s, effets, a.espace_id, f"securite:{a.id}:{suffixe}", "releve")
        await s.commit()
    webhooks.notifier(effets)


@r.get("/projets/{nom}/securite")
async def vue(nom: str, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    p = (await s.execute(select(Projet).where(Projet.espace_id == c.espace_id, Projet.nom == nom))).scalar_one_or_none()
    if p is None or p.retire_le is not None:
        raise HTTPException(404, "Projet inconnu.")
    a = await s.get(Agent, p.agent_id) if p.agent_id else None
    e = await s.get(Espace, c.espace_id)
    return {
        "releve": a.securite if a else None,
        "recu_le": a.securite_le if a else None,
        "droit": formules.droits(e).securite_hote,
        "seuil_redemarrage_j": REDEMARRAGE_ALERTE_S // 86400,
    }
