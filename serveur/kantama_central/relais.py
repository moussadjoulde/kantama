"""Transmission d'un ordre complet (enveloppe signée) à son agent, si celui-ci est connecté.

L'ordre est validé en base AVANT d'être poussé : l'agent peut répondre en quelques
millisecondes et son reçu doit trouver l'ordre. On ne passe à « sent » qu'un ordre resté
« waiting », pour ne jamais écraser un reçu arrivé entre-temps.
"""

from __future__ import annotations

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from . import journal
from .connexions import registre
from .crypto import maintenant
from .modeles import LotVariables, Ordre


async def message_ordre(s: AsyncSession, ordre: Ordre) -> dict:
    """Message « order » : l'enveloppe telle quelle, plus (lot 5) le lot de variables chiffré d'un ordre
    core.secrets.apply, hors de l'enveloppe ; l'ordre signé en porte l'empreinte, l'agent la revérifie."""
    m = {"type": "order", "envelope": ordre.enveloppe}
    if ordre.action == "core.secrets.apply":
        lot = await s.get(LotVariables, ordre.id)
        if lot is not None:
            m["attachment"] = lot.octets
    elif ordre.piece_jointe:
        # Lot I (§47) : politique d'un core.policy.set ; l'ordre signé en porte le SHA-256, l'agent le revérifie.
        m["attachment"] = ordre.piece_jointe
    return m


async def transmettre(s: AsyncSession, ordre: Ordre) -> str:
    await s.commit()
    if not await registre.envoyer(ordre.agent_id, await message_ordre(s, ordre)):
        return "waiting"
    maj = await s.execute(update(Ordre).where(Ordre.id == ordre.id, Ordre.statut == "waiting").values(statut="sent", transmis_le=maintenant()))
    await journal.inscrire(s, ordre.espace_id, "ordre.transmis", {"ordre": ordre.id, "agent": ordre.agent_id})
    await s.commit()
    await s.refresh(ordre)
    return "sent" if maj.rowcount else ordre.statut
