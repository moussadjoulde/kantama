"""Lot 6 : connecteurs de plateformes (Vercel, Cloudflare, Supabase, EAS, GitHub) et coûts consolidés.

Le central ne connaît AUCUN jeton : l'agent lit les plateformes lui-même (jeton chiffré de bout en bout,
lot 5) et n'annonce que ce que les API lui ont rendu (inventaire « connectors »). Le central le garde
pour l'afficher, en tire l'historique des coûts lus par API, et vérifie à la préparation qu'un geste se
signe dans l'environnement de son connecteur (l'agent le revérifie : il reste seul juge).
"""

from __future__ import annotations

import json
import re
import time
from decimal import Decimal, InvalidOperation

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from .crypto import maintenant
from .modeles import CoutJour, CoutReleve

FOURNISSEURS = ("vercel", "cloudflare", "supabase", "eas", "github", "hetzner")
# Liste fermée des gestes (aucun n'est destructif) : la même que celle de l'agent.
ACTIONS = {
    "core.vercel.redeploy",
    "core.vercel.promote",
    "core.cloudflare.purge",
    "core.github.rerun",
    "core.github.dispatch",
    # Lot N5 : Hetzner Cloud (snapshot du serveur déclaré ; suppression d'un snapshot de ce serveur, à deux appareils).
    "core.hetzner.snapshot",
    "core.hetzner.snapshot_delete",
}
STATUTS = ("ok", "alerte", "panne")
RE_MOIS = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
RE_VARIABLE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
TAILLE_MAX = 96 * 1024  # par connecteur, une fois sérialisé


def _texte(v, n: int) -> str:
    return v[:n] if isinstance(v, str) else ""


def _https(v) -> str:
    """Seul un lien https est gardé (rien d'autre n'est rendu cliquable dans la console)."""
    u = _texte(v, 500)
    return u if u.startswith("https://") and not any(c in u for c in " \"'<>") else ""


def _entier(v) -> int | None:
    return v if isinstance(v, int) and not isinstance(v, bool) else None


def _element(x: dict) -> dict:
    actions = []
    for a in x.get("actions") or []:
        if isinstance(a, dict) and a.get("id") in ACTIONS and isinstance(a.get("params"), dict):
            params = {str(k)[:32]: _texte(v, 200) for k, v in list(a["params"].items())[:8]}
            actions.append({"id": a["id"], "label": _texte(a.get("label"), 60), "params": params})
    e = {k: _texte(x.get(k), 300) for k in ("id", "title", "detail", "state")}
    e["status"] = x.get("status") if x.get("status") in STATUTS else ""
    e["url"] = _https(x.get("url"))
    e["at"] = _entier(x.get("at"))
    e["actions"] = actions[:4]
    if isinstance(x.get("extra"), dict):
        e["extra"] = {str(k)[:32]: _texte(v, 200) for k, v in list(x["extra"].items())[:4]}
    return e


def _couts(liste) -> list[dict]:
    couts = []
    for x in (liste if isinstance(liste, list) else [])[:24]:
        if not isinstance(x, dict) or not RE_MOIS.match(str(x.get("month", ""))):
            continue
        montant = x.get("amount")
        if isinstance(montant, bool) or not isinstance(montant, int | float) or montant != montant or abs(montant) > 1e12:
            continue
        couts.append({"month": x["month"], "amount": montant, "currency": _texte(x.get("currency"), 8), "source": "api", "detail": _texte(x.get("detail"), 200)})
    return couts


def nettoyer(liste) -> list[dict]:
    """Garde la forme attendue de l'inventaire « connectors » (bornée). Rien n'y est secret par construction :
    l'agent n'y met jamais de jeton (seul le NOM de la variable qui le porte)."""
    sortie = []
    for c in liste if isinstance(liste, list) else []:
        if not isinstance(c, dict) or c.get("provider") not in FOURNISSEURS or not isinstance(c.get("name"), str):
            continue
        propre = {k: _texte(c.get(k), 200) for k in ("name", "label", "provider", "env", "target", "summary", "error", "costs_error")}
        propre["name"] = propre["name"][:32]
        propre["token"] = c["token"] if isinstance(c.get("token"), str) and RE_VARIABLE.match(c["token"]) else ""
        propre["token_set"] = c.get("token_set") is True
        propre["status"] = c.get("status") if c.get("status") in STATUTS else ""
        propre["costs_mode"] = "api" if c.get("costs_mode") == "api" else ""
        for k in ("read_at", "costs_at"):
            propre[k] = _entier(c.get(k))
        sections = []
        for s in (c.get("sections") or [])[:10]:
            if isinstance(s, dict):
                items = [_element(x) for x in (s.get("items") or [])[:50] if isinstance(x, dict)]
                total = _entier(s.get("total"))
                sections.append(
                    {"kind": _texte(s.get("kind"), 32), "title": _texte(s.get("title"), 80), "total": total if total is not None else len(items), "items": items}
                )
        propre["sections"] = sections
        propre["costs"] = _couts(c.get("costs"))
        if len(json.dumps(propre)) > TAILLE_MAX:
            propre["sections"] = []
            propre["error"] = propre["error"] or "état trop volumineux : non gardé"
        sortie.append(propre)
        if len(sortie) >= 20:
            break
    return sortie


def bilan_propre(b) -> dict | None:
    """Bilan d'un geste joint au résultat signé (connecteur, cible, réponse du fournisseur) ; jamais de jeton."""
    if not isinstance(b, dict):
        return None
    propre = {k: _texte(b.get(k), 300) for k in ("connector", "provider", "target", "ref")}
    propre["http"] = _entier(b.get("http"))
    propre["url"] = _https(b.get("url"))
    return propre


async def synchroniser_couts(s: AsyncSession, espace_id: str, projet: str, connecteurs: list[dict], t: int | None = None) -> None:
    """Historique des coûts lus par API : un montant par (connecteur, mois, devise), remplacé à chaque relevé.
    Rien n'est calculé ni converti : montant et devise tels que l'API les a rendus. Lot M (§51) : le montant du mois
    en cours est aussi gardé par jour (dernier relevé du jour), pour repérer un coût qui bondit d'un jour à l'autre."""
    t = maintenant() if t is None else t
    mois_t, jour_t = time.strftime("%Y-%m", time.gmtime(t)), time.strftime("%Y-%m-%d", time.gmtime(t))
    for c in connecteurs:
        for x in c.get("costs") or []:
            try:
                montant = Decimal(str(x["amount"])).quantize(Decimal("0.01"))
            except (InvalidOperation, KeyError):
                continue
            cle = (
                CoutReleve.espace_id == espace_id,
                CoutReleve.projet == projet,
                CoutReleve.connecteur == c["name"],
                CoutReleve.mois == x["month"],
                CoutReleve.devise == x["currency"],
            )
            ligne = (await s.execute(select(CoutReleve).where(*cle))).scalar_one_or_none()
            if ligne is None:
                ligne = CoutReleve(espace_id=espace_id, projet=projet, connecteur=c["name"], mois=x["month"], devise=x["currency"])
                s.add(ligne)
            ligne.fournisseur, ligne.montant, ligne.detail, ligne.releve_le = c["provider"], montant, x.get("detail", "")[:200], t
            if x["month"] == mois_t:
                stmt = insert(CoutJour).values(
                    espace_id=espace_id,
                    projet=projet,
                    connecteur=c["name"],
                    fournisseur=c["provider"],
                    devise=x["currency"],
                    mois=mois_t,
                    jour=jour_t,
                    montant=montant,
                    releve_le=t,
                )
                await s.execute(
                    stmt.on_conflict_do_update(
                        index_elements=[CoutJour.espace_id, CoutJour.projet, CoutJour.connecteur, CoutJour.devise, CoutJour.jour],
                        set_={"montant": stmt.excluded.montant, "releve_le": stmt.excluded.releve_le, "fournisseur": stmt.excluded.fournisseur},
                    )
                )


def connecteur(inventaire: dict | None, nom: str) -> dict | None:
    for c in (inventaire or {}).get("connectors") or []:
        if isinstance(c, dict) and c.get("name") == nom:
            return c
    return None
