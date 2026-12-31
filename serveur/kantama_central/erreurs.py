"""Lot 5 : erreurs des applications, reçues au format des SDK Sentry (docs/protocole-central-agent.md §13).

Ce qui est pris en charge :
  - DSN `{url}/v1/sentry/<n>` + clé publique : les SDK envoient à `/v1/sentry/api/<n>/envelope/`
    (enveloppes, SDK récents) ou `/v1/sentry/api/<n>/store/` (événement JSON, anciens SDK) ;
  - authentification par `X-Sentry-Auth: Sentry sentry_key=…` ou `?sentry_key=…` ;
  - corps brut, gzip ou deflate (brotli si le module est installé), 1 Mio au plus avant ET après
    décompression ; un événement de plus de 256 Kio est refusé (413) ;
  - éléments d'enveloppe « event » seulement ; les autres (transaction, session, client_report,
    attachment, check_in…) sont acceptés et ignorés ;
  - 300 événements par minute et par projet (429 au-delà, avec Retry-After).

Données personnelles : on ne garde qu'un RÉSUMÉ masqué de chaque occurrence (type et message d'exception,
pile d'appels sans variables ni lignes de code, méthode et chemin de la requête sans paramètres, niveau,
environnement, version, noms de l'exécution et du système). Jamais : utilisateur, adresse IP, en-têtes,
cookies, corps de requête, variables locales, « extra », fil d'Ariane, nom du serveur. Dans les textes gardés,
adresses e-mail, adresses IP, suites de 6 chiffres ou plus, mots de passe et jetons évidents sont masqués.
Rétention : 20 occurrences par erreur, 30 jours ; une erreur sans occurrence depuis 90 jours est oubliée.

Règle d'alerte « erreur » (niveaux error et fatal ; une erreur ignorée n'alerte jamais) :
  - nouvelle erreur (première occurrence d'une empreinte) → alerte ;
  - erreur résolue qui revient → alerte (« revenue ») ;
  - recrudescence : KANTAMA_ERREUR_RECRUDESCENCE (100) occurrences dans l'heure UTC en cours → panne ;
  - résolue quand l'erreur est marquée résolue ou ignorée dans la console.
"""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import time
import zlib
from urllib.parse import urlsplit

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal, surveillance, webhooks
from .config import reglages
from .crypto import egal, identifiant, maintenant
from .db import fabrique
from .modeles import CompteErreur, Espace, EvenementErreur, GroupeErreur, ReceptionErreurs

OCCURRENCES_GARDEES = 20
NIVEAUX_ALERTE = {"error", "fatal"}


class Refus(Exception):
    def __init__(self, statut: int, message: str, retry_after: int | None = None):
        super().__init__(message)
        self.statut, self.message, self.retry_after = statut, message, retry_after


# ── Masquage ────────────────────────────────────────────────────────────────
_MASQUES = [
    (re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}"), r"\1 ••••"),
    (re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s:@]+:[^/\s@]+@"), r"\1••••@"),
    (
        re.compile(r"(?i)((?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|session)[A-Za-z0-9_-]*[\"']?\s*[:=]\s*[\"']?)([^\s\"',;&\])}>]+)"),
        r"\1••••",
    ),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"), "••••"),
    (re.compile(r"\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b"), "••••"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "[email]"),
    (re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b"), "[ip]"),
    (re.compile(r"\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}\b"), "[ip]"),
    (re.compile(r"\+?\d(?:[\s.-]?\d){5,}"), "[nombre]"),
]


def masquer(texte: str | None, n: int = 500) -> str | None:
    if texte is None:
        return None
    t = str(texte)[: n * 2]
    for motif, repl in _MASQUES:
        t = motif.sub(repl, t)
    return t[:n]


def _chaine(v, n: int = 200) -> str | None:
    return str(v)[:n] if isinstance(v, (str, int, float)) and not isinstance(v, bool) and str(v) else None


def _chemin(url) -> str | None:
    """Méthode et chemin seulement : ni hôte, ni paramètres, ni fragment."""
    if not isinstance(url, str) or not url:
        return None
    return masquer(urlsplit(url).path or "/", 200)


# ── Lecture du corps ────────────────────────────────────────────────────────
def decompresser(corps: bytes, encodage: str | None) -> bytes:
    maxi = reglages().erreur_corps_max
    e = (encodage or "").strip().lower()
    if e in ("", "identity"):
        return corps
    if e in ("gzip", "deflate"):
        d = zlib.decompressobj(16 + zlib.MAX_WBITS if e == "gzip" else zlib.MAX_WBITS)
        try:
            sortie = d.decompress(corps, maxi + 1)
        except zlib.error as x:
            if e == "deflate":  # « deflate » brut, sans en-tête zlib
                try:
                    d = zlib.decompressobj(-zlib.MAX_WBITS)
                    sortie = d.decompress(corps, maxi + 1)
                except zlib.error:
                    raise Refus(400, "corps compressé illisible") from x
            else:
                raise Refus(400, "corps compressé illisible") from x
        if len(sortie) > maxi or d.unconsumed_tail:
            raise Refus(413, "corps trop grand une fois décompressé")
        return sortie
    if e == "br":
        try:
            import brotli  # type: ignore
        except ImportError as x:
            raise Refus(415, "compression brotli non prise en charge : utilisez gzip") from x
        sortie = brotli.Decompressor().process(corps)  # borné par la taille du corps compressé (1 Mio) × ratio
        if len(sortie) > maxi:
            raise Refus(413, "corps trop grand une fois décompressé")
        return sortie
    raise Refus(415, f"encodage {e} non pris en charge")


def enveloppe(corps: bytes) -> list[dict]:
    """Événements (« event ») d'une enveloppe Sentry ; les autres éléments sont ignorés."""
    fin = corps.find(b"\n")
    try:
        json.loads(corps[: fin if fin >= 0 else len(corps)] or b"{}")
    except ValueError as x:
        raise Refus(400, "en-tête d'enveloppe illisible") from x
    i = fin + 1 if fin >= 0 else len(corps)
    evenements = []
    while i < len(corps):
        nl = corps.find(b"\n", i)
        ligne = corps[i : nl if nl >= 0 else len(corps)]
        i = nl + 1 if nl >= 0 else len(corps)
        if not ligne.strip():
            continue
        try:
            entete = json.loads(ligne)
        except ValueError as x:
            raise Refus(400, "élément d'enveloppe illisible") from x
        longueur = entete.get("length") if isinstance(entete, dict) else None
        if isinstance(longueur, int) and longueur >= 0:
            charge = corps[i : i + longueur]
            i += longueur
            if i < len(corps) and corps[i : i + 1] == b"\n":
                i += 1
        else:
            nl = corps.find(b"\n", i)
            charge = corps[i : nl if nl >= 0 else len(corps)]
            i = nl + 1 if nl >= 0 else len(corps)
        if isinstance(entete, dict) and entete.get("type") == "event":
            if len(charge) > reglages().erreur_evenement_max:
                raise Refus(413, "événement trop grand")
            try:
                ev = json.loads(charge)
            except ValueError as x:
                raise Refus(400, "événement illisible") from x
            if isinstance(ev, dict):
                evenements.append(ev)
    return evenements


# ── Réduction, empreinte, titre ─────────────────────────────────────────────
def _exceptions(ev: dict) -> list[dict]:
    e = ev.get("exception")
    valeurs = e.get("values") if isinstance(e, dict) else e
    return [x for x in valeurs if isinstance(x, dict)][-5:] if isinstance(valeurs, list) else []


def _cadres(exc: dict) -> list[dict]:
    st = exc.get("stacktrace")
    frames = st.get("frames") if isinstance(st, dict) else None
    sortie = []
    for f in (frames if isinstance(frames, list) else [])[-30:]:
        if not isinstance(f, dict):
            continue
        sortie.append(
            {
                "fichier": masquer(_chaine(f.get("filename")) or _chaine(f.get("abs_path"), 300), 200),
                "fonction": _chaine(f.get("function")),
                "module": _chaine(f.get("module")),
                "ligne": f.get("lineno") if isinstance(f.get("lineno"), int) else None,
                "colonne": f.get("colno") if isinstance(f.get("colno"), int) else None,
                "app": f.get("in_app") is True,
            }
        )
    return sortie


def _message(ev: dict) -> tuple[str | None, str | None]:
    """(modèle non formaté, texte formaté)."""
    le = ev.get("logentry")
    if isinstance(le, dict):
        return _chaine(le.get("message"), 1000), _chaine(le.get("formatted") or le.get("message"), 1000)
    m = ev.get("message")
    if isinstance(m, dict):
        return _chaine(m.get("message"), 1000), _chaine(m.get("formatted") or m.get("message"), 1000)
    return _chaine(m, 1000), _chaine(m, 1000)


def reduire(ev: dict) -> dict:
    """Le résumé gardé d'une occurrence : tout le reste est jeté (voir le docstring du module)."""
    exceptions = [
        {
            "type": _chaine(x.get("type")),
            "valeur": masquer(_chaine(x.get("value"), 1000)),
            "module": _chaine(x.get("module")),
            "geree": (x.get("mechanism") or {}).get("handled") if isinstance(x.get("mechanism"), dict) else None,
            "cadres": _cadres(x),
        }
        for x in _exceptions(ev)
    ]
    _, texte = _message(ev)
    req = ev.get("request") if isinstance(ev.get("request"), dict) else {}
    ctx = ev.get("contexts") if isinstance(ev.get("contexts"), dict) else {}

    def nom_version(cle):
        c = ctx.get(cle) if isinstance(ctx.get(cle), dict) else {}
        return {"nom": _chaine(c.get("name"), 60), "version": _chaine(c.get("version"), 60)} if c.get("name") else None

    sdk = ev.get("sdk") if isinstance(ev.get("sdk"), dict) else {}
    return {
        "exceptions": exceptions,
        "message": masquer(texte),
        "niveau": _chaine(ev.get("level"), 16) or "error",
        "plateforme": _chaine(ev.get("platform"), 32),
        "environnement": _chaine(ev.get("environment"), 64),
        "version": _chaine(ev.get("release"), 200),
        "transaction": masquer(_chaine(ev.get("transaction")), 200),
        "requete": {"methode": _chaine(req.get("method"), 10), "chemin": _chemin(req.get("url"))} if req.get("url") or req.get("method") else None,
        "execution": nom_version("runtime"),
        "systeme": nom_version("os"),
        "navigateur": nom_version("browser"),
        "sdk": {"nom": _chaine(sdk.get("name"), 60), "version": _chaine(sdk.get("version"), 30)} if sdk.get("name") else None,
    }


def _normaliser(t: str) -> str:
    return re.sub(r"\d+", "0", re.sub(r"0x[0-9a-fA-F]+", "0x0", t))[:500]


def empreinte(ev: dict, r: dict) -> str:
    """Regroupement : `fingerprint` de l'événement s'il en a un ; sinon type d'exception + pile (cadres de
    l'application d'abord, module ou fichier + fonction, sans numéro de ligne) ; sinon modèle du message."""
    defaut: list[str] = []
    if r["exceptions"]:
        x = r["exceptions"][-1]
        cadres = [c for c in x["cadres"] if c["app"]] or x["cadres"]
        defaut = [x["type"] or "?"] + [f"{c['module'] or c['fichier'] or '?'}:{c['fonction'] or '?'}" for c in cadres]
        if not cadres:
            defaut.append(_normaliser(x["valeur"] or ""))
    else:
        modele, texte = _message(ev)
        defaut = ["message", _normaliser(masquer(modele or texte or "", 1000) or "")]
    parties = defaut
    fp = ev.get("fingerprint")
    if isinstance(fp, list) and fp and all(isinstance(p, str) for p in fp) and fp != ["{{ default }}"]:
        parties = []
        for p in fp[:20]:
            parties.extend(defaut if p == "{{ default }}" else [p[:200]])
    return hashlib.sha256("\x00".join(parties).encode()).hexdigest()


def titre_et_lieu(ev: dict, r: dict) -> tuple[str, str | None, str | None]:
    if r["exceptions"]:
        x = r["exceptions"][-1]
        titre = f"{x['type'] or 'Erreur'}: {x['valeur']}" if x["valeur"] else (x["type"] or "Erreur")
        app = [c for c in x["cadres"] if c["app"]] or x["cadres"]
        lieu = f"{app[-1]['module'] or app[-1]['fichier'] or '?'} in {app[-1]['fonction'] or '?'}" if app else None
        return titre[:300], (masquer(_chaine(ev.get("culprit"), 300), 300) or r["transaction"] or lieu), x["type"]
    return (r["message"] or "Message sans texte")[:300], r["transaction"], None


# ── Débit ───────────────────────────────────────────────────────────────────
_debit: dict[int, tuple[int, int]] = {}


def compter(reception: int, n: int) -> None:
    minute = int(time.time() // 60)
    m, c = _debit.get(reception, (minute, 0))
    if m != minute:
        m, c = minute, 0
    if c + n > reglages().erreur_debit_min:
        raise Refus(429, "trop d'événements pour ce projet : réessayez dans une minute", retry_after=60)
    _debit[reception] = (m, c + n)


# ── Enregistrement ──────────────────────────────────────────────────────────
async def reception(s: AsyncSession, numero: int, cle: str | None) -> ReceptionErreurs:
    rec = await s.get(ReceptionErreurs, numero)
    if rec is None:
        raise Refus(404, "projet inconnu")
    if not cle or not egal(cle, rec.cle):
        raise Refus(403, "clé du DSN invalide")
    e = await s.get(Espace, rec.espace_id)
    if e is None or e.resilie_le is not None:  # lot D : espace résilié, plus rien n'est reçu
        raise Refus(404, "projet inconnu")
    return rec


async def recevoir(numero: int, cle: str | None, evenements: list[dict]) -> list[str]:
    """Enregistre des événements ; renvoie leurs identifiants."""
    t = maintenant()
    effets: surveillance.Effets = []
    ids: list[str] = []
    async with fabrique()() as s:
        rec = await reception(s, numero, cle)
        compter(rec.id, len(evenements))
        for ev in evenements:
            r = reduire(ev)
            fp = empreinte(ev, r)
            titre, lieu, type_exc = titre_et_lieu(ev, r)
            eid = ev.get("event_id") if isinstance(ev.get("event_id"), str) and re.fullmatch(r"[0-9a-fA-F-]{32,36}", ev["event_id"]) else secrets.token_hex(16)
            eid = eid.replace("-", "")[:32]
            ids.append(eid)
            # L'heure de l'occurrence vient du SDK, bornée (une horloge fausse ne remonte pas le temps).
            ts = ev.get("timestamp")
            at = int(ts) if isinstance(ts, (int, float)) and abs(ts - t) < 86400 else t
            stmt = insert(GroupeErreur).values(
                id=identifiant("err"),
                espace_id=rec.espace_id,
                projet=rec.projet,
                empreinte=fp,
                titre=titre,
                lieu=lieu,
                type_exc=type_exc,
                niveau=r["niveau"],
                plateforme=r["plateforme"],
                etat="non_resolue",
                compte=0,
                premiere=at,
                derniere=at,
                environnements=[],
            )
            await s.execute(stmt.on_conflict_do_nothing(index_elements=[GroupeErreur.espace_id, GroupeErreur.projet, GroupeErreur.empreinte]))
            g = (
                await s.execute(
                    select(GroupeErreur).where(GroupeErreur.espace_id == rec.espace_id, GroupeErreur.projet == rec.projet, GroupeErreur.empreinte == fp).with_for_update()
                )
            ).scalar_one()
            nouvelle, revenue = g.compte == 0, g.etat == "resolue"
            g.compte += 1
            g.derniere = max(g.derniere, at)
            g.titre, g.lieu, g.niveau = titre, lieu or g.lieu, r["niveau"]
            if r["version"]:
                g.version = r["version"]
            if r["environnement"] and r["environnement"] not in (g.environnements or []):
                g.environnements = [*(g.environnements or []), r["environnement"]][-10:]
            if revenue:
                g.etat, g.resolue_le = "non_resolue", None
            s.add(EvenementErreur(groupe_id=g.id, event_id=eid, at=at, env=r["environnement"], version=r["version"], niveau=r["niveau"], contenu=r))
            heure = at // 3600 * 3600
            h = insert(CompteErreur).values(groupe_id=g.id, debut=heure, n=1)
            n = (
                await s.execute(
                    h.on_conflict_do_update(index_elements=[CompteErreur.groupe_id, CompteErreur.debut], set_={"n": CompteErreur.n + 1}).returning(CompteErreur.n)
                )
            ).scalar_one()
            await s.flush()
            anciens = (
                (await s.execute(select(EvenementErreur.id).where(EvenementErreur.groupe_id == g.id).order_by(EvenementErreur.id.desc()).offset(OCCURRENCES_GARDEES)))
                .scalars()
                .all()
            )
            if anciens:
                await s.execute(delete(EvenementErreur).where(EvenementErreur.id.in_(anciens)))
            # Règle « erreur »
            if nouvelle:
                await journal.inscrire(s, rec.espace_id, "erreur.nouvelle", {"erreur": g.id, "projet": rec.projet, "titre": g.titre, "niveau": g.niveau})
            elif revenue:
                await journal.inscrire(s, rec.espace_id, "erreur.revenue", {"erreur": g.id, "projet": rec.projet, "titre": g.titre})
            if g.etat == "ignoree" or r["niveau"] not in NIVEAUX_ALERTE:
                continue
            sujet = f"erreur:{g.id}"
            if nouvelle or revenue:
                quoi = "nouvelle erreur" if nouvelle else "erreur revenue"
                await surveillance.ouvrir(
                    s, effets, rec.espace_id, sujet, "erreur", rec.projet, f"{rec.projet} · {quoi} : {g.titre}", g.lieu or "", "alerte", {"erreur": g.id}
                )
            if n == reglages().erreur_recrudescence:
                await surveillance.ouvrir(
                    s,
                    effets,
                    rec.espace_id,
                    sujet,
                    "erreur",
                    rec.projet,
                    f"{rec.projet} · erreur en recrudescence : {g.titre}",
                    f"{n} occurrences dans l'heure",
                    "panne",
                    {"erreur": g.id},
                )
        await s.commit()
    webhooks.notifier(effets)
    return ids


async def purger() -> None:
    """Comptes horaires (courbe, 8 jours). Les occurrences et les erreurs oubliées suivent la rétention de la
    formule de chaque espace (retention.py, lot D) : au moins 30 et 90 jours, comme avant, 365 en Entreprise."""
    t = maintenant()
    async with fabrique()() as s:
        await s.execute(delete(CompteErreur).where(CompteErreur.debut < t - 8 * 86400))
        await s.commit()


def vue_groupe(g: GroupeErreur) -> dict:
    return {
        "id": g.id,
        "projet": g.projet,
        "titre": g.titre,
        "lieu": g.lieu,
        "type": g.type_exc,
        "niveau": g.niveau,
        "plateforme": g.plateforme,
        "etat": g.etat,
        "compte": g.compte,
        "premiere": g.premiere,
        "derniere": g.derniere,
        "environnements": g.environnements or [],
        "version": g.version,
        "resolue_le": g.resolue_le,
    }
