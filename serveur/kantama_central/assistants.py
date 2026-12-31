"""Lot 6 : serveur MCP (Model Context Protocol) pour les assistants — docs/protocole-central-agent.md §20.

Un assistant (Claude Code, Claude Desktop…) CONSULTE les projets et PRÉPARE des ordres. Il ne peut ni
les signer, ni les approuver, ni les transmettre : ce module n'importe ni la vérification des passkeys,
ni le relais vers les agents, et aucun de ses outils n'y mène (tests/test_assistants.py le vérifie).
Un ordre préparé ici est un brouillon comme un autre : un humain le relit dans la console et le signe
par passkey, puis l'agent revérifie tout contre SA liste de confiance (D6).

Transport : Streamable HTTP sur `/mcp`, par le SDK officiel `mcp` (2.3.0, épinglé), sans état
(`stateless`) et en réponses JSON. Il sert les deux époques du protocole : 2026-07-28 (métadonnées par
requête, sans poignée de main) et 2025-11-25 et antérieures (poignée de main `initialize`).

Authentification : `Authorization: Bearer kmcp_…`, jeton d'accès personnel créé dans la console
(routes_assistants.py), vérifié à CHAQUE requête HTTP (une révocation prend effet aussitôt). Le cookie
de session de la console n'est jamais lu ici : une page web ne peut pas se servir de la session d'un
navigateur pour appeler ce point (pas de « confused deputy », pas de CSRF).
"""

from __future__ import annotations

import collections
import contextlib
import json
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import HTTPException
from mcp.server import MCPServer
from mcp.server.mcpserver import Context
from mcp.server.mcpserver.exceptions import ToolError
from mcp_types import ToolAnnotations
from pydantic import Field
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import Receive, Scope, Send

from . import journal
from .auth import Courant
from .config import reglages, url_console
from .connexions import registre
from .crypto import de64, maintenant, sha256
from .db import fabrique
from .erreurs import masquer
from .modeles import Evenement, JetonMcp, Ordre, Utilisateur

CLE_SCOPE = "kantama.assistant"  # identité authentifiée, posée dans le scope ASGI par PointMcp
INSTRUCTIONS = (
    "Kantama : console de production d'un développeur (projets, agents sur les serveurs, déploiements, alertes, "
    "erreurs, sauvegardes, journal chaîné). Vous pouvez tout CONSULTER. Avec un jeton de portée « preparation », "
    "vous pouvez PRÉPARER un ordre (preparer_ordre) : il n'est PAS exécuté. Un humain doit le relire et le signer "
    "par passkey dans la console, dans les 5 minutes, depuis le lien renvoyé ; donnez-lui ce lien. Ensuite, "
    "voir_ordre donne le reçu et le résultat signés par l'agent. Vous ne pouvez ni signer, ni approuver, ni "
    "transmettre un ordre."
)


@dataclass(frozen=True)
class Identite:
    jeton_id: str
    nom: str
    portee: str
    utilisateur_id: str
    espace_id: str


class Refus(Exception):
    """Refus attendu (portée, limite, paramètre) : renvoyé à l'assistant comme erreur d'outil."""


# ── Utilitaires de mise en forme : réponses compactes, dates lisibles ───────
def iso(t: int | float | None) -> str | None:
    return None if t is None else datetime.fromtimestamp(int(t), UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _compact(v: Any) -> Any:
    """Retire les clés vides : moins de jetons pour le modèle, rien d'inventé."""
    if isinstance(v, dict):
        return {k: _compact(x) for k, x in v.items() if x is not None and x != [] and x != {}}
    if isinstance(v, list):
        return [_compact(x) for x in v]
    return v


def _json(v: Any) -> str:
    return json.dumps(_compact(v), ensure_ascii=False, separators=(",", ":"))


def lien_ordre(ordre_id: str) -> str:
    return f"{url_console()}/a-signer?ordre={ordre_id}"


def _message(e: HTTPException) -> str:
    d = e.detail
    if isinstance(d, dict):
        return str(d.get("message") or d)
    return str(d)


# ── Limites de débit (mémoire du processus) ─────────────────────────────────
_fenetres: dict[tuple[str, str], collections.deque] = {}
_refus_notes: dict[str, float] = {}


def _depasse(cle: tuple[str, str], limite: int, fenetre: float = 60.0) -> bool:
    """Fenêtre glissante : vrai si `limite` événements ont déjà eu lieu dans la dernière minute."""
    t = time.monotonic()
    d = _fenetres.setdefault(cle, collections.deque())
    while d and t - d[0] > fenetre:
        d.popleft()
    if len(d) >= limite:
        return True
    d.append(t)
    return False


# ── Authentification, au niveau HTTP (avant le SDK) ─────────────────────────
def _jsonrpc_erreur(statut: int, message: str, entetes: dict | None = None) -> JSONResponse:
    # Corps JSON-RPC sans `id` (spécification, Streamable HTTP), ce que les clients savent afficher.
    return JSONResponse({"jsonrpc": "2.0", "id": None, "error": {"code": -32001 if statut in (401, 403) else -32000, "message": message}}, statut, headers=entetes)


NON_AUTORISE = {"WWW-Authenticate": 'Bearer realm="kantama-mcp"'}


async def authentifier(entetes: Headers) -> Identite | str:
    """Identité du jeton, ou la raison du refus (texte)."""
    h = entetes.get("authorization", "")
    if not h.lower().startswith("bearer "):
        return "Jeton d'accès requis : Authorization: Bearer kmcp_…"
    jeton = h[7:].strip()
    if not jeton.startswith("kmcp_") or len(jeton) > 100:
        return "Jeton d'accès inconnu."
    t = maintenant()
    async with fabrique()() as s:
        j = (await s.execute(select(JetonMcp).where(JetonMcp.jeton_sha256 == sha256(jeton.encode())))).scalar_one_or_none()
        if j is None:
            return "Jeton d'accès inconnu."
        raison = "Jeton révoqué." if j.revoque_le else "Jeton expiré." if j.expire_le <= t else None
        if raison:
            # Tracé (au plus une fois par minute et par jeton, pour qu'un client obstiné ne noie pas le journal).
            if time.monotonic() - _refus_notes.get(j.id, -1e9) > 60:
                _refus_notes[j.id] = time.monotonic()
                await journal.inscrire(s, j.espace_id, "assistant.refus", {"jeton": j.id, "nom": j.nom, "raison": raison})
                await s.commit()
            return raison
        if j.utilise_le is None or t - j.utilise_le >= 30:
            j.utilise_le = t
            await s.commit()
        return Identite(j.id, j.nom, j.portee, j.utilisateur_id, j.espace_id)


class PointMcp:
    """Application ASGI de `/mcp` : Origin, jeton, débit, puis le gestionnaire du SDK."""

    def __init__(self) -> None:
        self.gestionnaire = None  # posé par vie() au démarrage du central

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        entetes = Headers(scope=scope)
        origine = entetes.get("origin")
        # Spécification (Streamable HTTP, sécurité) : un Origin présent et non autorisé → 403.
        if origine is not None and origine.rstrip("/") not in [o.rstrip("/") for o in reglages().mcp_origines]:
            await _jsonrpc_erreur(403, "Origine refusée.")(scope, receive, send)
            return
        ident = await authentifier(entetes)
        if isinstance(ident, str):
            await _jsonrpc_erreur(401, ident, NON_AUTORISE)(scope, receive, send)
            return
        if _depasse((ident.jeton_id, "appels"), reglages().mcp_appels_min):
            await _jsonrpc_erreur(429, "Trop de requêtes pour ce jeton : réessayez dans une minute.", {"Retry-After": "60"})(scope, receive, send)
            return
        if self.gestionnaire is None:
            await _jsonrpc_erreur(503, "Serveur MCP pas encore démarré.")(scope, receive, send)
            return
        scope[CLE_SCOPE] = ident
        await self.gestionnaire.handle_request(scope, receive, send)


point = PointMcp()


# ── Exécution d'un outil : identité, journal chaîné, erreurs ────────────────
def _identite(ctx: Context) -> Identite:
    req = ctx.request_context.request
    ident = getattr(req, "scope", {}).get(CLE_SCOPE) if req is not None else None
    if not isinstance(ident, Identite):  # jamais atteint par /mcp : PointMcp authentifie avant
        raise ToolError("Jeton d'accès requis.")
    return ident


Travail = Callable[[AsyncSession, Courant, Identite], Awaitable[tuple[Any, dict]]]


async def _executer(ctx: Context, outil: str, travail: Travail) -> str:
    """Exécute `travail` dans une transaction et inscrit l'appel au journal chaîné de l'espace :
    qui (utilisateur), quel outil, quel jeton (son identifiant, JAMAIS sa valeur), réussi ou refusé."""
    ident = _identite(ctx)
    base = {"jeton": ident.jeton_id, "nom": ident.nom, "outil": outil, "par": ident.utilisateur_id}
    async with fabrique()() as s:
        u = await s.get(Utilisateur, ident.utilisateur_id)
        if u is None or u.etat != "actif" or u.retire_le is not None:
            # Révision du 2026-11-17 (D62) : le jeton est lié à un membre ; retiré, suspendu ou en attente, il ne lit plus rien.
            raise ToolError("Jeton d'accès inconnu.")
        c = Courant(utilisateur=u, passkey_id="")
        try:
            resultat, extra = await travail(s, c, ident)
        except (Refus, HTTPException) as e:
            await s.rollback()
            raison = _message(e) if isinstance(e, HTTPException) else str(e)
            await journal.inscrire(s, ident.espace_id, "assistant.appel", {**base, "ok": False, "raison": raison[:200]})
            await s.execute(update(JetonMcp).where(JetonMcp.id == ident.jeton_id).values(appels=JetonMcp.appels + 1))
            await s.commit()
            raise ToolError(raison) from None
        except Exception:
            await s.rollback()
            await journal.inscrire(s, ident.espace_id, "assistant.appel", {**base, "ok": False, "raison": "erreur interne"})
            await s.commit()
            raise ToolError("Erreur interne du central.") from None
        await journal.inscrire(s, ident.espace_id, "assistant.appel", {**base, "ok": True, **extra})
        await s.execute(update(JetonMcp).where(JetonMcp.id == ident.jeton_id).values(appels=JetonMcp.appels + 1))
        await s.commit()
    return _json(resultat)


# ── Vues compactes ──────────────────────────────────────────────────────────
def _agent_court(a: dict | None) -> dict | None:
    if not a:
        return None
    en_ligne = registre.connecte(a["id"]) if a.get("id") else False
    return {"hote": a.get("hote"), "statut": a.get("statut"), "en_ligne": en_ligne, "dernier_signe": iso(a.get("dernier_signe"))}


def _declaration(d: dict) -> dict:
    cles = ("name", "label", "type", "required", "choices", "pattern", "min", "max", "max_length")
    params = [{k: p.get(k) for k in cles} for p in d.get("params") or [] if isinstance(p, dict)]
    return {
        "id": d.get("id"),
        "label": d.get("label"),
        "niveau": d.get("level"),
        "niveaux_par_env": d.get("levels"),
        "environnements": d.get("environments") or None,
        "params": params,
    }


def _ordre_court(o: dict) -> dict:
    return {
        "id": o["id"],
        "action": o["action"],
        "libelle": o.get("libelle"),
        "projet": o["projet"],
        "env": o["env"],
        "statut": o["statut"],
        "signatures": f"{o['signees']}/{o['requises']}",
        "prepare_le": iso(o["cree_le"]),
        "expire_le": iso(o["expire_le"]) if o["statut"] == "draft" else None,
        "assistant": (o.get("assistant") or {}).get("nom"),
    }


def _params_signes(octets: str | None) -> dict | None:
    """Paramètres lus dans les octets exacts de l'ordre (ce qui est ou sera signé)."""
    try:
        return json.loads(de64(octets)).get("params") if octets else None
    except (ValueError, AttributeError):
        return None


def _resultat(r: dict | None) -> dict | None:
    """Résultat d'exécution LU DANS LES OCTETS SIGNÉS par l'agent (comme le tiroir de la console), pas dans un
    résumé du central. Le central ne l'a gardé qu'après avoir vérifié la signature Ed25519 (domaine
    kantama/resultat/v1). Les dernières lignes, déjà masquées par l'agent, sont masquées une seconde fois ici."""
    if not r:
        return None
    try:
        x = json.loads(de64(r["octets"]))
    except (KeyError, ValueError):
        return {"statut": r.get("status"), "illisible": True}
    sauvegarde = x.get("backup") if isinstance(x.get("backup"), dict) else {}
    return {
        "statut": x.get("status"),
        "raison": masquer(x.get("reason"), 300),
        "code_de_sortie": x.get("exit_code"),
        "duree_ms": x.get("duration_ms"),
        "commit": x.get("commit"),
        "branche": x.get("branch"),
        "hote": x.get("host"),
        "cible": x.get("target"),
        "variables_posees": x.get("set"),
        "variables_retirees": x.get("unset"),
        "sauvegarde": {k: sauvegarde.get(k) for k in ("name", "kind", "size", "sha256", "tables", "rows") if sauvegarde.get(k) is not None} or None,
        "lignes": x.get("lines"),
        "dernieres_lignes": [masquer(str(y), 300) for y in (x.get("tail") or [])[-20:]],
        "termine_le": iso(x.get("finished_at")),
        "sha256": r.get("sha256"),
        "signe_par_agent": True,
    }


# ── Le serveur et ses outils ────────────────────────────────────────────────
LECTURE = ToolAnnotations(read_only_hint=True, open_world_hint=False)
Projet = Annotated[str, Field(description="Nom du projet (tel que renvoyé par lister_projets).", max_length=64)]


def construire() -> MCPServer:
    """Un serveur neuf (le gestionnaire de sessions du SDK ne se lance qu'une fois par instance)."""
    from . import routes_agents, routes_erreurs, routes_ordres, routes_sauvegardes, routes_surveillance

    srv = MCPServer("Kantama", title="Kantama", version="0.1.0", instructions=INSTRUCTIONS)

    @srv.tool(annotations=LECTURE)
    async def lister_projets(ctx: Context) -> str:
        """Tous les projets de l'espace : environnements, agent (en ligne ou non), sondes saines/total, alertes actives."""

        async def t(s, c, _):
            ps = await routes_ordres.projets(c=c, s=s)
            return [
                {
                    "nom": p["nom"],
                    "libelle": p["libelle"] if p["libelle"] != p["nom"] else None,
                    "environnements": p["environnements"],
                    "agent": _agent_court(p["agent"]),
                    "sondes": f"{p['sondes']['ok']}/{p['sondes']['total']} saines" if p["sondes"]["total"] else None,
                    "alertes_actives": p["alertes"],
                    "actions": p["actions"],
                }
                for p in ps
            ], {}

        return await _executer(ctx, "lister_projets", t)

    @srv.tool(annotations=LECTURE)
    async def lister_agents(ctx: Context) -> str:
        """Agents (un par serveur) : hôte, statut d'enrôlement, en ligne, muet, version, dernier battement."""

        async def t(s, c, _):
            return [
                {
                    "id": a["id"],
                    "hote": a["hote"],
                    "statut": a["statut"],
                    "en_ligne": a["connecte"],
                    "muet": a["muet"] or None,
                    "version": a["version"],
                    "empreinte": a["empreinte"],
                    "dernier_signe": iso(a["dernier_signe"]),
                }
                for a in await routes_agents.lister(c=c, s=s)
            ], {}

        return await _executer(ctx, "lister_agents", t)

    @srv.tool(annotations=LECTURE)
    async def voir_projet(projet: Projet, ctx: Context) -> str:
        """Un projet en détail : services, sondes de santé, certificats, et ses actions déclarées (identifiant,
        niveau de signature, environnements permis, paramètres typés) — utiles pour preparer_ordre."""

        async def t(s, c, _):
            p = await routes_ordres.projet(nom=projet, c=c, s=s)
            return {
                "nom": p["nom"],
                "environnements": p["environnements"],
                "agent": _agent_court(p["agent"]),
                "services": [{"nom": x.get("name"), "etat": x.get("state"), "sante": x.get("health")} for x in p["services"]],
                "sondes": [
                    {
                        "service": x["service"],
                        "env": x["env"],
                        "ok": x["ok"],
                        "perimee": x["perimee"] or None,
                        "latence_ms": x["latence_ms"],
                        "erreur": x["erreur"],
                        "echecs_de_suite": x["echecs"] or None,
                        "depuis": iso(x["depuis"]),
                    }
                    for x in p["sondes"]
                ],
                "certificats": [
                    {"hote": x["hote"], "expire_le": iso(x["expire_le"]), "valide": x["valide"], "gravite": x["gravite"], "erreur": x["erreur"]} for x in p["certificats"]
                ],
                "actions": [_declaration(d) for d in p["actions"]],
                "inventaire_le": iso(p["inventaire_le"]),
            }, {"projet": projet}

        return await _executer(ctx, "voir_projet", t)

    @srv.tool(annotations=LECTURE)
    async def lister_deploiements(projet: Projet, ctx: Context) -> str:
        """Déploiements d'un projet (version en ligne, précédente, derniers commits) et ses prévisualisations par branche."""

        async def t(s, c, _):
            p = await routes_ordres.projet(nom=projet, c=c, s=s)

            def version(v):
                return {"commit": v.get("commit"), "le": iso(v.get("at")), "ordre": v.get("order_id")} if v else None

            return {
                "deploiements": [
                    {
                        "env": d.get("env"),
                        "service": d.get("service"),
                        "branche": d.get("branch"),
                        "adresses": d.get("hosts"),
                        "en_ligne": version(d.get("current")),
                        "precedente": version(d.get("previous")),
                        "commits_recents": [
                            {"sha": x.get("sha"), "titre": x.get("subject"), "auteur": x.get("author"), "le": iso(x.get("at"))} for x in (d.get("commits") or [])[:5]
                        ],
                        "erreur": d.get("error"),
                    }
                    for d in p["deploiements"]
                ],
                "previsualisations": [
                    {
                        "env": v.get("env"),
                        "service": v.get("service"),
                        "max": v.get("max"),
                        "en_ligne": [
                            {"branche": x.get("branch"), "adresse": x.get("host"), "commit": x.get("commit"), "expire_le": iso(x.get("expires_at"))}
                            for x in v.get("online") or []
                        ],
                        "branches": [x.get("name") for x in (v.get("branches") or [])[:20]],
                        "erreur": v.get("error"),
                    }
                    for v in p.get("previsualisations") or []
                ],
            }, {"projet": projet}

        return await _executer(ctx, "lister_deploiements", t)

    @srv.tool(annotations=LECTURE)
    async def lister_alertes(
        ctx: Context,
        etat: Annotated[str, Field(description="actives (défaut : ouvertes, prises en main, en sommeil), ouverte, prise, sommeil, ou resolues.")] = "actives",
        projet: Annotated[str | None, Field(description="Limiter à un projet.", max_length=64)] = None,
    ) -> str:
        """Alertes de la surveillance (sondes, agents muets, certificats, exécutions, sauvegardes, tâches, erreurs)."""

        async def t(s, c, _):
            if etat not in ("actives", "ouverte", "prise", "sommeil", "resolues"):
                raise Refus("etat : actives, ouverte, prise, sommeil ou resolues.")
            r = await routes_surveillance.lister(etat=etat, projet=projet, c=c, s=s)
            return {
                "compte": r["compte"],
                "alertes": [
                    {
                        "id": a["id"],
                        "projet": a["projet"],
                        "regle": a["regle"],
                        "gravite": a["gravite"],
                        "etat": a["etat"],
                        "titre": a["titre"],
                        "detail": a["detail"],
                        "ouverte_le": iso(a["ouverte_le"]),
                        "prise_par": a["prise_par"],
                        "sommeil_jusqua": iso(a["sommeil_jusqua"]),
                        "resolue_le": iso(a["resolue_le"]),
                    }
                    for a in r["alertes"][:100]
                ],
            }, {}

        return await _executer(ctx, "lister_alertes", t)

    @srv.tool(annotations=LECTURE)
    async def lister_erreurs(
        projet: Projet,
        ctx: Context,
        etat: Annotated[str, Field(description="non_resolue (défaut), resolue ou ignoree.")] = "non_resolue",
    ) -> str:
        """Erreurs reçues des applications d'un projet (format Sentry), regroupées ; résumés déjà masqués à la réception."""

        async def t(s, c, _):
            if etat not in routes_erreurs.ETATS:
                raise Refus("etat : non_resolue, resolue ou ignoree.")
            r = await routes_erreurs.erreurs_projet(nom=projet, etat=etat, c=c, s=s)
            return {
                "comptes": r["comptes"],
                "occurrences_24h": r["occurrences_24h"],
                "erreurs": [
                    {
                        "id": g["id"],
                        "titre": masquer(g["titre"], 300),
                        "lieu": masquer(g["lieu"], 200),
                        "niveau": g["niveau"],
                        "etat": g["etat"],
                        "occurrences": g["compte"],
                        "premiere": iso(g["premiere"]),
                        "derniere": iso(g["derniere"]),
                        "environnements": g["environnements"],
                        "version": g["version"],
                    }
                    for g in r["erreurs"][:50]
                ],
            }, {"projet": projet}

        return await _executer(ctx, "lister_erreurs", t)

    @srv.tool(annotations=LECTURE)
    async def lister_sauvegardes(
        ctx: Context,
        projet: Annotated[str | None, Field(description="Un projet (historique compris) ; sans : vue d'ensemble.", max_length=64)] = None,
    ) -> str:
        """Sauvegardes déclarées : dernière copie, prochaine échéance, dernier essai de restauration, échecs."""

        def ligne(x: dict) -> dict:
            return {
                "le": iso(x.get("at")),
                "sorte": x.get("sorte"),
                "nom": x.get("nom"),
                "statut": x.get("statut"),
                "taille": x.get("taille"),
                "raison": masquer(x.get("raison"), 200),
            }

        async def t(s, c, _):
            if projet:
                r = await routes_sauvegardes.sauvegardes_projet(nom=projet, c=c, s=s)
                return {
                    "sauvegardes": [
                        {
                            "nom": b.get("name"),
                            "sorte": b.get("kind"),
                            "env": b.get("env"),
                            "frequence": b.get("every"),
                            "garde": b.get("keep"),
                            "prochaine": iso(b.get("next_at")),
                            "copies": len([x for x in b.get("copies") or [] if isinstance(x, dict)]),
                            "en_cours": b.get("running"),
                            "derniere_erreur": masquer(b.get("last_error"), 200),
                        }
                        for b in r["sauvegardes"]
                    ],
                    "historique": [ligne(x) for x in r["historique"][:15]],
                }, {"projet": projet}
            r = await routes_sauvegardes.sauvegardes_espace(c=c, s=s)
            return {
                "faites_24h": r["faites_24h"],
                "echecs_24h": r["echecs_24h"],
                "sauvegardes": [
                    {
                        "projet": b["projet"],
                        "nom": b["nom"],
                        "sorte": b["kind"],
                        "env": b["env"],
                        "copies": b["copies"],
                        "derniere": iso((b["derniere"] or {}).get("at")),
                        "prochaine": iso(b["next_at"]),
                        "dernier_essai": (b["dernier_essai"] or {}).get("status") if isinstance(b["dernier_essai"], dict) else None,
                        "derniere_erreur": masquer(b["derniere_erreur"], 200),
                    }
                    for b in r["sauvegardes"]
                ],
            }, {}

        return await _executer(ctx, "lister_sauvegardes", t)

    @srv.tool(annotations=LECTURE)
    async def lire_journal(
        ctx: Context,
        type: Annotated[str | None, Field(description="Préfixe du type d'événement, ex. « ordre. », « alerte. », « agent. ».", max_length=48)] = None,
        projet: Annotated[str | None, Field(description="Limiter aux événements de ce projet.", max_length=64)] = None,
        derniers: Annotated[int, Field(description="Nombre d'événements, les plus récents (1 à 200).", ge=1, le=200)] = 50,
    ) -> str:
        """Journal chaîné de l'espace (chaque événement contient l'empreinte du précédent), filtré, du plus ancien au plus récent."""

        async def t(s, c, _):
            q = select(Evenement).where(Evenement.espace_id == c.espace_id)
            if type:
                q = q.where(Evenement.type.startswith(type, autoescape=True))
            if projet:
                q = q.where(Evenement.donnees["projet"].astext == projet)
            lignes = (await s.execute(q.order_by(Evenement.seq.desc()).limit(derniers))).scalars().all()
            tete = (await s.execute(select(func.max(Evenement.seq)).where(Evenement.espace_id == c.espace_id))).scalar_one_or_none()
            # Aucune clé « secret… » n'est rendue (l'événement webhook.configure garde un début de secret).
            return {
                "tete": tete,
                "evenements": [
                    {
                        "seq": e.seq,
                        "type": e.type,
                        "le": iso(e.at),
                        "data": {k: v for k, v in (e.donnees or {}).items() if "secret" not in k},
                        "empreinte": e.empreinte.hex()[:16],
                    }
                    for e in reversed(lignes)
                ],
            }, {}

        return await _executer(ctx, "lire_journal", t)

    @srv.tool(annotations=LECTURE)
    async def lister_ordres(
        ctx: Context,
        statut: Annotated[
            str | None,
            Field(
                description="Filtre, séparé par des virgules : draft (à signer), waiting, sent, accepted, refused, succeeded, failed, expired, abandoned.",
                max_length=120,
            ),
        ] = None,
        projet: Annotated[str | None, Field(description="Limiter à un projet.", max_length=64)] = None,
        limite: Annotated[int, Field(ge=1, le=100, description="Nombre d'ordres, les plus récents d'abord.")] = 20,
    ) -> str:
        """Ordres de l'espace et leur statut (à signer, transmis, accepté, exécuté, échec…)."""

        async def t(s, c, _):
            os_ = await routes_ordres.lister(statut=statut, c=c, s=s)
            return [{**_ordre_court(o), "lien": lien_ordre(o["id"]) if o["statut"] == "draft" else None} for o in os_ if not projet or o["projet"] == projet][:limite], {}

        return await _executer(ctx, "lister_ordres", t)

    @srv.tool(annotations=LECTURE)
    async def voir_ordre(ordre_id: Annotated[str, Field(description="Identifiant de l'ordre (ord_…).", max_length=64)], ctx: Context) -> str:
        """Un ordre : paramètres lus dans ses octets, signatures, reçu signé de l'agent et résultat signé de l'exécution."""

        async def t(s, c, _):
            o = await routes_ordres.detail(ordre_id=ordre_id, c=c, s=s)
            recu = o.get("recu") or None
            return {
                **_ordre_court({**o, "libelle": (o.get("declaration") or {}).get("label")}),
                "params": _params_signes(o.get("octets")),
                "niveau": o["niveau"],
                "signataires": [x.get("libelle") for x in o["signataires"]],
                "lien": lien_ordre(o["id"]),
                "transmis_le": iso(o["transmis_le"]),
                "recu_agent": {"statut": recu.get("status"), "raison": recu.get("reason"), "le": iso(recu.get("at")), "sha256": recu.get("sha256")} if recu else None,
                "resultat": _resultat(o.get("resultat")),
            }, {"ordre": ordre_id}

        return await _executer(ctx, "voir_ordre", t)

    @srv.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False))
    async def preparer_ordre(
        projet: Projet,
        env: Annotated[str, Field(description="Environnement (voir voir_projet).", max_length=32)],
        action: Annotated[str, Field(description="Identifiant d'une action déclarée du projet (voir voir_projet), ex. core.service.restart.", max_length=96)],
        ctx: Context,
        params: Annotated[dict[str, Any] | None, Field(description="Paramètres de l'action, selon sa déclaration.")] = None,
    ) -> str:
        """PRÉPARE un ordre sans l'exécuter (portée « preparation » requise). Renvoie son identifiant, son résumé et le
        lien de la console où un humain le relit et le signe par passkey (valable 5 minutes). Rien ne s'exécute sans
        cette signature ; l'agent revérifie ensuite tout. Suivre l'issue avec voir_ordre."""

        async def t(s, c, ident: Identite):
            if ident.portee != "preparation":
                raise Refus("Portée insuffisante : ce jeton est en lecture seule. Créez un jeton « lecture + préparation » dans la console.")
            g = reglages()
            en_attente = (
                await s.execute(
                    select(func.count())
                    .select_from(Ordre)
                    .where(Ordre.espace_id == c.espace_id, Ordre.statut == "draft", Ordre.expire_le > maintenant(), Ordre.assistant["jeton"].astext == ident.jeton_id)
                )
            ).scalar_one()
            if en_attente >= g.mcp_brouillons_max:
                raise Refus(f"{en_attente} ordres préparés par ce jeton attendent déjà une signature : attendez qu'ils soient signés, abandonnés ou expirés.")
            if _depasse((ident.jeton_id, "preparations"), g.mcp_preparations_min):
                raise Refus(f"Limite atteinte : {g.mcp_preparations_min} ordres préparés par minute pour ce jeton.")
            prep = routes_ordres.Preparation(projet=projet, env=env, action=action, params=params or {})
            o, decl = await routes_ordres.preparer_ordre(s, c, prep, assistant={"jeton": ident.jeton_id, "nom": ident.nom})
            return {
                "ordre": o.id,
                "statut": "draft : attend une signature humaine par passkey (rien n'est exécuté)",
                "resume": {
                    "action": o.action,
                    "libelle": decl.get("label"),
                    "projet": o.projet,
                    "env": o.env,
                    "params": _params_signes(o.octets),
                    "signatures_requises": routes_ordres.REQUISES.get(o.niveau or "single", 1),
                },
                "lien": lien_ordre(o.id),
                "expire_le": iso(o.expire_le),
                "sha256": o.octets_sha256,
            }, {"ordre": o.id}

        return await _executer(ctx, "preparer_ordre", t)

    return srv


@contextlib.asynccontextmanager
async def vie() -> AsyncIterator[None]:
    """Démarre le gestionnaire du SDK (sans état, réponses JSON) pour la durée de vie du central.

    La protection DNS-rebinding du SDK (contrôle de l'en-tête Host) reste coupée : derrière un mandataire, le
    Host public n'est pas connu ici, et l'accès repose sur un jeton porteur qu'une page tierce ne connaît pas ;
    l'Origin est contrôlé par PointMcp, comme l'exige la spécification."""
    srv = construire()
    srv.streamable_http_app(stateless_http=True, json_response=True, max_request_body_size=256 * 1024)
    gestionnaire = srv.session_manager
    async with gestionnaire.run():
        point.gestionnaire = gestionnaire
        try:
            yield
        finally:
            point.gestionnaire = None
