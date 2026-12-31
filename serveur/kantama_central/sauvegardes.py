"""Lot 5 : sauvegardes faites par l'agent (docs/protocole-central-agent.md §11).

Le central ne voit QUE des métadonnées : nom, identifiant, taille et empreinte du fichier chiffré, durée,
nombre de tables, résultat des restaurations d'essai. Le contenu reste chiffré sur le serveur de l'agent,
pour une clé qui ne le quitte pas.

Sources :
  - inventaire de l'agent (`backups`) : déclaration, copies gardées sur le serveur, prochaines échéances ;
  - résultat signé d'un ordre core.backup.run / core.backup.test (kantama/resultat/v1) ;
  - avis signé d'une opération planifiée (kantama/avis/v1, kind backup.run / backup.test).

Règle d'alerte « sauvegarde » :
  - sauvegarde en échec → alerte (ambre), résolue par la sauvegarde réussie suivante ;
  - sauvegarde en retard (échéance annoncée par l'agent dépassée de min(every, 1 h) sans réussite) → alerte ;
  - restauration d'essai en échec → panne (rouge) : une sauvegarde qu'on ne sait pas restaurer n'en est
    pas une ; résolue par l'essai réussi suivant.

Minimum garanti par la formule (lot D, §42, D143-D144) : Équipe, au moins un essai de restauration RÉUSSI
par semaine pour chaque sauvegarde déclarée ; Entreprise, chaque jour. Solo garde ce que déclare
`test_every` (l'agent planifie lui-même ses essais, dans toutes les formules ; rien n'est retiré à Solo).
Un essai demandé est un ordre `core.backup.test` qui EXIGE une passkey : le central ne peut pas le lancer
seul. Quand le minimum n'est pas tenu (pas de `test_every`, trop espacé, ou essais en échec), il ouvre
l'alerte « essai de restauration en retard » qui PROPOSE l'essai (bouton « Préparer l'essai » : un ordre
préparé, à relire et signer) ; elle se résout au premier essai réussi.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import formules, journal, surveillance, webhooks
from .crypto import identifiant, maintenant
from .db import fabrique
from .modeles import Agent, Espace, Sauvegarde

ACTIONS = ("core.backup.run", "core.backup.test")


def _entier(v) -> int | None:
    return v if isinstance(v, int) and not isinstance(v, bool) and 0 <= v < 2**62 else None


def _texte(v, n: int) -> str | None:
    return str(v)[:n] if isinstance(v, str) and v else None


def envoi_propre(o) -> dict | None:
    """Copie hors site (dernier envoi) : métadonnées bornées, jamais de secret (l'agent n'en met aucun)."""
    if not isinstance(o, dict):
        return None
    e = {
        **{k: _texte(o.get(k), 300) for k in ("target", "key", "sha256", "status", "error", "backup_id")},
        **{k: _entier(o.get(k)) for k in ("at", "size", "duration_ms")},
    }
    e["status"] = "succeeded" if e.get("status") == "succeeded" else "failed"
    return {k: v for k, v in e.items() if v is not None}


def bilan_propre(b) -> dict:
    """Le bilan signé, réduit aux champs attendus (métadonnées) et bornés."""
    if not isinstance(b, dict):
        return {}
    sortie: dict = {k: _texte(b.get(k), 64) for k in ("name", "kind", "trigger")}
    c = b.get("copy")
    if isinstance(c, dict):
        sortie["copy"] = {
            **{k: _texte(c.get(k), 200) for k in ("id", "sha256", "trigger", "order_id", "pg_version", "image")},
            **{k: _entier(c.get(k)) for k in ("at", "size", "duration_ms", "tables", "files", "bytes")},
        }
    if (o := envoi_propre(b.get("offsite"))) is not None:
        sortie["offsite"] = o
    e = b.get("test")
    if isinstance(e, dict):
        sortie["test"] = {
            **{k: _texte(e.get(k), 300) for k in ("status", "reason", "backup_id", "backup_sha256", "image", "check", "check_value", "trigger", "order_id")},
            **{k: _entier(e.get(k)) for k in ("at", "tables", "expected_tables", "rows", "files", "bytes", "duration_ms")},
        }
    if _entier(b.get("kept")) is not None:
        sortie["kept"] = b["kept"]
    if isinstance(b.get("removed"), list):
        sortie["removed"] = [str(x)[:32] for x in b["removed"]][:100]
    return {k: v for k, v in sortie.items() if v is not None}


async def enregistrer(
    s: AsyncSession,
    effets: surveillance.Effets,
    a: Agent,
    projet: str,
    env: str,
    sorte: str,
    bilan: dict,
    statut: str,
    raison: str | None,
    declenchement: str,
    ordre_id: str | None,
    preuve_sha256: str,
    preuve: dict | None = None,
) -> Sauvegarde | None:
    """Garde la ligne d'historique et applique la règle « sauvegarde » (même transaction)."""
    nom = str(bilan.get("name") or "")[:32]
    if not nom:
        return None
    c = bilan.get("copy") or {}
    e = bilan.get("test") or {}
    t = maintenant()
    ligne = Sauvegarde(
        id=identifiant("svg"),
        espace_id=a.espace_id,
        agent_id=a.id,
        projet=projet[:64],
        nom=nom,
        env=env[:32],
        sorte=sorte,
        statut="succeeded" if statut == "succeeded" else "failed",
        raison=(raison or "")[:500] or None,
        declenchement="order" if declenchement == "order" else "schedule",
        ordre_id=ordre_id,
        copie=(c.get("id") if sorte == "sauvegarde" else e.get("backup_id")),
        taille=c.get("size") if sorte == "sauvegarde" else None,
        sha256=(c.get("sha256") if sorte == "sauvegarde" else e.get("backup_sha256")),
        duree_ms=(c.get("duration_ms") if sorte == "sauvegarde" else e.get("duration_ms")),
        at=(c.get("at") if sorte == "sauvegarde" else e.get("at")) or t,
        details=bilan,
        preuve_sha256=preuve_sha256,
        preuve=preuve,
    )
    s.add(ligne)
    await s.flush()
    titre_nom = f"{projet} · {nom}" if projet else nom
    if sorte == "sauvegarde":
        sujet = f"sauvegarde:{a.id}:{nom}"
        if ligne.statut == "failed":
            await surveillance.ouvrir(
                s,
                effets,
                a.espace_id,
                sujet,
                "sauvegarde",
                projet or None,
                f"{titre_nom} : sauvegarde en échec",
                raison or "échec signé par l'agent",
                "alerte",
                {"nom": nom},
            )
        else:
            await surveillance.resoudre(s, effets, a.espace_id, sujet, "reussite")
    else:
        sujet = f"essai:{a.id}:{nom}"
        if ligne.statut == "failed":
            await surveillance.ouvrir(
                s,
                effets,
                a.espace_id,
                sujet,
                "sauvegarde",
                projet or None,
                f"{titre_nom} : restauration d'essai en échec",
                raison or "échec signé par l'agent",
                "panne",
                {"nom": nom, "essai": True},
            )
        else:
            await surveillance.resoudre(s, effets, a.espace_id, sujet, "reussite")
            await surveillance.resoudre(s, effets, a.espace_id, f"essai_du:{a.id}:{nom}", "reussite")
    return ligne


TYPES_AVIS = {
    ("backup.run", "succeeded"): "sauvegarde.faite",
    ("backup.run", "failed"): "sauvegarde.echouee",
    ("backup.test", "succeeded"): "sauvegarde.essai_reussi",
    ("backup.test", "failed"): "sauvegarde.essai_echoue",
}


async def avis(s: AsyncSession, effets: surveillance.Effets, a: Agent, r_: dict, preuve_sha256: str, preuve: dict | None = None) -> str | None:
    """Avis signé d'une opération planifiée. Renvoie le type inscrit au journal (None : avis incohérent)."""
    kind, statut = r_.get("kind"), "succeeded" if r_.get("status") == "succeeded" else "failed"
    type_ = TYPES_AVIS.get((kind, statut))
    bilan = bilan_propre(r_.get("backup"))
    projet = str(r_.get("project") or surveillance._projet_de(a))[:64]
    if type_ is None or not bilan.get("name"):
        return None
    raison = _texte(r_.get("reason"), 500)
    ligne = await enregistrer(
        s, effets, a, projet, str(r_.get("env") or ""), "sauvegarde" if kind == "backup.run" else "essai", bilan, statut, raison, "schedule", None, preuve_sha256, preuve
    )
    donnees = {"agent": a.id, "projet": projet, "env": r_.get("env"), "sauvegarde": bilan["name"], "status": statut, "reason": raison, "avis_sha256": preuve_sha256}
    if ligne is not None:
        donnees.update({"copie": ligne.copie, "taille": ligne.taille, "sha256": ligne.sha256})
    await journal.inscrire(s, a.espace_id, type_, donnees)
    return type_


# ── Retards (évalués par le central) ────────────────────────────────────────
def _tolerance(every: int) -> int:
    return max(60, min(every or 3600, 3600))


async def retards() -> None:
    """Sauvegarde dont l'échéance annoncée par l'agent est dépassée sans réussite : alerte « en retard »."""
    t = maintenant()
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        agents = (await s.execute(select(Agent).where(Agent.statut == "approved"))).scalars().all()
        for a in agents:
            projet = surveillance._projet_de(a)
            for b in (a.inventaire or {}).get("backups") or []:
                if not isinstance(b, dict) or not isinstance(b.get("name"), str) or not isinstance(b.get("next_at"), int):
                    continue
                every = b.get("every") if isinstance(b.get("every"), int) else 86400
                echeance = b["next_at"]
                await _hors_site(s, effets, a, projet, b, t)
                if b.get("running") or t <= echeance + _tolerance(every):
                    continue
                faite = (
                    await s.execute(
                        select(Sauvegarde.id)
                        .where(
                            Sauvegarde.agent_id == a.id,
                            Sauvegarde.nom == b["name"],
                            Sauvegarde.sorte == "sauvegarde",
                            Sauvegarde.statut == "succeeded",
                            Sauvegarde.at >= echeance - 60,
                        )
                        .limit(1)
                    )
                ).scalar_one_or_none()
                if faite:
                    continue
                titre = f"{projet} · {b['name']}" if projet else b["name"]
                await surveillance.ouvrir(
                    s,
                    effets,
                    a.espace_id,
                    f"sauvegarde:{a.id}:{b['name']}",
                    "sauvegarde",
                    projet or None,
                    f"{titre} : sauvegarde en retard",
                    f"attendue à {echeance} (UTC) ; aucune sauvegarde réussie depuis",
                    "alerte",
                    {"nom": b["name"], "echeance": echeance},
                )
        await s.commit()
    webhooks.notifier(effets)


# ── Copies hors site ────────────────────────────────────────────────────────
DELAI_HORS_SITE = 2 * 3600  # l'agent retente toutes les heures : deux heures sans copie réussie, c'est une panne


async def _hors_site(s: AsyncSession, effets: surveillance.Effets, a: Agent, projet: str, b: dict, t: int) -> None:
    """La dernière copie locale d'une sauvegarde qui déclare `offsite` doit avoir sa copie hors site réussie."""
    hs = b.get("offsite")
    sujet = f"hors_site:{a.id}:{b['name']}"
    if not isinstance(hs, dict):
        await surveillance.resoudre(s, effets, a.espace_id, sujet, "retiree")
        return
    copies = [c for c in (b.get("copies") or []) if isinstance(c, dict)]
    if not copies:
        return
    c = copies[0]  # la plus récente
    o = c.get("offsite") if isinstance(c.get("offsite"), dict) else None
    if o and o.get("status") == "succeeded" and o.get("target") == hs.get("target"):
        await surveillance.resoudre(s, effets, a.espace_id, sujet, "reussite")
        return
    at = c.get("at") if isinstance(c.get("at"), int) else t
    if t - at < DELAI_HORS_SITE and hs.get("secret_set") is not False:
        return
    titre = f"{projet} · {b['name']}" if projet else b["name"]
    if hs.get("secret_set") is False:
        detail = f"clé secrète du stockage absente : saisissez la variable {hs.get('secret')} (page Variables, cible {hs.get('target')})"
    else:
        detail = str((o or {}).get("error") or "aucune copie hors site depuis la dernière sauvegarde")[:500]
    await surveillance.ouvrir(
        s,
        effets,
        a.espace_id,
        sujet,
        "sauvegarde",
        projet or None,
        f"{titre} : copie hors site en échec",
        detail,
        "alerte",
        {"nom": b["name"], "hors_site": hs.get("target")},
    )


# ── Minimum garanti des essais de restauration (lot D) ──────────────────────
INTERVALLES = {"hebdomadaire": 7 * 86400, "quotidienne": 86400}
TOLERANCE_ESSAI = 3600  # le planning de l'agent passe toutes les 30 s ; un essai dure quelques minutes


def minimum(e: Espace) -> int | None:
    """Intervalle maximal entre deux essais réussis exigé par la formule (None : Solo, selon kantama.yaml)."""
    return INTERVALLES.get(formules.droits(e).restaurations)


async def essais_garantis(t: int | None = None, slugs: list[str] | None = None) -> None:
    """Ouvre (ou résout) l'alerte « essai de restauration en retard » de chaque sauvegarde déclarée, selon le
    minimum de la formule. Ne lance rien : un essai est un ordre signé (core.backup.test, une passkey)."""
    t = maintenant() if t is None else t
    effets: surveillance.Effets = []
    async with fabrique()() as s:
        lignes = (
            await s.execute(
                select(Agent, Espace)
                .join(Espace, Espace.id == Agent.espace_id)
                .where(Agent.statut == "approved", Espace.resilie_le.is_(None), Espace.supprime_le.is_(None))
                .where(Espace.slug.in_(slugs) if slugs else True)
            )
        ).all()
        for a, e in lignes:
            pas = minimum(e)
            projet = surveillance._projet_de(a)
            for b in (a.inventaire or {}).get("backups") or []:
                if not isinstance(b, dict) or not isinstance(b.get("name"), str):
                    continue
                cle = f"essai_du:{a.id}:{b['name']}"
                copies = [c for c in b.get("copies") or [] if isinstance(c, dict) and isinstance(c.get("at"), int)]
                if pas is None or not copies:  # Solo, ou rien encore à essayer
                    await surveillance.resoudre(s, effets, a.espace_id, cle, "formule" if pas is None else "rien_a_essayer")
                    continue
                derniere = (
                    await s.execute(
                        select(Sauvegarde.at)
                        .where(Sauvegarde.agent_id == a.id, Sauvegarde.nom == b["name"], Sauvegarde.sorte == "essai", Sauvegarde.statut == "succeeded")
                        .order_by(Sauvegarde.at.desc())
                        .limit(1)
                    )
                ).scalar_one_or_none()
                lt = b.get("last_test") if isinstance(b.get("last_test"), dict) else {}
                if lt.get("status") == "succeeded" and isinstance(lt.get("at"), int):
                    derniere = max(derniere or 0, lt["at"])
                # Le minimum court depuis le dernier essai réussi ; à défaut, depuis la première copie ou le
                # passage à la formule (un espace qui vient de passer à Équipe a une semaine devant lui).
                depart = derniere or max(e.formule_depuis or 0, min(c["at"] for c in copies))
                if t <= depart + pas + TOLERANCE_ESSAI:
                    continue
                jours = pas // 86400
                rythme = "chaque jour" if jours == 1 else f"tous les {jours} jours" if jours != 7 else "chaque semaine"
                te = b.get("test_every") if isinstance(b.get("test_every"), int) else 0
                conseil = (
                    f"test_every ({te // 3600} h) est plus espacé que le minimum"
                    if te and te > pas
                    else "les essais planifiés n'ont pas réussi"
                    if te
                    else "aucun test_every déclaré dans kantama.yaml"
                )
                titre = f"{projet} · {b['name']}" if projet else b["name"]
                await surveillance.ouvrir(
                    s,
                    effets,
                    a.espace_id,
                    cle,
                    "sauvegarde",
                    projet or None,
                    f"{titre} : essai de restauration en retard",
                    f"La formule {formules.droits(e).libelle} garantit un essai réussi {rythme} ; {conseil}. "
                    "Kantama ne lance rien sans signature : préparez l'essai et signez-le"
                    + ("" if te and te <= pas else f", ou déclarez test_every: {pas // 3600}h pour que l'agent le fasse seul")
                    + ".",
                    "alerte",
                    {
                        "nom": b["name"],
                        "essai_garanti": True,
                        "minimum_s": pas,
                        "dernier_essai": derniere,
                        "preparer": {"projet": projet, "env": b.get("env") or "", "action": "core.backup.test", "params": {"backup": b["name"]}},
                    },
                )
        await s.commit()
    webhooks.notifier(effets)


def vue_minimum(e: Espace) -> dict:
    pas = minimum(e)
    return {"restaurations": formules.droits(e).restaurations, "minimum_s": pas}


# ── Vues pour la console ────────────────────────────────────────────────────
def vue_ligne(x: Sauvegarde) -> dict:
    d = x.details or {}
    return {
        "id": x.id,
        "projet": x.projet,
        "nom": x.nom,
        "env": x.env,
        "sorte": x.sorte,
        "statut": x.statut,
        "raison": x.raison,
        "declenchement": x.declenchement,
        "ordre": x.ordre_id,
        "copie": x.copie,
        "taille": x.taille,
        "sha256": x.sha256,
        "duree_ms": x.duree_ms,
        "at": x.at,
        "essai": d.get("test"),
        "tables": (d.get("copy") or {}).get("tables"),
        "hors_site": d.get("offsite"),
    }


def declarees(a: Agent | None) -> list[dict]:
    return [b for b in ((a.inventaire or {}).get("backups") or []) if isinstance(b, dict)] if a else []
