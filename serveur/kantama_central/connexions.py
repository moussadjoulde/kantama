"""Registre des agents connectés en WebSocket (un seul canal par agent : le plus récent gagne)."""

from __future__ import annotations

import asyncio
import contextlib

from fastapi import WebSocket


class Registre:
    def __init__(self) -> None:
        self._canaux: dict[str, WebSocket] = {}
        self._verrou = asyncio.Lock()

    async def attacher(self, agent_id: str, ws: WebSocket) -> WebSocket | None:
        """Renvoie l'ancien canal du même agent, que l'appelant doit fermer (code 4409)."""
        async with self._verrou:
            ancien = self._canaux.get(agent_id)
            self._canaux[agent_id] = ws
            return ancien

    async def detacher(self, agent_id: str, ws: WebSocket) -> None:
        async with self._verrou:
            if self._canaux.get(agent_id) is ws:
                del self._canaux[agent_id]

    async def fermer(self, agent_id: str, code: int, raison: str) -> bool:
        """Ferme le canal d'un agent (révocation par l'exploitant) ; False s'il n'était pas connecté."""
        async with self._verrou:
            ws = self._canaux.pop(agent_id, None)
        if ws is None:
            return False
        with contextlib.suppress(Exception):
            await ws.close(code, raison)
        return True

    def connecte(self, agent_id: str) -> bool:
        return agent_id in self._canaux

    async def envoyer(self, agent_id: str, message: dict) -> bool:
        ws = self._canaux.get(agent_id)
        if ws is None:
            return False
        try:
            await ws.send_json(message)
            return True
        except Exception:
            return False


registre = Registre()


class Inventaires:
    """Rang des inventaires reçus, par espace, pour le flux SSE de la console.

    Un inventaire n'entre pas au journal chaîné (il en arriverait un après chaque exécution) ; sans
    signal, une page ouverte ne pouvait pas savoir qu'il venait d'arriver et relisait « à l'aveugle »
    1,5 s après le résultat : sur une machine chargée, l'agent met plus longtemps (git, docker) et la
    page restait sur l'état d'avant. En mémoire, comme le registre des canaux : un seul processus central."""

    GARDE = 200

    def __init__(self) -> None:
        self._rang = 0
        self._recus: dict[str, list[tuple[int, str, str | None]]] = {}

    def signaler(self, espace_id: str, agent_id: str, projet: str | None) -> int:
        self._rang += 1
        recus = self._recus.setdefault(espace_id, [])
        recus.append((self._rang, agent_id, projet))
        del recus[: -self.GARDE]
        return self._rang

    def rang(self) -> int:
        return self._rang

    def depuis(self, espace_id: str, rang: int) -> list[dict]:
        return [{"rang": n, "agent": a, "projet": p} for n, a, p in self._recus.get(espace_id, []) if n > rang]


inventaires = Inventaires()
