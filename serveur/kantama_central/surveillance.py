"""Lot 5 : surveillance. Mesures des sondes et relevés de certificats envoyés par l'agent, règles
d'alerte évaluées par le central, cycle de vie des alertes (docs/protocole-central-agent.md §9).

Règles :
  sonde       — N échecs consécutifs (KANTAMA_SONDE_ECHECS, 3) → panne ; première mesure saine → résolue
  agent       — agent approuvé sans battement depuis KANTAMA_MUET_S (45 s) → panne ; battement → résolue
  certificat  — échéance ≤ 14 j → alerte, ≤ 3 j ou expiré → panne ; certificat refusé ou illisible
                alors que `deploy.tls` est déclaré → alerte ; renouvelé → résolue
  execution   — résultat signé « failed » d'un ordre → alerte, par (projet, environnement, action) ;
                exécution réussie de la même action au même endroit → résolue
  sauvegarde  — sauvegarde en échec ou en retard → alerte ; restauration d'essai en échec → panne (sauvegardes.py)
  tache       — tâche planifiée en retard → alerte ; échec signalé → panne (taches.py)
  erreur      — nouvelle erreur, erreur revenue → alerte ; recrudescence → panne (erreurs.py)

États : ouverte → prise (en main) | sommeil (jusqu'à une échéance ou une aggravation) → résolue.
Entretien planifié (§68, entretiens.py) : pendant la plage, une alerte qui s'ouvre pour le projet naît en sommeil
sans notification (journal seulement), jusqu'à la fin + 5 min ; sauf les règles jamais mises en sourdine (SANS_SOURDINE).
Chaque changement est inscrit au journal chaîné (`alerte.*`) et part au webhook de l'espace.
Une alerte n'ordonne jamais rien : agir reste un ordre signé.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal, observation, webhooks
from .config import reglages
from .crypto import identifiant, maintenant
from .db import fabrique
from .modeles import Agent, AgregatSonde, Alerte, Certificat, Entretien, Sonde

log = logging.getLogger("kantama.surveillance")
RANG = {"alerte": 1, "panne": 2}
ACTIVES = ("ouverte", "prise", "sommeil")
FENETRE = 60  # mesures gardées telles quelles par sonde
HEURE, JOUR = 3600, 86400
GARDE_HEURES, GARDE_JOURS = 8 * JOUR, 91 * JOUR
Effets = list[tuple[str, str, dict]]
# §68 : jamais mises en sourdine par un entretien (sécurité, coûts) ; la dérive seulement quand elle n'est pas grave.
SANS_SOURDINE = ("signalement", "urgence", "faille", "securite", "budget", "anomalie_cout")
GRACE_ENTRETIEN_S = 300


def vue_alerte(a: Alerte) -> dict:
    return {
        "id": a.id,
        "projet": a.projet,
        "regle": a.regle,
        "titre": a.titre,
        "detail": a.detail,
        "gravite": a.gravite,
        "etat": a.etat,
        "ouverte_le": a.ouverte_le,
        "maj_le": a.maj_le,
        "resolue_le": a.resolue_le,
        "cause": a.cause,
        "prise_par": a.prise_par_nom,
        "sommeil_jusqua": a.sommeil_jusqua,
        "donnees": a.donnees or {},
    }


async def _evenement(s: AsyncSession, effets: Effets, a: Alerte, nom: str, *, silencieux: bool = False, **extra) -> None:
    donnees = {"alerte": a.id, "projet": a.projet, "regle": a.regle, "titre": a.titre, "gravite": a.gravite, **extra}
    if silencieux:  # pendant un entretien : au journal, sans webhook, téléphone, SMS ni canal
        donnees["entretien"] = (a.donnees or {}).get("entretien")
    await journal.inscrire(s, a.espace_id, f"alerte.{nom}", donnees)
    if not silencieux:
        effets.append((a.espace_id, f"alerte.{nom}", vue_alerte(a)))


def _sourdine_possible(regle: str, gravite: str) -> bool:
    return regle not in SANS_SOURDINE and not (regle == "derive" and gravite == "panne")


async def entretien_en_cours(s: AsyncSession, espace_id: str, projet: str | None, t: int) -> Entretien | None:
    if not projet:
        return None
    q = select(Entretien).where(Entretien.espace_id == espace_id, Entretien.projet == projet, Entretien.debut <= t, Entretien.fin > t, Entretien.termine_le.is_(None))
    return (await s.execute(q.order_by(Entretien.fin.desc()).limit(1))).scalar_one_or_none()


def _endormie_par_entretien(a: Alerte, t: int) -> bool:
    return a.etat == "sommeil" and bool((a.donnees or {}).get("entretien")) and (a.sommeil_jusqua or 0) > t


async def active(s: AsyncSession, espace_id: str, cle: str) -> Alerte | None:
    return (await s.execute(select(Alerte).where(Alerte.espace_id == espace_id, Alerte.cle == cle, Alerte.etat.in_(ACTIVES)).with_for_update())).scalar_one_or_none()


async def ouvrir(
    s: AsyncSession, effets: Effets, espace_id: str, cle: str, regle: str, projet: str | None, titre: str, detail: str, gravite: str, donnees: dict | None = None
) -> Alerte:
    """Ouvre l'alerte du sujet `cle`, ou met à jour celle qui est déjà active (une aggravation réveille
    une alerte en sommeil)."""
    t = maintenant()
    a = await active(s, espace_id, cle)
    if a is None:
        a = Alerte(
            id=identifiant("alr"),
            espace_id=espace_id,
            projet=projet,
            regle=regle,
            cle=cle,
            titre=titre[:200],
            detail=detail[:500],
            gravite=gravite,
            etat="ouverte",
            ouverte_le=t,
            maj_le=t,
            donnees=donnees or {},
        )
        e = await entretien_en_cours(s, espace_id, projet, t) if _sourdine_possible(regle, gravite) else None
        if e is not None:
            a.etat, a.sommeil_jusqua = "sommeil", e.fin + GRACE_ENTRETIEN_S
            a.donnees = {**a.donnees, "entretien": e.id}
        s.add(a)
        await s.flush()
        await _evenement(s, effets, a, "ouverte", silencieux=e is not None)
        return a
    a.titre, a.detail = titre[:200], detail[:500]
    if donnees:
        a.donnees = {**(a.donnees or {}), **donnees}
    if RANG.get(gravite, 0) > RANG.get(a.gravite, 0):
        a.gravite, a.maj_le = gravite, t
        if _endormie_par_entretien(a, t) and _sourdine_possible(a.regle, gravite):
            await _evenement(s, effets, a, "aggravee", silencieux=True)
        elif a.etat == "sommeil":
            a.etat, a.sommeil_jusqua = "ouverte", None
            await _evenement(s, effets, a, "reveillee", raison="aggravation")
        else:
            await _evenement(s, effets, a, "aggravee")
    return a


async def resoudre(s: AsyncSession, effets: Effets, espace_id: str, cle: str, cause: str) -> Alerte | None:
    a = await active(s, espace_id, cle)
    if a is not None:
        t = maintenant()
        silencieux = _endormie_par_entretien(a, t)  # ouverte et refermée pendant l'entretien : personne n'est dérangé
        a.etat, a.resolue_le, a.maj_le, a.cause, a.sommeil_jusqua = "resolue", t, t, cause, None
        await _evenement(s, effets, a, "resolue", silencieux=silencieux, cause=cause)
    return a


def _projet_de(a: Agent) -> str:
    m = (a.inventaire or {}).get("manifest") or {}
    return str(m.get("project", ""))[:64] if isinstance(m, dict) else ""


def _nom_sonde(service: str, env: str) -> str:
    return f"{service} · {env}" if env else service


# ── Mesures des sondes ──────────────────────────────────────────────────────
def _historique(m: dict, t: int, intervalle: int) -> bool:
    """Lot H (§46) : relevé fait pendant une coupure et remonté par la file d'envoi de l'agent (numéroté, daté de
    plus de 3 intervalles) : il complète l'historique (points, agrégats, mesures récentes) sans toucher à l'état
    courant de la sonde ni aux règles d'alerte (une panne déjà finie n'ouvre pas d'alerte, ne part pas par SMS)."""
    if not isinstance(m.get("queue"), dict):
        return False
    dates = [r.get("at") for r in (m.get("results") or []) if isinstance(r, dict) and isinstance(r.get("at"), int)]
    return bool(dates) and max(dates) < t - max(120, 3 * intervalle)


async def mesures(agent_id: str, m: dict) -> None:
    """Message « probes » de l'agent : met à jour chaque sonde, l'historique compact, puis les règles."""
    resultats = [r for r in (m.get("results") or []) if isinstance(r, dict) and isinstance(r.get("key"), str)][:100]
    intervalle = m.get("interval") if isinstance(m.get("interval"), int) and 1 <= m["interval"] <= 3600 else 30
    effets: Effets = []
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet, t = _projet_de(a), maintenant()
        existantes = {x.cle: x for x in (await s.execute(select(Sonde).where(Sonde.agent_id == a.id))).scalars().all()}
        if _historique(m, t, intervalle):
            await _mesures_passees(s, a, projet, existantes, resultats, t)
            await s.commit()
            return
        vues: set[str] = set()
        for r in resultats:
            cle = r["key"][:160]
            if cle in vues:
                continue
            vues.add(cle)
            ok = r.get("ok") is True
            at = r.get("at") if isinstance(r.get("at"), int) and abs(r["at"] - t) < 3600 else t
            latence = r.get("latency_ms") if isinstance(r.get("latency_ms"), int) and 0 <= r["latency_ms"] < 10**7 else None
            x = existantes.get(cle)
            if x is None:
                x = Sonde(id=identifiant("snd"), espace_id=a.espace_id, agent_id=a.id, cle=cle, echecs=0, depuis=at, recentes=[])
                s.add(x)
                existantes[cle] = x
            elif x.ok is not ok:
                x.depuis = at
            x.projet, x.service, x.env = projet, str(r.get("service", ""))[:64], str(r.get("env", ""))[:32]
            x.kind, x.cible, x.active, x.intervalle = str(r.get("kind", ""))[:16], str(r.get("target", ""))[:500], True, intervalle
            x.ok, x.code, x.latence_ms = ok, r.get("code") if isinstance(r.get("code"), int) else None, latence
            x.erreur = None if ok else (str(r.get("error") or "échec")[:200])
            x.echecs = 0 if ok else (x.echecs or 0) + 1
            x.derniere = at
            x.recentes = [*(x.recentes or []), [at, 1 if ok else 0, latence]][-FENETRE:]
            if projet:  # écrans fidèles : points bruts (8 jours) pour « Observer un service »
                s.add_all(observation.points_sonde(a, projet, cle, x.service, x.env, at, ok, latence))
            await s.flush()
            for pas in (HEURE, JOUR):
                debut = at // pas * pas
                stmt = insert(AgregatSonde).values(
                    sonde_id=x.id, pas=pas, debut=debut, mesures=1, echecs=0 if ok else 1, latence_somme=latence or 0, latence_max=latence or 0
                )
                await s.execute(
                    stmt.on_conflict_do_update(
                        index_elements=[AgregatSonde.sonde_id, AgregatSonde.pas, AgregatSonde.debut],
                        set_={
                            "mesures": AgregatSonde.mesures + 1,
                            "echecs": AgregatSonde.echecs + stmt.excluded.echecs,
                            "latence_somme": AgregatSonde.latence_somme + stmt.excluded.latence_somme,
                            "latence_max": func.greatest(AgregatSonde.latence_max, stmt.excluded.latence_max),
                        },
                    )
                )
            # Règle « sonde »
            sujet = f"sonde:{x.id}"
            nom = f"{projet} · {_nom_sonde(x.service, x.env)}" if projet else _nom_sonde(x.service, x.env)
            if not ok and x.echecs >= reglages().sonde_echecs:
                await ouvrir(
                    s,
                    effets,
                    a.espace_id,
                    sujet,
                    "sonde",
                    projet or None,
                    f"{nom} ne répond plus",
                    f"{x.echecs} échecs de suite · {x.erreur}",
                    "panne",
                    {"sonde": x.id, "service": x.service, "env": x.env},
                )
            elif ok:
                await resoudre(s, effets, a.espace_id, sujet, "retour")
        # Sondes qui ne sont plus annoncées (manifeste modifié, version retirée) : inactives, alerte close.
        for cle, x in existantes.items():
            if cle not in vues and x.active:
                x.active = False
                await resoudre(s, effets, a.espace_id, f"sonde:{x.id}", "retiree")
        await s.commit()
    webhooks.notifier(effets)


async def _agreger(s: AsyncSession, sonde_id: str, at: int, ok: bool, latence: int | None) -> None:
    for pas in (HEURE, JOUR):
        debut = at // pas * pas
        stmt = insert(AgregatSonde).values(
            sonde_id=sonde_id, pas=pas, debut=debut, mesures=1, echecs=0 if ok else 1, latence_somme=latence or 0, latence_max=latence or 0
        )
        await s.execute(
            stmt.on_conflict_do_update(
                index_elements=[AgregatSonde.sonde_id, AgregatSonde.pas, AgregatSonde.debut],
                set_={
                    "mesures": AgregatSonde.mesures + 1,
                    "echecs": AgregatSonde.echecs + stmt.excluded.echecs,
                    "latence_somme": AgregatSonde.latence_somme + stmt.excluded.latence_somme,
                    "latence_max": func.greatest(AgregatSonde.latence_max, stmt.excluded.latence_max),
                },
            )
        )


async def _mesures_passees(s: AsyncSession, a: Agent, projet: str, existantes: dict, resultats: list[dict], t: int) -> None:
    """Relevés d'une coupure (lot H) : historique seulement, à leur vraie date (8 jours au plus, rien dans le futur)."""
    vues: set[str] = set()
    for r in resultats:
        cle = r["key"][:160]
        x = existantes.get(cle)
        at = r.get("at")
        if x is None or cle in vues or not isinstance(at, int) or not t - GARDE_HEURES < at <= t:
            continue  # une sonde jamais vue en direct n'est pas créée par un relevé passé
        vues.add(cle)
        ok = r.get("ok") is True
        latence = r.get("latency_ms") if isinstance(r.get("latency_ms"), int) and 0 <= r["latency_ms"] < 10**7 else None
        x.recentes = sorted([*(x.recentes or []), [at, 1 if ok else 0, latence]], key=lambda p: p[0])[-FENETRE:]
        if projet:
            s.add_all(observation.points_sonde(a, projet, cle, x.service, x.env, at, ok, latence))
        await _agreger(s, x.id, at, ok, latence)


# ── Certificats ─────────────────────────────────────────────────────────────
def jugement_certificat(c: Certificat, t: int) -> tuple[str, str, str] | None:
    """(gravité, titre, détail) de l'alerte que mérite ce certificat, ou None."""
    jour = 86400
    if c.expire_le is not None:
        reste = c.expire_le - t
        jours = reste // jour
        quand = "a expiré" if reste <= 0 else f"expire dans {jours} jour{'s' if jours > 1 else ''}" if jours >= 1 else "expire dans moins d'un jour"
        detail = f"émis par {c.emetteur or 'un émetteur inconnu'}"
        if reste <= reglages().cert_panne_j * jour:
            return "panne", f"Certificat de {c.hote} : {quand}", detail
        if reste <= reglages().cert_alerte_j * jour:
            return "alerte", f"Certificat de {c.hote} : {quand}", detail
    if c.tls and not c.valide:
        if c.expire_le is None:
            return "alerte", f"Certificat de {c.hote} illisible", c.erreur or "aucun certificat servi"
        return "alerte", f"Certificat de {c.hote} refusé", c.erreur or "chaîne de confiance invalide"
    return None


async def certificats(agent_id: str, m: dict) -> None:
    """Message « certificates » : un relevé par domaine déclaré (deploy.hosts)."""
    releves = [r for r in (m.get("certificates") or []) if isinstance(r, dict) and isinstance(r.get("host"), str)][:100]
    effets: Effets = []
    async with fabrique()() as s:
        a = await s.get(Agent, agent_id)
        if a is None or a.statut != "approved":
            return
        projet, t = _projet_de(a), maintenant()
        existants = {c.hote: c for c in (await s.execute(select(Certificat).where(Certificat.agent_id == a.id))).scalars().all()}
        vus: set[str] = set()
        for r in releves:
            hote = r["host"][:253].lower()
            vus.add(hote)
            c = existants.get(hote)
            if c is None:
                c = Certificat(id=identifiant("crt"), espace_id=a.espace_id, agent_id=a.id, hote=hote)
                s.add(c)
                existants[hote] = c
            c.projet, c.service, c.env, c.tls = projet, str(r.get("service", ""))[:64], str(r.get("env", ""))[:32], r.get("tls") is True
            c.expire_le = r.get("not_after") if isinstance(r.get("not_after"), int) and r["not_after"] > 0 else None
            c.emis_le = r.get("not_before") if isinstance(r.get("not_before"), int) and r["not_before"] > 0 else None
            c.emetteur = str(r["issuer"])[:200] if r.get("issuer") else None
            c.noms = [str(n)[:253] for n in (r.get("names") or [])][:20] if isinstance(r.get("names"), list) else []
            c.valide, c.erreur, c.releve_le = r.get("valid") is True, (str(r.get("error"))[:200] if r.get("error") else None), t
            await s.flush()
            sujet = f"certificat:{a.id}:{hote}"
            j = jugement_certificat(c, t)
            if j:
                await ouvrir(s, effets, a.espace_id, sujet, "certificat", projet or None, j[1], j[2], j[0], {"hote": hote, "expire_le": c.expire_le})
            else:
                await resoudre(s, effets, a.espace_id, sujet, "renouvele")
        for hote, c in existants.items():
            if hote not in vus:
                await resoudre(s, effets, a.espace_id, f"certificat:{a.id}:{hote}", "retiree")
                await s.delete(c)
        await s.commit()
    webhooks.notifier(effets)


# ── Exécutions ──────────────────────────────────────────────────────────────
async def execution(s: AsyncSession, effets: Effets, espace_id: str, projet: str, env: str, action: str, statut: str, raison: str | None, ordre_id: str) -> None:
    """Appelé avec le résultat signé d'un ordre (même transaction que son inscription au journal)."""
    sujet = f"execution:{projet}:{env}:{action}"
    if statut == "failed":
        await ouvrir(
            s,
            effets,
            espace_id,
            sujet,
            "execution",
            projet or None,
            f"{projet} · {action} en échec en {env}",
            raison or "échec signé par l'agent",
            "alerte",
            {"ordre": ordre_id},
        )
    else:
        await resoudre(s, effets, espace_id, sujet, "reussite")


# ── Règles évaluées par le central ──────────────────────────────────────────
async def agents_muets() -> None:
    """Agent approuvé sans nouvelle depuis muet_s : alerte ; revenu (ou plus approuvé) : résolue."""
    t = maintenant()
    effets: Effets = []
    async with fabrique()() as s:
        lignes = (await s.execute(select(Agent).where(Agent.dernier_signe.is_not(None)))).scalars().all()
        for a in lignes:
            sujet = f"agent:{a.id}"
            muet = a.statut == "approved" and t - (a.dernier_signe or t) > reglages().muet_s
            if muet:
                projet = _projet_de(a) or None
                await ouvrir(
                    s,
                    effets,
                    a.espace_id,
                    sujet,
                    "agent",
                    projet,
                    f"Agent {a.hote} muet",
                    "Aucun battement : aucun ordre ne peut être exécuté ni aucune sonde mesurée tant qu'il ne revient pas.",
                    "panne",
                    {"agent": a.id},
                )
            else:
                await resoudre(s, effets, a.espace_id, sujet, "retour" if a.statut == "approved" else "agent_retire")
        await s.commit()
    webhooks.notifier(effets)


async def reveils() -> None:
    """Fin de sommeil : l'alerte toujours active redevient « ouverte » (et repart au webhook)."""
    t = maintenant()
    effets: Effets = []
    async with fabrique()() as s:
        lignes = (await s.execute(select(Alerte).where(Alerte.etat == "sommeil", Alerte.sommeil_jusqua <= t).with_for_update())).scalars().all()
        for a in lignes:
            a.etat, a.sommeil_jusqua, a.maj_le = "ouverte", None, t
            await _evenement(s, effets, a, "reveillee", raison="fin_entretien" if (a.donnees or {}).get("entretien") else "echeance")
        await s.commit()
    webhooks.notifier(effets)


async def purger() -> None:
    t = maintenant()
    async with fabrique()() as s:
        await s.execute(delete(AgregatSonde).where(AgregatSonde.pas == HEURE, AgregatSonde.debut < t - GARDE_HEURES))
        await s.execute(delete(AgregatSonde).where(AgregatSonde.pas == JOUR, AgregatSonde.debut < t - GARDE_JOURS))
        # Une sonde inactive depuis 91 jours n'a plus rien à montrer.
        await s.execute(delete(Sonde).where(Sonde.active.is_(False), Sonde.derniere < t - GARDE_JOURS))
        await s.commit()


async def boucle() -> None:
    """Tâche de fond du central : règles « agent muet », réveils, échéances des formules, purge de l'historique."""
    n = 0
    while True:
        try:
            await agents_muets()
            await reveils()
            # Lot 5 : tâches planifiées sans signal, sauvegardes en retard.
            from . import erreurs, sauvegardes, taches

            await taches.verifier()
            await sauvegardes.retards()
            # Facturation (§41) : échéances, prélèvements, impayés et grâce ; puis, dedans, les formules (§36) :
            # fins d'essai Équipe et retours à Solo programmés ; enfin les paiements en attente, revérifiés.
            from . import facturation

            if formules.payante():
                await facturation.echeances()
            # Lot D (§42) : minimum garanti des essais de restauration ; suppression définitive des espaces
            # résiliés depuis 30 jours ; rétention de l'Activité selon la formule (avec la purge habituelle).
            from . import cycle, retention

            await sauvegardes.essais_garantis()
            await cycle.suppressions()
            # Lot H (§46) : alertes « départ à signer » résolues quand plus aucun agent n'annonce le membre parti.
            from . import scim

            await scim.departs()
            # Lot I (§47) : fin d'un gel annoncé par un agent.
            from . import politiques

            await politiques.echeances()
            # Lot L (§50) : ordres d'urgence retenus jusqu'à la fin de leur carence ; campagnes de revue des accès.
            from . import revue_acces, urgence

            await urgence.echeances()
            await revue_acces.echeances()
            # Lot M (§51) : budgets de coûts (changement de mois) et anomalies de la veille, toutes les `budgets_s`.
            from . import budgets

            await budgets.passe()
            if n % 40 == 0:
                await purger()
                await erreurs.purger()
                await retention.purger()
                await budgets.purger()
        except asyncio.CancelledError:
            raise
        except Exception:  # une erreur passagère (base) ne doit pas arrêter la surveillance
            log.exception("surveillance : passe en échec")
        n += 1
        await asyncio.sleep(reglages().surveillance_s)


async def arreter(tache: asyncio.Task) -> None:
    tache.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await tache
    await webhooks.attendre_tout()
    from . import alertes_sms

    await alertes_sms.attendre_tout()
