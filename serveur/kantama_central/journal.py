"""Journal chaîné : chaque événement d'un espace contient l'empreinte du précédent.

empreinte = SHA-256( précédente ‖ 0x00 ‖ JSON canonique {seq, type, at, data} )

Rétention (lot D, docs/protocole-central-agent.md §42) : le DÉBUT de la chaîne peut être effacé, jamais le
milieu ni la fin. Chaque purge inscrit d'abord, en fin de chaîne, un POINT DE REPRISE :

    type « journal.reprise », data {"jusqua": N, "empreinte": hex(empreinte de l'événement N), "at_dernier",
    "evenements", "retention_j", "par"}

puis efface les événements 1 à N. La vérification part de ce point : le premier événement restant (N + 1)
doit porter `precedente` = l'empreinte fixée par le point, et le point lui-même est chaîné (le modifier
casse la chaîne après lui). Un début effacé SANS point de reprise est une rupture.
"""

from __future__ import annotations

from sqlalchemy import delete, func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from .crypto import json_canonique, maintenant, sha256
from .modeles import Espace, Evenement

ZERO = bytes(32)


class EspaceSupprime(RuntimeError):
    """Écriture pour un espace supprimé définitivement (lot D) : la transaction qui l'a tentée est annulée."""


def calculer(precedente: bytes, seq: int, type_: str, at: int, donnees: dict) -> bytes:
    return sha256(precedente + b"\x00" + json_canonique({"seq": seq, "type": type_, "at": at, "data": donnees}))


async def inscrire(s: AsyncSession, espace_id: str, type_: str, donnees: dict) -> Evenement:
    """Ajoute un événement en fin de chaîne. Un verrou consultatif par espace sérialise
    les écritures concurrentes : deux événements ne peuvent pas prendre le même rang."""
    await s.execute(text("SELECT pg_advisory_xact_lock(hashtext(:e))"), {"e": espace_id})
    # Lot D : la suppression définitive prend le même verrou ; une écriture arrivée pendant (règle d'alerte en
    # cours de passe, par exemple) ne doit pas recréer d'Activité pour un espace supprimé.
    if (await s.execute(select(Espace.supprime_le).where(Espace.id == espace_id))).scalar_one_or_none() is not None:
        raise EspaceSupprime(espace_id)
    dernier = (await s.execute(select(Evenement).where(Evenement.espace_id == espace_id).order_by(Evenement.seq.desc()).limit(1))).scalar_one_or_none()
    seq = 1 if dernier is None else dernier.seq + 1
    precedente = ZERO if dernier is None else dernier.empreinte
    at = maintenant()
    ev = Evenement(espace_id=espace_id, seq=seq, type=type_, at=at, donnees=donnees, precedente=precedente, empreinte=calculer(precedente, seq, type_, at, donnees))
    s.add(ev)
    await s.flush()
    return ev


REPRISE = "journal.reprise"


def point_de_reprise(lignes: list) -> dict | None:
    """Le point de reprise qui ancre le premier événement restant (None si la chaîne part du début).
    `lignes` : objets à attributs seq/type/donnees, ou dictionnaires {seq, type, data} (export)."""
    if not lignes:
        return None

    def champ(ev, nom):
        return ev.get({"donnees": "data"}.get(nom, nom)) if isinstance(ev, dict) else getattr(ev, nom)

    premier = champ(lignes[0], "seq")
    if premier == 1:
        return None
    for ev in lignes:
        d = champ(ev, "donnees") or {}
        if champ(ev, "type") == REPRISE and d.get("jusqua") == premier - 1:
            return {"seq": champ(ev, "seq"), **d}
    return {"seq": None, "jusqua": premier - 1, "manquant": True}


def verifier_lignes(lignes: list) -> dict:
    """Recalcule la chaîne depuis son début, ou depuis le point de reprise qui l'ancre ; renvoie la première
    rupture éventuelle. Même algorithme que le vérificateur hors ligne de la documentation publique."""
    reprise = point_de_reprise(lignes)
    if reprise is not None and reprise.get("manquant"):
        return {"intact": False, "evenements": len(lignes), "reprise": None, "rupture": {"seq": lignes[0].seq, "raison": "début effacé sans point de reprise"}}
    try:
        precedente = ZERO if reprise is None else bytes.fromhex(str(reprise.get("empreinte", "")))
    except ValueError:
        precedente = b""
    attendu = 1 if reprise is None else reprise["jusqua"] + 1
    for i, ev in enumerate(lignes, start=attendu):
        if ev.seq != i:
            return {"intact": False, "evenements": len(lignes), "reprise": reprise, "rupture": {"seq": ev.seq, "raison": f"rang {i} attendu"}}
        if ev.precedente != precedente:
            raison = "point de reprise différent du maillon" if i == attendu and reprise is not None else "maillon précédent différent"
            return {"intact": False, "evenements": len(lignes), "reprise": reprise, "rupture": {"seq": ev.seq, "raison": raison}}
        if calculer(precedente, ev.seq, ev.type, ev.at, ev.donnees) != ev.empreinte:
            return {"intact": False, "evenements": len(lignes), "reprise": reprise, "rupture": {"seq": ev.seq, "raison": "contenu modifié"}}
        precedente = ev.empreinte
    return {"intact": True, "evenements": len(lignes), "reprise": reprise, "tete": precedente.hex() if lignes else None}


async def verifier(s: AsyncSession, espace_id: str) -> dict:
    """Recalcule toute la chaîne gardée (depuis son point de reprise s'il y en a un)."""
    lignes = (await s.execute(select(Evenement).where(Evenement.espace_id == espace_id).order_by(Evenement.seq))).scalars().all()
    return verifier_lignes(list(lignes))


async def purger(s: AsyncSession, espace_id: str, avant: int, retention_j: int, par: str = "kantama") -> dict | None:
    """Rétention : efface les événements antérieurs à `avant` (secondes), APRÈS avoir inscrit le point de
    reprise qui fixe l'empreinte du dernier effacé. Rien n'est effacé si aucun événement n'est assez ancien.
    Appelé sous le verrou consultatif de l'espace (celui d'inscrire) : aucune écriture ne s'intercale."""
    await s.execute(text("SELECT pg_advisory_xact_lock(hashtext(:e))"), {"e": espace_id})
    n = (await s.execute(select(func.max(Evenement.seq)).where(Evenement.espace_id == espace_id, Evenement.at < avant))).scalar_one_or_none()
    if not n:
        return None
    dernier = (await s.execute(select(Evenement).where(Evenement.espace_id == espace_id, Evenement.seq == n))).scalar_one()
    premier = (await s.execute(select(func.min(Evenement.seq)).where(Evenement.espace_id == espace_id))).scalar_one()
    point = {
        "jusqua": n,
        "empreinte": dernier.empreinte.hex(),
        "at_dernier": dernier.at,
        "evenements": n - premier + 1,
        "retention_j": retention_j,
        "par": par,
    }
    ev = await inscrire(s, espace_id, REPRISE, point)
    await s.execute(delete(Evenement).where(Evenement.espace_id == espace_id, Evenement.seq <= n))
    return {**point, "seq": ev.seq}
